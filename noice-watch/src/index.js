'use strict';

const fs = require('fs');
const path = require('path');
const { loadDotEnv, loadConfig, validateConfig } = require('./config');
const {
  loadCache,
  saveCacheAtomic,
  readJsonAtomic,
  writeJsonAtomic,
  getIstContext,
  isWithinActiveWindow,
  evaluateDeals,
  commitDeliveryResults
} = require('./tracker');
const { scrapeTasks, probeConnectivity, resetBrowserProfile } = require('./scraper');
const { sendBatchAlerts, sendAdminNotice, redactToken } = require('./telegram');
const { createLogger } = require('./logger');
const {
  loadOverrides,
  saveOverrides,
  clearOverrides,
  buildEffectiveEnv,
  applyGroupOverrides
} = require('./runtimeConfig');
const { createDashboardServer } = require('./server');

const LOCK_STALE_MS = 20 * 60 * 1000;
const MAX_HISTORY_ENTRIES = 200;

function parseArgs(argv) {
  const args = argv.slice(2);
  let groupsOverride = null;
  for (const arg of args) {
    if (arg.startsWith('--groups=')) {
      groupsOverride = arg
        .slice('--groups='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  const flags = new Set(args);
  return {
    once: flags.has('--once'),
    dryRun: flags.has('--dry-run'),
    probe: flags.has('--probe'),
    skipJitter: flags.has('--skip-jitter'),
    listGroups: flags.has('--list-groups'),
    noDashboard: flags.has('--no-dashboard'),
    groupsOverride
  };
}

function getLockPath(dataDir) {
  return path.join(dataDir, 'run.lock');
}

function getStatePath(dataDir) {
  return path.join(dataDir, 'state.json');
}

function getHeartbeatPath(dataDir) {
  return path.join(dataDir, 'heartbeat.json');
}

function getHistoryPath(dataDir) {
  return path.join(dataDir, 'history.json');
}

function getProbePath(dataDir) {
  return path.join(dataDir, 'last-probe.json');
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function acquireLock(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = getLockPath(dataDir);

  const tryCreate = () => {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), 'utf8');
    fs.closeSync(fd);
    return true;
  };

  try {
    return tryCreate();
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }

  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const ageMs = Date.now() - (raw.startedAt || 0);
    if (!isProcessAlive(raw.pid) || ageMs > LOCK_STALE_MS) {
      fs.rmSync(lockPath, { force: true });
      return tryCreate();
    }
  } catch {
    fs.rmSync(lockPath, { force: true });
    return tryCreate();
  }

  return false;
}

function releaseLock(dataDir) {
  try {
    fs.rmSync(getLockPath(dataDir), { force: true });
  } catch {}
}

function writeHeartbeat(dataDir, status, extra = {}) {
  try {
    writeJsonAtomic(getHeartbeatPath(dataDir), {
      ts: Date.now(),
      iso: new Date().toISOString(),
      pid: process.pid,
      status,
      ...extra
    });
  } catch (err) {
    console.warn('[Heartbeat] Failed to write heartbeat:', err.message);
  }
}

function loadState(dataDir) {
  const raw = readJsonAtomic(getStatePath(dataDir), {});
  return {
    consecutiveFailures: raw.consecutiveFailures || 0,
    consecutiveWafBlocks: raw.consecutiveWafBlocks || 0,
    lastFailureAlertAt: raw.lastFailureAlertAt || 0,
    failureAlertActive: Boolean(raw.failureAlertActive),
    paused: Boolean(raw.paused),
    lastRunByGroup: raw.lastRunByGroup && typeof raw.lastRunByGroup === 'object' ? raw.lastRunByGroup : {}
  };
}

function saveState(dataDir, state) {
  writeJsonAtomic(getStatePath(dataDir), state);
}

function loadHistory(dataDir) {
  const raw = readJsonAtomic(getHistoryPath(dataDir), []);
  return Array.isArray(raw) ? raw : [];
}

function appendHistory(dataDir, entry) {
  const history = loadHistory(dataDir);
  history.unshift(entry);
  if (history.length > MAX_HISTORY_ENTRIES) history.length = MAX_HISTORY_ENTRIES;
  writeJsonAtomic(getHistoryPath(dataDir), history);
  return history;
}

function sleepInterruptible(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(onDone, ms);
    function onDone() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onDone);
      resolve();
    }
    signal?.addEventListener('abort', onDone, { once: true });
  });
}

