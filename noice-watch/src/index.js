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

const LOCK_STALE_MS = 20 * 60 * 1000;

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
    lastRunByGroup: raw.lastRunByGroup && typeof raw.lastRunByGroup === 'object' ? raw.lastRunByGroup : {}
  };
}

function saveState(dataDir, state) {
  writeJsonAtomic(getStatePath(dataDir), state);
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

/**
 * Selects groups due this tick while capping warm groups per tick so a single
 * Oracle VM IP spreads category scans smoothly over time.
 */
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
    // Allow 90s early tolerance so 30-min ticks don't drift past interval boundary.
    const dueAt = lastTs + Math.max(0, g.intervalMinutes * 60 * 1000 - 90 * 1000);
    if (!forceAllEnabled && ctx.nowMs < dueAt) continue;

    if (g.tier === 'hot') {
      dueHot.push(g);
    } else {
      dueWarm.push({ group: g, lastTs });
    }
  }

  // Pick the stalest warm group(s) first so Fresh/Grocery alternate evenly.
  dueWarm.sort((a, b) => a.lastTs - b.lastTs);
  const pickedWarm = dueWarm.slice(0, maxWarmGroupsPerTick).map((x) => x.group);

  return [...dueHot, ...pickedWarm];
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

async function runCycle(cfg, { dryRun = false, forceAllEnabled = false, groupsOverride = null } = {}) {
  const ctx = getIstContext({
    refreshCycle: cfg.schedule.refreshCycle,
    resetDay: cfg.schedule.weeklyResetDay
  });

  if (!acquireLock(cfg.dataDir)) {
    console.warn('[Runner] Previous cycle still holds lock; skipping overlapping run.');
    return { ok: true, skipped: true };
  }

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

    const tasks = dueGroups.flatMap((g) => g.tasks);
    console.log(
      `[Runner] Due groups: ${dueGroups.map((g) => `${g.id}(${g.tasks.length})`).join(', ')} | total raw tasks=${tasks.length}`
    );
    writeHeartbeat(cfg.dataDir, 'running', { runId: ctx.runId, dueGroups: dueGroups.map((g) => g.id) });

    let scrapeRes;
    try {
      scrapeRes = await scrapeTasks(cfg, tasks);
    } catch (err) {
      const safeMsg = redactToken(err?.message || String(err), cfg.telegram.token);
      console.error(`[Runner] Scrape error: ${safeMsg}`);
      await handleFailureState(cfg, state, { groups: dueGroups.map((g) => g.id), detail: safeMsg }, { dryRun });
      writeHeartbeat(cfg.dataDir, 'error', { runId: ctx.runId, error: safeMsg });
      return { ok: false, error: safeMsg };
    }

    const totalItems = dueGroups.reduce((acc, g) => acc + (scrapeRes.itemsByGroup?.[g.id]?.length || 0), 0);
    console.log(
      `[Runner] Scrape complete | mode=${scrapeRes.modeUsed} | origin=${scrapeRes.origin} | items=${totalItems} | statuses=${JSON.stringify(scrapeRes.stats?.statuses || {})} | wafHits=${scrapeRes.stats?.wafHits || 0}`
    );

    if (totalItems === 0) {
      await handleFailureState(
        cfg,
        state,
        {
          groups: dueGroups.map((g) => g.id),
          modeUsed: scrapeRes.modeUsed,
          wafBlocked: scrapeRes.wafBlocked,
          statuses: scrapeRes.stats?.statuses,
          detail: scrapeRes.stats?.lastError || '0 items returned'
        },
        { dryRun }
      );
      writeHeartbeat(cfg.dataDir, 'error', { runId: ctx.runId, error: '0 items returned' });
      return { ok: false, error: '0 items returned' };
    }

    let anySendFailed = false;
    let totalAlertsFound = 0;
    let totalAlertsDelivered = 0;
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

    writeHeartbeat(cfg.dataDir, 'idle', {
      runId: ctx.runId,
      mode: scrapeRes.modeUsed,
      groups: completedGroups,
      items: totalItems,
      alertsSent: totalAlertsDelivered
    });

    return {
      ok: !anySendFailed && completedGroups.length > 0,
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
  const flags = parseArgs(process.argv);
  const cfg = loadConfig(process.env);

  if (flags.listGroups) {
    console.log(`Catalog: ${cfg.catalog.categoryCount} categories / ${cfg.catalog.totalTasks} normalized tasks`);
    for (const g of Object.values(cfg.groups)) {
      console.log(
        `  ${g.enabled ? '[ON ]' : '[OFF]'} ${g.id.padEnd(10)} tier=${g.tier.padEnd(4)} every=${String(g.intervalMinutes).padStart(3)}m cycle=${g.refreshCycle.padEnd(6)} min=${g.minDiscount ?? 'tier'}% tasks=${g.tasks.length}${g.onlyDayOfWeek === 3 ? ' (Wed)' : ''} — ${g.name}`
      );
    }
    process.exit(0);
  }

  const requireTelegram = !flags.probe && !flags.dryRun;
  const errors = validateConfig(cfg, { requireTelegram });
  if (errors.length > 0) {
    console.error('❌ Configuration error(s):');
    for (const e of errors) console.error(`   • ${e}`);
    process.exit(1);
  }

  const activeGroups = Object.values(cfg.groups).filter((g) => g.enabled);
  console.log('====================================================');
  console.log('✨ Instamart Watchlist (Stage 1+2 / Dokploy ARM64)');
  console.log(`• Enabled groups: ${activeGroups.map((g) => `${g.id}(${g.tasks.length})`).join(', ')}`);
  console.log(`• Warm groups/tick cap: ${cfg.schedule.maxWarmGroupsPerTick} | Tick: every ${cfg.schedule.intervalMinutes} min (jitter 0-${cfg.schedule.jitterMaxSeconds}s)`);
  console.log(`• Store: sid=${cfg.store.sid} pid=${cfg.store.pid} secid=${cfg.store.secid || '(none)'}`);
  console.log(`• Brand filters: ${cfg.filters.enableBrandFilters} (${Object.keys(cfg.filters.brandThresholds).length} rules) | 30d cooldown: ${cfg.filters.enableStaticCooldown}`);
  console.log(`• Scrape mode: ${cfg.scrape.mode} | Stealth: ${cfg.scrape.stealthEnabled} | Proxy: ${cfg.scrape.proxyUrl ? 'configured' : 'none'} | Cookie: ${cfg.scrape.cookie ? 'configured' : 'none'}`);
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
      groupsOverride: flags.groupsOverride
    });
    process.exit(res.ok ? 0 : 1);
  }

  const ac = new AbortController();
  const shutdown = (sig) => {
    console.log(`[Runner] Received ${sig}, shutting down cleanly...`);
    ac.abort();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  const intervalMs = cfg.schedule.intervalMinutes * 60 * 1000;
  let firstRun = true;

  while (!ac.signal.aborted) {
    const cycleStart = Date.now();
    const ctx = getIstContext({
      nowMs: cycleStart,
      refreshCycle: cfg.schedule.refreshCycle,
      resetDay: cfg.schedule.weeklyResetDay
    });

    if (isWithinActiveWindow(ctx.hour, cfg.schedule.activeStartHour, cfg.schedule.activeEndHour)) {
      if (!flags.skipJitter && cfg.schedule.jitterMaxSeconds > 0 && !firstRun) {
        const jitterMs = Math.floor(Math.random() * cfg.schedule.jitterMaxSeconds * 1000);
        console.log(`[Scheduler] Applying polite jitter of ${(jitterMs / 1000).toFixed(1)}s...`);
        await sleepInterruptible(jitterMs, ac.signal);
      }
      if (!ac.signal.aborted) {
        await runCycle(cfg, { dryRun: flags.dryRun, groupsOverride: flags.groupsOverride });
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
    console.log(`[Scheduler] Next tick in ${(waitMs / 60000).toFixed(1)} min.`);
    await sleepInterruptible(waitMs, ac.signal);
  }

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
