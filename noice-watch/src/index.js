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
const { scrapeNoiceDeals, probeConnectivity, resetBrowserProfile } = require('./scraper');
const { sendBatchAlerts, sendAdminNotice, redactToken } = require('./telegram');

const LOCK_STALE_MS = 15 * 60 * 1000;

function parseArgs(argv) {
  const flags = new Set(argv.slice(2));
  return {
    once: flags.has('--once'),
    dryRun: flags.has('--dry-run'),
    probe: flags.has('--probe'),
    skipJitter: flags.has('--skip-jitter')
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

  // Recover stale lock from a crashed container/process.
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
  return readJsonAtomic(getStatePath(dataDir), {
    consecutiveFailures: 0,
    consecutiveWafBlocks: 0,
    lastFailureAlertAt: 0,
    failureAlertActive: false
  });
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

async function handleFailureState(cfg, state, reason, { dryRun }) {
  const next = {
    ...state,
    consecutiveFailures: (state.consecutiveFailures || 0) + 1
  };

  if (reason.wafBlocked) {
    next.consecutiveWafBlocks = (next.consecutiveWafBlocks || 0) + 1;
    if (next.consecutiveWafBlocks >= cfg.scrape.profileRotateFailures) {
      console.warn(
        `[Stealth] ${next.consecutiveWafBlocks} consecutive WAF blocks — rotating persistent browser profile.`
      );
      if (!dryRun) {
        resetBrowserProfile(cfg.dataDir);
      }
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
      `⚠️ <b>NOICE Watch Health Warning</b>\n\n` +
      `Failed <b>${next.consecutiveFailures}</b> consecutive scans.\n` +
      `• Last mode: <code>${reason.modeUsed || 'n/a'}</code>\n` +
      `• WAF blocked: <b>${reason.wafBlocked ? 'Yes' : 'No'}</b>\n` +
      `• Statuses: <code>${JSON.stringify(reason.statuses || {})}</code>\n` +
      `• Detail: <code>${String(reason.detail || '0 items returned').slice(0, 200)}</code>\n\n` +
      `<i>If OCI IP is challenged, run <code>npm run probe</code> and consider setting SWIGGY_COOKIE or PROXY_URL.</i>`;
    const res = await sendAdminNotice(cfg.telegram, summary);
    if (res.ok) {
      next.lastFailureAlertAt = Date.now();
      next.failureAlertActive = true;
    }
  }

  if (!dryRun) saveState(cfg.dataDir, next);
  return next;
}

async function handleSuccessState(cfg, state, { dryRun, modeUsed, itemsCount }) {
  const wasAlertActive = Boolean(state.failureAlertActive);
  const next = {
    consecutiveFailures: 0,
    consecutiveWafBlocks: 0,
    lastFailureAlertAt: state.lastFailureAlertAt || 0,
    failureAlertActive: false
  };

  if (wasAlertActive && !dryRun && cfg.telegram.token && cfg.telegram.chatId) {
    await sendAdminNotice(
      cfg.telegram,
      `✅ <b>NOICE Watch Recovered</b>\n\nScrape succeeded via <code>${modeUsed}</code> (${itemsCount} items scanned).`
    );
  }

  if (!dryRun) saveState(cfg.dataDir, next);
  return next;
}

async function runCycle(cfg, { dryRun = false } = {}) {
  const ctx = getIstContext({
    refreshCycle: cfg.schedule.refreshCycle,
    resetDay: cfg.schedule.weeklyResetDay
  });

  if (!acquireLock(cfg.dataDir)) {
    console.warn('[Runner] Previous cycle still holds lock; skipping overlapping run.');
    return { ok: true, skipped: true };
  }

  try {
    writeHeartbeat(cfg.dataDir, 'running', { runId: ctx.runId });
    const state = loadState(cfg.dataDir);

    let scrapeRes;
    try {
      scrapeRes = await scrapeNoiceDeals(cfg);
    } catch (err) {
      const safeMsg = redactToken(err?.message || String(err), cfg.telegram.token);
      console.error(`[Runner] Scrape error: ${safeMsg}`);
      await handleFailureState(cfg, state, { detail: safeMsg }, { dryRun });
      writeHeartbeat(cfg.dataDir, 'error', { runId: ctx.runId, error: safeMsg });
      return { ok: false, error: safeMsg };
    }

    const items = scrapeRes.items || [];
    console.log(
      `[Runner] Scraped ${items.length} unique NOICE items | mode=${scrapeRes.modeUsed} | origin=${scrapeRes.origin} | statuses=${JSON.stringify(scrapeRes.stats?.statuses || {})} | wafHits=${scrapeRes.stats?.wafHits || 0}`
    );

    if (items.length === 0) {
      await handleFailureState(
        cfg,
        state,
        {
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

    const cache = loadCache(cfg.dataDir);
    const evaluation = evaluateDeals(items, cache, {
      minDiscount: cfg.minDiscount,
      refreshCycle: cfg.schedule.refreshCycle,
      weeklyResetDay: cfg.schedule.weeklyResetDay,
      activeStartHour: cfg.schedule.activeStartHour,
      context: ctx
    });

    console.log(
      `[Tracker] Scanned=${evaluation.stats.totalScanned} | >=${cfg.minDiscount}%=${evaluation.stats.totalMetCriteria} | Alerts=${evaluation.stats.alertsCount} | Suppressed=${evaluation.stats.suppressedCount} | Cycle=${evaluation.stats.refreshCycle}/${evaluation.stats.cycleId}`
    );

    if (dryRun) {
      if (evaluation.alerts.length > 0) {
        console.log('[DryRun] Would alert these deals:');
        for (const d of evaluation.alerts.slice(0, 20)) {
          console.log(
            `  - [${d.alertType}] ${d.name} (${d.pack || 'n/a'}) | MRP ₹${d.mrp} -> ₹${d.price} (${d.discount}% OFF) | ${d.subCategory}`
          );
        }
        if (evaluation.alerts.length > 20) {
          console.log(`  ... and ${evaluation.alerts.length - 20} more.`);
        }
      }
      writeHeartbeat(cfg.dataDir, 'idle', { runId: ctx.runId, dryRun: true, items: items.length });
      return { ok: true, dryRun: true, alertsFound: evaluation.alerts.length };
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
        timeString: ctx.timeString,
        minDiscount: cfg.minDiscount
      });
      console.log(
        `[Telegram] Sent ${deliveryResult.messagesSent}/${deliveryResult.totalBatches} batch(es) | committed=${deliveryResult.committedKeys.length} | failed=${deliveryResult.failedKeys.length}`
      );
    }

    const nextCache = commitDeliveryResults(cache, evaluation, deliveryResult);
    saveCacheAtomic(cfg.dataDir, nextCache);

    await handleSuccessState(cfg, state, {
      dryRun: false,
      modeUsed: scrapeRes.modeUsed,
      itemsCount: items.length
    });

    const ok = deliveryResult.messagesFailed === 0;
    writeHeartbeat(cfg.dataDir, 'idle', {
      runId: ctx.runId,
      mode: scrapeRes.modeUsed,
      items: items.length,
      alertsSent: deliveryResult.committedKeys.length,
      alertsFailed: deliveryResult.failedKeys.length
    });
    return {
      ok,
      itemsCount: items.length,
      alertsFound: evaluation.alerts.length,
      alertsDelivered: deliveryResult.committedKeys.length
    };
  } finally {
    releaseLock(cfg.dataDir);
  }
}

async function main() {
  loadDotEnv();
  const flags = parseArgs(process.argv);
  const cfg = loadConfig(process.env);

  const requireTelegram = !flags.probe && !flags.dryRun;
  const errors = validateConfig(cfg, { requireTelegram });
  if (errors.length > 0) {
    console.error('❌ Configuration error(s):');
    for (const e of errors) console.error(`   • ${e}`);
    process.exit(1);
  }

  console.log('====================================================');
  console.log('✨ NOICE Store Watchlist (Dokploy / ARM64 Minimal)');
  console.log(`• Collections: ${cfg.collections.length} (from swiggy-hunter-v4.js)`);
  console.log(`• Store: sid=${cfg.store.sid} pid=${cfg.store.pid} secid=${cfg.store.secid || '(none)'}`);
  console.log(`• Threshold: >= ${cfg.minDiscount}% OFF | Cycle: ${cfg.schedule.refreshCycle}`);
  console.log(
    `• Schedule: every ${cfg.schedule.intervalMinutes} min (jitter 0-${cfg.schedule.jitterMaxSeconds}s), ${String(cfg.schedule.activeStartHour).padStart(2, '0')}:00-${String(cfg.schedule.activeEndHour).padStart(2, '0')}:59 IST`
  );
  console.log(
    `• Scrape mode: ${cfg.scrape.mode} | Stealth: ${cfg.scrape.stealthEnabled} | Proxy: ${cfg.scrape.proxyUrl ? 'configured' : 'none'} | Cookie: ${cfg.scrape.cookie ? 'configured' : 'none'}`
  );
  console.log(`• Data dir: ${cfg.dataDir}`);
  console.log('====================================================');

  if (flags.probe) {
    const report = await probeConnectivity(cfg);
    console.log(JSON.stringify(report, null, 2));
    const ok = report.direct.some((d) => d.ok) || Boolean(report.browser?.ok);
    process.exit(ok ? 0 : 1);
  }

  if (flags.once) {
    const res = await runCycle(cfg, { dryRun: flags.dryRun });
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
        await runCycle(cfg, { dryRun: flags.dryRun });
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
    console.log(`[Scheduler] Next check in ${(waitMs / 60000).toFixed(1)} min.`);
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
  runCycle
};