function selectDueGroups(groups, state, ctx, { maxWarmGroupsPerTick = 1, forceAllEnabled = false, groupsOverride = null } = {}) {
  const allGroups = Object.values(groups || {});
  if (groupsOverride && groupsOverride.length > 0) {
    const want = new Set(groupsOverride.map((g) => g.toLowerCase()));
    return allGroups.filter((g) => want.has(g.id.toLowerCase()));
  }

  const lastRunByGroup = state?.lastRunByGroup || {};
  const dueHot = [];
  const dueWarm = [];

  for (const g of allGroups) {
    if (!g.enabled) continue;
    if (g.onlyDayOfWeek !== null && g.onlyDayOfWeek !== undefined && ctx.dayOfWeek !== g.onlyDayOfWeek) {
      continue;
    }
    const lastTs = lastRunByGroup[g.id] || 0;
    const dueAt = lastTs + Math.max(0, g.intervalMinutes * 60 * 1000 - 90 * 1000);
    if (!forceAllEnabled && ctx.nowMs < dueAt) continue;

    if (g.tier === 'hot') {
      dueHot.push(g);
    } else {
      dueWarm.push({ group: g, lastTs });
    }
  }

  dueWarm.sort((a, b) => a.lastTs - b.lastTs);
  const pickedWarm = dueWarm.slice(0, maxWarmGroupsPerTick).map((x) => x.group);

  return [...dueHot, ...pickedWarm];
}

function buildEffectiveConfig(baseEnv, overrides) {
  const cfg = loadConfig(buildEffectiveEnv(baseEnv, overrides));
  return applyGroupOverrides(cfg, overrides);
}

async function handleFailureState(cfg, state, reason, { dryRun }) {
  const next = {
    ...state,
    consecutiveFailures: (state.consecutiveFailures || 0) + 1
  };

  if (reason.wafBlocked) {
    next.consecutiveWafBlocks = (state.consecutiveWafBlocks || 0) + 1;
    if (next.consecutiveWafBlocks >= cfg.scrape.profileRotateFailures) {
      console.warn(
        `[Stealth] ${next.consecutiveWafBlocks} consecutive WAF blocks — rotating persistent browser profile.`
      );
      if (!dryRun) resetBrowserProfile(cfg.dataDir);
      next.consecutiveWafBlocks = 0;
    }
  } else {
    next.consecutiveWafBlocks = 0;
  }

  const cooldownMs = cfg.alerts.failureCooldownMinutes * 60 * 1000;
  const shouldAlert =
    !dryRun &&
    cfg.telegram.token &&
    cfg.telegram.chatId &&
    next.consecutiveFailures >= cfg.alerts.failureThreshold &&
    Date.now() - (next.lastFailureAlertAt || 0) >= cooldownMs;

  if (shouldAlert) {
    const summary =
      `⚠️ <b>Instamart Watch Health Warning</b>\n\n` +
      `Failed <b>${next.consecutiveFailures}</b> consecutive scans.\n` +
      `• Groups: <code>${(reason.groups || []).join(', ') || 'n/a'}</code>\n` +
      `• Last mode: <code>${reason.modeUsed || 'n/a'}</code>\n` +
      `• WAF blocked: <b>${reason.wafBlocked ? 'Yes' : 'No'}</b>\n` +
      `• Statuses: <code>${JSON.stringify(reason.statuses || {})}</code>\n` +
      `• Detail: <code>${String(reason.detail || '0 items returned').slice(0, 200)}</code>\n\n` +
      `<i>Run <code>npm run probe</code> and consider setting SWIGGY_COOKIE or PROXY_URL.</i>`;
    const res = await sendAdminNotice(cfg.telegram, summary);
    if (res.ok) {
      next.lastFailureAlertAt = Date.now();
      next.failureAlertActive = true;
    }
  }

  if (!dryRun) saveState(cfg.dataDir, next);
  return next;
}

async function handleSuccessState(cfg, state, { dryRun, modeUsed, totalItems, completedGroups }) {
  const wasAlertActive = Boolean(state.failureAlertActive);
  const nextLastRunByGroup = { ...(state.lastRunByGroup || {}) };
  const now = Date.now();
  for (const gid of completedGroups || []) {
    nextLastRunByGroup[gid] = now;
  }

  const next = {
    consecutiveFailures: 0,
    consecutiveWafBlocks: 0,
    lastFailureAlertAt: state.lastFailureAlertAt || 0,
    failureAlertActive: false,
    paused: Boolean(state.paused),
    lastRunByGroup: nextLastRunByGroup
  };

  if (wasAlertActive && !dryRun && cfg.telegram.token && cfg.telegram.chatId) {
    await sendAdminNotice(
      cfg.telegram,
      `✅ <b>Instamart Watch Recovered</b>\n\nScrape succeeded via <code>${modeUsed}</code> (${totalItems} items across ${(completedGroups || []).join(', ')}).`
    );
  }

  if (!dryRun) saveState(cfg.dataDir, next);
  return next;
}

async function runCycle(cfg, { dryRun = false, forceAllEnabled = false, groupsOverride = null, trigger = 'scheduler' } = {}) {
  const startedAt = Date.now();
  const ctx = getIstContext({
    nowMs: startedAt,
    refreshCycle: cfg.schedule.refreshCycle,
    resetDay: cfg.schedule.weeklyResetDay
  });

  if (!acquireLock(cfg.dataDir)) {
    console.warn('[Runner] Previous cycle still holds lock; skipping overlapping run.');
    return { ok: true, skipped: true };
  }

  const historyEntry = {
    id: `${ctx.runId}-${startedAt}`,
    startedAt,
    finishedAt: null,
    durationMs: 0,
    trigger: dryRun ? 'dry-run' : trigger,
    modeUsed: null,
    origin: null,
    groups: [],
    completedGroups: [],
    totalItems: 0,
    alertsFound: 0,
    alertsDelivered: 0,
    alertsFailed: 0,
    wafHits: 0,
    statuses: {},
    ok: false,
    error: null,
    groupDetails: {}
  };

  try {
    const state = loadState(cfg.dataDir);
    const dueGroups = selectDueGroups(cfg.groups, state, ctx, {
      maxWarmGroupsPerTick: cfg.schedule.maxWarmGroupsPerTick,
      forceAllEnabled,
      groupsOverride
    });

    if (dueGroups.length === 0) {
      console.log('[Runner] No groups due this tick.');
      writeHeartbeat(cfg.dataDir, 'idle', { runId: ctx.runId, dueGroups: [] });
      return { ok: true, skipped: true, dueGroups: [] };
    }

    historyEntry.groups = dueGroups.map((g) => g.id);
    const tasks = dueGroups.flatMap((g) => g.tasks);
    console.log(
      `[Runner] Trigger=${historyEntry.trigger} | Due groups: ${dueGroups.map((g) => `${g.id}(${g.tasks.length})`).join(', ')} | total raw tasks=${tasks.length}`
    );
    writeHeartbeat(cfg.dataDir, 'running', { runId: ctx.runId, dueGroups: historyEntry.groups });

    let scrapeRes;
    try {
      scrapeRes = await scrapeTasks(cfg, tasks);
    } catch (err) {
      const safeMsg = redactToken(err?.message || String(err), cfg.telegram.token);
      console.error(`[Runner] Scrape error: ${safeMsg}`);
      await handleFailureState(cfg, state, { groups: historyEntry.groups, detail: safeMsg }, { dryRun });
      writeHeartbeat(cfg.dataDir, 'error', { runId: ctx.runId, error: safeMsg });
      historyEntry.error = safeMsg;
      historyEntry.finishedAt = Date.now();
      historyEntry.durationMs = historyEntry.finishedAt - startedAt;
      appendHistory(cfg.dataDir, historyEntry);
      return { ok: false, error: safeMsg };
    }

    historyEntry.modeUsed = scrapeRes.modeUsed;
    historyEntry.origin = scrapeRes.origin;
    historyEntry.wafHits = scrapeRes.stats?.wafHits || 0;
    historyEntry.statuses = scrapeRes.stats?.statuses || {};

    const totalItems = dueGroups.reduce((acc, g) => acc + (scrapeRes.itemsByGroup?.[g.id]?.length || 0), 0);
    historyEntry.totalItems = totalItems;
    console.log(
      `[Runner] Scrape complete | mode=${scrapeRes.modeUsed} | origin=${scrapeRes.origin} | items=${totalItems} | statuses=${JSON.stringify(historyEntry.statuses)} | wafHits=${historyEntry.wafHits}`
    );

    if (totalItems === 0) {
      const detail = scrapeRes.stats?.lastError || '0 items returned';
      await handleFailureState(
        cfg,
        state,
        {
          groups: historyEntry.groups,
          modeUsed: scrapeRes.modeUsed,
          wafBlocked: scrapeRes.wafBlocked,
          statuses: historyEntry.statuses,
          detail
        },
        { dryRun }
      );
      writeHeartbeat(cfg.dataDir, 'error', { runId: ctx.runId, error: detail });
      historyEntry.error = detail;
      historyEntry.finishedAt = Date.now();
      historyEntry.durationMs = historyEntry.finishedAt - startedAt;
      appendHistory(cfg.dataDir, historyEntry);
      return { ok: false, error: detail };
    }

    let anySendFailed = false;
    let totalAlertsFound = 0;
    let totalAlertsDelivered = 0;
    let totalAlertsFailed = 0;
    const completedGroups = [];

    for (const group of dueGroups) {
      const items = scrapeRes.itemsByGroup?.[group.id] || [];
      const gStats = scrapeRes.statsByGroup?.[group.id] || {};
      const gCtx = getIstContext({
        nowMs: ctx.nowMs,
        refreshCycle: group.refreshCycle,
        resetDay: group.weeklyResetDay
      });

      if (items.length === 0) {
        console.warn(
          `[${group.id}] 0 items (ok=${gStats.okTasks || 0}/${gStats.totalTasks || 0}, empty=${gStats.emptyTasks || 0}, failed=${gStats.failedTasks || 0}). Skipping cache update.`
        );
        historyEntry.groupDetails[group.id] = {
          okTasks: gStats.okTasks || 0,
          totalTasks: gStats.totalTasks || 0,
          emptyTasks: gStats.emptyTasks || 0,
          failedTasks: gStats.failedTasks || 0,
          items: 0,
          alerts: 0
        };
        continue;
      }

      completedGroups.push(group.id);
      const cache = loadCache(cfg.dataDir, group.id);
      const evaluation = evaluateDeals(items, cache, {
        minDiscount: group.minDiscount ?? cfg.minDiscount,
        refreshCycle: group.refreshCycle,
        weeklyResetDay: group.weeklyResetDay,
        activeStartHour: cfg.schedule.activeStartHour,
        enableBrandFilters: cfg.filters.enableBrandFilters,
        enableStaticCooldown: cfg.filters.enableStaticCooldown,
        brandThresholds: cfg.filters.brandThresholds,
        brandMaxPrices: cfg.filters.brandMaxPrices,
        context: gCtx
      });

      totalAlertsFound += evaluation.stats.alertsCount;
      console.log(
        `[${group.id}] Coverage=${gStats.okTasks}/${gStats.totalTasks} (empty=${gStats.emptyTasks}, failed=${gStats.failedTasks}) | Items=${items.length} | Met=${evaluation.stats.totalMetCriteria} | BrandFilt=${evaluation.stats.discardedByBrandThreshold} | CapFilt=${evaluation.stats.discardedByBrandPriceCap} | Cooldown=${evaluation.stats.cooldownSuppressed} | Alerts=${evaluation.stats.alertsCount} | Cycle=${evaluation.stats.refreshCycle}/${evaluation.stats.cycleId}`
      );

      historyEntry.groupDetails[group.id] = {
        okTasks: gStats.okTasks || 0,
        totalTasks: gStats.totalTasks || 0,
        emptyTasks: gStats.emptyTasks || 0,
        failedTasks: gStats.failedTasks || 0,
        items: items.length,
        met: evaluation.stats.totalMetCriteria,
        brandFiltered: evaluation.stats.discardedByBrandThreshold,
        capFiltered: evaluation.stats.discardedByBrandPriceCap,
        cooldown: evaluation.stats.cooldownSuppressed,
        alerts: evaluation.stats.alertsCount
      };

      if (dryRun) {
        for (const d of evaluation.alerts.slice(0, 10)) {
          console.log(
            `  [DryRun:${group.id}] [${d.alertType}] ${d.name} (${d.pack || 'n/a'}) | MRP ₹${d.mrp} -> ₹${d.price} (${d.discount}% OFF) | ${d.subCategory}`
          );
        }
        if (evaluation.alerts.length > 10) {
          console.log(`  [DryRun:${group.id}] ... and ${evaluation.alerts.length - 10} more.`);
        }
        continue;
      }

      let deliveryResult = {
        committedKeys: [],
        failedKeys: [],
        messagesSent: 0,
        messagesFailed: 0,
        totalBatches: 0
      };

      if (evaluation.alerts.length > 0) {
        deliveryResult = await sendBatchAlerts(cfg.telegram, evaluation.alerts, {
          headerTitle: `${group.tag} ${group.name}`,
          timeString: gCtx.timeString,
          minDiscount: group.minDiscount
        });
        totalAlertsDelivered += deliveryResult.committedKeys.length;
        totalAlertsFailed += deliveryResult.failedKeys.length;
        if (deliveryResult.messagesFailed > 0) anySendFailed = true;
        console.log(
          `[Telegram:${group.id}] Sent ${deliveryResult.messagesSent}/${deliveryResult.totalBatches} batch(es) | committed=${deliveryResult.committedKeys.length} | failed=${deliveryResult.failedKeys.length}`
        );
      }

      const nextCache = commitDeliveryResults(cache, evaluation, deliveryResult);
      saveCacheAtomic(cfg.dataDir, nextCache, group.id);
    }

    if (completedGroups.length > 0) {
      await handleSuccessState(cfg, state, {
        dryRun,
        modeUsed: scrapeRes.modeUsed,
        totalItems,
        completedGroups
      });
    }

    historyEntry.completedGroups = completedGroups;
    historyEntry.alertsFound = totalAlertsFound;
    historyEntry.alertsDelivered = totalAlertsDelivered;
    historyEntry.alertsFailed = totalAlertsFailed;
    historyEntry.ok = !anySendFailed && completedGroups.length > 0;
    historyEntry.finishedAt = Date.now();
    historyEntry.durationMs = historyEntry.finishedAt - startedAt;
    appendHistory(cfg.dataDir, historyEntry);

    writeHeartbeat(cfg.dataDir, 'idle', {
      runId: ctx.runId,
      mode: scrapeRes.modeUsed,
      groups: completedGroups,
      items: totalItems,
      alertsSent: totalAlertsDelivered
    });

    return {
      ok: historyEntry.ok,
      itemsCount: totalItems,
      completedGroups,
      alertsFound: totalAlertsFound,
      alertsDelivered: totalAlertsDelivered
    };
  } finally {
    releaseLock(cfg.dataDir);
  }
}

async function main() {
  loadDotEnv();
  const baseEnv = { ...process.env };
  const flags = parseArgs(process.argv);

  const initialDataDir = path.resolve(baseEnv.DATA_DIR || path.join(__dirname, '..', 'data'));
  let overrides = loadOverrides(initialDataDir);
  let cfg = buildEffectiveConfig(baseEnv, overrides);

  if (flags.listGroups) {
    console.log(`Catalog: ${cfg.catalog.categoryCount} categories / ${cfg.catalog.totalTasks} normalized tasks`);
    for (const g of Object.values(cfg.groups)) {
      console.log(
        `  ${g.enabled ? '[ON ]' : '[OFF]'} ${g.id.padEnd(10)} tier=${g.tier.padEnd(4)} every=${String(g.intervalMinutes).padStart(3)}m cycle=${g.refreshCycle.padEnd(6)} min=${g.minDiscount ?? 'tier'}% tasks=${g.tasks.length}${g.onlyDayOfWeek === 3 ? ' (Wed)' : ''} — ${g.name}`
      );
    }
    process.exit(0);
  }

  const startDashboard = !flags.once && !flags.probe && !flags.noDashboard && cfg.dashboard.enabled;
  const requireTelegram = !flags.probe && !flags.dryRun && !startDashboard;
  const errors = validateConfig(cfg, { requireTelegram, requireStore: !startDashboard });
  if (errors.length > 0) {
    console.error('❌ Configuration error(s):');
    for (const e of errors) console.error(`   • ${e}`);
    process.exit(1);
  }

  const logger = createLogger({
    dataDir: cfg.dataDir,
    getSecrets: () => [
      cfg.telegram.token,
      cfg.scrape.cookie,
      cfg.scrape.proxyUrl,
      cfg.dashboard?.password
    ]
  });
  logger.installConsoleCapture();

  const activeGroups = Object.values(cfg.groups).filter((g) => g.enabled);
  console.log('====================================================');
  console.log('✨ Instamart Watchlist + Admin Dashboard (Dokploy ARM64)');
  console.log(`• Enabled groups: ${activeGroups.map((g) => `${g.id}(${g.tasks.length})`).join(', ')}`);
  console.log(`• Warm groups/tick cap: ${cfg.schedule.maxWarmGroupsPerTick} | Tick: every ${cfg.schedule.intervalMinutes} min (jitter 0-${cfg.schedule.jitterMaxSeconds}s)`);
  console.log(`• Store: sid=${cfg.store.sid || '(not set)'} pid=${cfg.store.pid || '(not set)'} secid=${cfg.store.secid || '(none)'}`);
  console.log(`• Brand filters: ${cfg.filters.enableBrandFilters} (${Object.keys(cfg.filters.brandThresholds).length} rules) | 30d cooldown: ${cfg.filters.enableStaticCooldown}`);
  console.log(`• Scrape mode: ${cfg.scrape.mode} | Stealth: ${cfg.scrape.stealthEnabled} | Proxy: ${cfg.scrape.proxyUrl ? 'configured' : 'none'} | Cookie: ${cfg.scrape.cookie ? 'configured' : 'none'}`);
  console.log(`• Dashboard: ${startDashboard ? `http://0.0.0.0:${cfg.dashboard.port} (auth=${cfg.dashboard.password ? 'on' : 'OFF'})` : 'disabled'}`);
  console.log(`• Data dir: ${cfg.dataDir}`);
  console.log('====================================================');

  if (flags.probe) {
    const report = await probeConnectivity(cfg);
    console.log(JSON.stringify(report, null, 2));
    const ok = report.direct.some((d) => d.ok) || Boolean(report.browser?.ok);
    process.exit(ok ? 0 : 1);
  }

  if (flags.once) {
    const res = await runCycle(cfg, {
      dryRun: flags.dryRun,
      forceAllEnabled: Boolean(flags.groupsOverride),
      groupsOverride: flags.groupsOverride,
      trigger: 'cli-once'
    });
    process.exit(res.ok ? 0 : 1);
  }

  const ac = new AbortController();
  let activeJob = null;
  let nextTickAt = Date.now();
  let dashboard = null;

  const isConfigured = () => Boolean(cfg.store.sid && cfg.store.sid !== 'your_store_id_here');

  const controller = {
    logger,
    getConfig: () => cfg,
    getOverrides: () => overrides,
    applyOverrides(nextOverrides) {
      overrides = nextOverrides;
      saveOverrides(cfg.dataDir, overrides);
      cfg = buildEffectiveConfig(baseEnv, overrides);
      return cfg;
    },
    resetOverrides() {
      clearOverrides(cfg.dataDir);
      overrides = {};
      cfg = buildEffectiveConfig(baseEnv, overrides);
      return cfg;
    },
    getHistory: () => loadHistory(cfg.dataDir),
    getLastProbe: () => readJsonAtomic(getProbePath(cfg.dataDir), null),
    getStatusSnapshot() {
      const state = loadState(cfg.dataDir);
      const heartbeat = readJsonAtomic(getHeartbeatPath(cfg.dataDir), null);
      const history = loadHistory(cfg.dataDir);
      return {
        state,
        heartbeat,
        activeJob,
        nextTickAt,
        recentRuns: history.slice(0, 24).reverse(),
        lastRun: history[0] || null,
        uptimeSec: Math.floor(process.uptime())
      };
    },
    triggerRun({ groups = null, dryRun = false } = {}) {
      if (activeJob) {
        return { started: false, reason: `Job "${activeJob.kind}" is already running.` };
      }
      if (!isConfigured()) {
        return { started: false, reason: 'Set SWIGGY_STORE_ID in Config before running a scan.' };
      }
      const job = {
        kind: dryRun ? 'dry-run' : 'manual',
        groups: groups || Object.values(cfg.groups).filter((g) => g.enabled).map((g) => g.id),
        startedAt: Date.now()
      };
      activeJob = job;
      runCycle(cfg, {
        dryRun,
        forceAllEnabled: Boolean(groups),
        groupsOverride: groups,
        trigger: 'manual'
      })
        .catch((err) => console.error('[Dashboard] Manual run failed:', err.message))
        .finally(() => { activeJob = null; });
      return { started: true, job };
    },
    async runProbe() {
      if (activeJob) return { ok: false, busy: true, error: `Job "${activeJob.kind}" is already running.` };
      if (!isConfigured()) return { ok: false, error: 'Set SWIGGY_STORE_ID in Config before running probe.' };
      activeJob = { kind: 'probe', groups: ['noice'], startedAt: Date.now() };
      try {
        console.log('[Probe] Starting connectivity & WAF probe...');
        const report = await probeConnectivity(cfg);
        const enriched = { ...report, ranAt: Date.now() };
        writeJsonAtomic(getProbePath(cfg.dataDir), enriched);
        console.log(`[Probe] Done. Recommendation: ${report.recommendation}`);
        return { ok: true, report: enriched };
      } catch (err) {
        const msg = redactToken(err?.message || String(err), cfg.telegram.token);
        console.error(`[Probe] Failed: ${msg}`);
        return { ok: false, error: msg };
      } finally {
        activeJob = null;
      }
    },
    async testTelegram() {
      if (!cfg.telegram.token || !cfg.telegram.chatId) {
        return { ok: false, error: 'TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be configured first.' };
      }
      const ctx = getIstContext();
      const res = await sendAdminNotice(
        cfg.telegram,
        `✅ <b>Instamart Watch Test Alert</b>\n\nDashboard connectivity verified at <b>${ctx.timeString}</b>.`
      );
      if (res.ok) console.log('[Dashboard] Test Telegram alert delivered.');
      else console.error(`[Dashboard] Test Telegram failed: ${res.error}`);
      return res;
    },
    rotateProfile() {
      if (activeJob) return { ok: false, error: 'Cannot rotate browser profile while a scan is running.' };
      const ok = resetBrowserProfile(cfg.dataDir);
      console.log(`[Dashboard] Browser profile rotated (ok=${ok}).`);
      return { ok };
    },
    setPaused(paused) {
      const state = loadState(cfg.dataDir);
      state.paused = Boolean(paused);
      saveState(cfg.dataDir, state);
      writeHeartbeat(cfg.dataDir, state.paused ? 'paused' : 'idle');
      console.log(`[Dashboard] Scheduler ${state.paused ? 'PAUSED' : 'RESUMED'}.`);
      return state;
    }
  };

  if (startDashboard) {
    dashboard = createDashboardServer(controller);
    await dashboard.start(cfg.dashboard.port);
  }

  const shutdown = (sig) => {
    console.log(`[Runner] Received ${sig}, shutting down cleanly...`);
    ac.abort();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  let firstRun = true;

  while (!ac.signal.aborted) {
    const cycleStart = Date.now();
    const state = loadState(cfg.dataDir);
    const intervalMs = cfg.schedule.intervalMinutes * 60 * 1000;
    const ctx = getIstContext({
      nowMs: cycleStart,
      refreshCycle: cfg.schedule.refreshCycle,
      resetDay: cfg.schedule.weeklyResetDay
    });

    if (state.paused) {
      console.log('[Scheduler] Paused via dashboard; skipping tick.');
      writeHeartbeat(cfg.dataDir, 'paused', { istTime: ctx.timeString });
    } else if (!isConfigured()) {
      console.warn('[Scheduler] SWIGGY_STORE_ID not set yet; configure it in the dashboard.');
      writeHeartbeat(cfg.dataDir, 'unconfigured', { istTime: ctx.timeString });
    } else if (isWithinActiveWindow(ctx.hour, cfg.schedule.activeStartHour, cfg.schedule.activeEndHour)) {
      if (!flags.skipJitter && cfg.schedule.jitterMaxSeconds > 0 && !firstRun) {
        const jitterMs = Math.floor(Math.random() * cfg.schedule.jitterMaxSeconds * 1000);
        console.log(`[Scheduler] Applying polite jitter of ${(jitterMs / 1000).toFixed(1)}s...`);
        await sleepInterruptible(jitterMs, ac.signal);
      }
      if (!ac.signal.aborted && !activeJob) {
        activeJob = { kind: 'scheduler', groups: null, startedAt: Date.now() };
        try {
          await runCycle(cfg, { dryRun: flags.dryRun, groupsOverride: flags.groupsOverride, trigger: 'scheduler' });
        } finally {
          activeJob = null;
        }
      }
    } else {
      console.log(
        `[Scheduler] Outside active IST window (${cfg.schedule.activeStartHour}:00-${cfg.schedule.activeEndHour}:59). Current: ${ctx.timeString}. Sleeping...`
      );
      writeHeartbeat(cfg.dataDir, 'sleeping', { istTime: ctx.timeString });
    }

    firstRun = false;
    const elapsedMs = Date.now() - cycleStart;
    const waitMs = Math.max(30 * 1000, intervalMs - elapsedMs);
    nextTickAt = Date.now() + waitMs;
    console.log(`[Scheduler] Next tick in ${(waitMs / 60000).toFixed(1)} min.`);
    await sleepInterruptible(waitMs, ac.signal);
  }

  if (dashboard) await dashboard.close();
  writeHeartbeat(cfg.dataDir, 'stopped');
  console.log('[Runner] Exited cleanly.');
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[Runner] Fatal error:', err?.message || err);
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  acquireLock,
  releaseLock,
  selectDueGroups,
  runCycle
};
