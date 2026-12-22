'use strict';

const fs = require('fs');
const path = require('path');

const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function readJsonAtomic(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (err) {
    console.warn(`[Storage] Failed to parse ${filePath}, using fallback:`, err.message);
  }
  return fallback;
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const content = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function getCacheFilePath(dataDir) {
  return path.join(dataDir, 'deals_cache_noice.json');
}

function emptyCache() {
  return {
    lastDate: null,
    lastRunId: null,
    lastRunHour: null,
    lastCycleId: null,
    lastDailyCycleId: null,
    lastWeeklyCycleId: null,
    items: {},
    lastRuns: {}
  };
}

function loadCache(dataDir) {
  const raw = readJsonAtomic(getCacheFilePath(dataDir), null);
  if (!raw || typeof raw !== 'object') return emptyCache();
  return {
    ...emptyCache(),
    ...raw,
    items: raw.items && typeof raw.items === 'object' ? raw.items : {},
    lastRuns: raw.lastRuns && typeof raw.lastRuns === 'object' ? raw.lastRuns : {}
  };
}

function saveCacheAtomic(dataDir, cache) {
  writeJsonAtomic(getCacheFilePath(dataDir), cache);
}

function getIstWeekStart(istDate, resetDay = 1) {
  const day = istDate.getUTCDay(); // 0 = Sun, 1 = Mon, ...
  const diffDays = (day - resetDay + 7) % 7;
  const start = new Date(istDate.getTime() - diffDays * 24 * 60 * 60 * 1000);
  return start.toISOString().slice(0, 10);
}

function getIstContext({ nowMs = Date.now(), refreshCycle = 'weekly', resetDay = 1 } = {}) {
  const istDate = new Date(nowMs + IST_OFFSET_MS);
  const dateStr = istDate.toISOString().slice(0, 10);
  const hour = istDate.getUTCHours();
  const minute = istDate.getUTCMinutes();
  const minuteSlot = minute < 30 ? '00' : '30';
  const runId = `${dateStr}-${String(hour).padStart(2, '0')}:${minuteSlot}`;

  const dailyCycleId = `D-${dateStr}`;
  const weeklyCycleId = `W-${getIstWeekStart(istDate, resetDay)}`;
  const cycleId = refreshCycle === 'daily' ? dailyCycleId : weeklyCycleId;

  const timeString =
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Kolkata',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    }).format(new Date(nowMs)) + ' IST';

  return { dateStr, hour, minute, runId, cycleId, dailyCycleId, weeklyCycleId, nowMs, timeString };
}

function isWithinActiveWindow(hour, startHour, endHour) {
  if (startHour <= endHour) {
    return hour >= startHour && hour <= endHour;
  }
  return hour >= startHour || hour <= endHour;
}

function normalizeProductName(name) {
  if (!name) return '';
  let str = String(name).trim().toLowerCase();
  str = str.replace(/\([^)]*\)/g, ' ');
  str = str.replace(/[-\s,]+(?:uk\s*\d+|\d+\s*uk)\b/gi, ' ');
  str = str.replace(/[-\s,]+(?:xs|s|m|l|xl|xxl|xxxl)\b/gi, ' ');
  str = str.replace(/\b\d+\s*w\b/gi, ' ');
  str = str.replace(/\b\d+\s*piece(?:s)?\b/gi, ' ');
  str = str.replace(/\b\d+k\b/gi, ' ');
  str = str.replace(/[-_,\s]+/g, ' ').trim();
  return str;
}

function extractPackFromItem(item) {
  if (item.pack && typeof item.pack === 'string' && item.pack.trim()) {
    return item.pack
      .trim()
      .toLowerCase()
      .replace(/\s*(?:x|\*)\s*\d+\b/gi, '')
      .replace(/\b(?:pack|set|combo)\s*of\s*\d+\b/gi, '')
      .replace(/\s+/g, '');
  }
  if (item.name && typeof item.name === 'string') {
    const m = item.name.match(/\b\d+(?:\.\d+)?\s*(?:ml|l|ltr|litres?|g|gm|gms|grams?|kg|kgs|pcs|pieces?|pack|units?)\b/i);
    if (m) return m[0].toLowerCase().replace(/\s+/g, '');
  }
  return '';
}

function getCanonicalItemKey(item) {
  const pack = extractPackFromItem(item);
  if (item.parentProductId) {
    return pack ? `pid:${item.parentProductId}:${pack}` : `pid:${item.parentProductId}`;
  }
  const norm = normalizeProductName(item.name);
  if (norm) {
    return pack ? `name:${norm}:${pack}` : `name:${norm}`;
  }
  return (item.name || '').trim().toLowerCase() || String(item.skuId || '');
}

/**
 * Pure evaluation step: returns alert candidates and updated in-memory tracking metadata
 * without marking items as alerted on disk until Telegram delivery confirms success.
 */
function evaluateDeals(items, cache, options = {}) {
  const minDiscount = Number.isFinite(options.minDiscount) ? options.minDiscount : 70;
  const refreshCycle = options.refreshCycle === 'daily' ? 'daily' : 'weekly';
  const resetDay = Number.isFinite(options.weeklyResetDay) ? options.weeklyResetDay : 1;
  const startHour = Number.isFinite(options.activeStartHour) ? options.activeStartHour : 9;

  const ctx = options.context || getIstContext({ refreshCycle, resetDay });
  const { dateStr, hour, runId, cycleId, dailyCycleId, weeklyCycleId, nowMs } = ctx;

  const isDailyFirstRun =
    cache.lastDailyCycleId !== dailyCycleId ||
    (!cache.lastDailyCycleId && cache.lastDate !== dateStr) ||
    (hour === startHour && (cache.lastRunHour === null || cache.lastRunHour < startHour));

  const isWeeklyFirstRun =
    cache.lastWeeklyCycleId !== weeklyCycleId ||
    (!cache.lastWeeklyCycleId && cache.lastCycleId !== cycleId && refreshCycle === 'weekly');

  const isFirstRunOfCycle = refreshCycle === 'weekly' ? isWeeklyFirstRun : isDailyFirstRun;

  // Dedupe candidates within this run by canonical key, preferring highest discount / lowest price.
  const bestByKey = new Map();
  let totalMetCriteria = 0;

  for (const item of items || []) {
    if (!item || !Number.isFinite(item.mrp) || !Number.isFinite(item.price)) continue;
    if (item.mrp <= 0 || item.price <= 0 || item.price > item.mrp) continue;
    if (item.discount < minDiscount) continue;

    const key = getCanonicalItemKey(item);
    if (!key) continue;

    const prevBest = bestByKey.get(key);
    if (!prevBest) {
      totalMetCriteria++;
      bestByKey.set(key, { ...item, canonicalKey: key });
    } else if (
      item.discount > prevBest.discount ||
      (item.discount === prevBest.discount && item.price < prevBest.price)
    ) {
      bestByKey.set(key, { ...item, canonicalKey: key });
    }
  }

  const alerts = [];
  const seenSnapshots = new Map();

  for (const [key, item] of bestByKey.entries()) {
    const prev = cache.items?.[key] || null;
    const prevAlertedDisc = prev
      ? (prev.lastAlertedDiscount !== undefined ? prev.lastAlertedDiscount : null)
      : null;
    const prevAlertedPrice = prev
      ? (prev.lastAlertedPrice !== undefined ? prev.lastAlertedPrice : null)
      : null;

    const alreadyAlertedInCycle =
      prev &&
      ((prev.lastAlertedCycle && prev.lastAlertedCycle === cycleId) ||
        (!prev.lastAlertedCycle && refreshCycle === 'daily' && prev.lastAlertedDate === dateStr));

    const isDiscountChange = prev && prevAlertedDisc !== null && item.discount !== prevAlertedDisc;
    const isPriceDrop = isDiscountChange && item.discount > prevAlertedDisc;

    let shouldAlert = false;
    let alertType = 'NEW_DEAL';

    if (isFirstRunOfCycle) {
      shouldAlert = true;
      alertType = prev && prevAlertedDisc !== null
        ? (refreshCycle === 'weekly' ? 'WEEKLY_REFRESH' : 'DAILY_DROP')
        : 'NEW_DEAL';
    } else if (!prev || !alreadyAlertedInCycle) {
      shouldAlert = true;
      alertType = 'NEW_DEAL';
    } else if (isDiscountChange) {
      shouldAlert = true;
      alertType = isPriceDrop ? 'PRICE_DROP' : 'DISCOUNT_CHANGE';
    }

    seenSnapshots.set(key, item);

    if (shouldAlert) {
      alerts.push({
        ...item,
        alertType,
        prevPrice: prevAlertedPrice,
        prevDiscount: prevAlertedDisc
      });
    }
  }

  alerts.sort((a, b) => b.discount - a.discount || a.price - b.price);

  return {
    alerts,
    seenSnapshots,
    ctx,
    stats: {
      totalScanned: (items || []).length,
      totalMetCriteria,
      alertsCount: alerts.length,
      suppressedCount: Math.max(0, totalMetCriteria - alerts.length),
      refreshCycle,
      cycleId,
      isFirstRunOfCycle,
      evaluatedAt: nowMs
    }
  };
}

/**
 * Commits alerted state ONLY for deals whose Telegram batch succeeded.
 * Failed deals keep their prior lastAlerted* fields so the next cycle retries them.
 */
function commitDeliveryResults(cache, evaluation, deliveryResult = {}) {
  const committedSet = new Set(deliveryResult.committedKeys || []);
  const { ctx, seenSnapshots, stats } = evaluation;
  const { dateStr, hour, runId, cycleId, dailyCycleId, weeklyCycleId, nowMs } = ctx;

  const nextItems = { ...(cache.items || {}) };

  for (const [key, item] of seenSnapshots.entries()) {
    const prev = nextItems[key] || null;
    const wasDelivered = committedSet.has(key);

    nextItems[key] = {
      name: item.name,
      brand: item.brand || '',
      pack: item.pack || '',
      category: item.category || 'The NOICE Store',
      subCategory: item.subCategory || '',
      collectionId: item.collectionId || null,
      skuId: item.skuId || null,
      productId: item.productId || null,
      parentProductId: item.parentProductId || null,
      itemLink: item.itemLink || null,
      price: item.price,
      mrp: item.mrp,
      discount: item.discount,
      lastAlertedPrice: wasDelivered ? item.price : (prev?.lastAlertedPrice ?? null),
      lastAlertedDiscount: wasDelivered ? item.discount : (prev?.lastAlertedDiscount ?? null),
      lastAlertedDate: wasDelivered ? dateStr : (prev?.lastAlertedDate ?? null),
      lastAlertedTimestamp: wasDelivered ? nowMs : (prev?.lastAlertedTimestamp ?? null),
      lastAlertedHour: wasDelivered ? hour : (prev?.lastAlertedHour ?? null),
      lastAlertedCycle: wasDelivered ? cycleId : (prev?.lastAlertedCycle ?? null),
      lastSeenRunId: runId,
      firstSeen: prev?.firstSeen || nowMs,
      lastSeen: nowMs
    };
  }

  for (const [key, entry] of Object.entries(nextItems)) {
    if (nowMs - (entry.lastSeen || 0) > SIXTY_DAYS_MS) {
      delete nextItems[key];
    }
  }

  const nextRuns = {
    ...(cache.lastRuns || {}),
    [runId]: {
      timestamp: nowMs,
      cycleId,
      refreshCycle: stats.refreshCycle,
      totalScanned: stats.totalScanned,
      totalMetCriteria: stats.totalMetCriteria,
      alertsFound: stats.alertsCount,
      alertsDelivered: committedSet.size,
      alertsFailed: (deliveryResult.failedKeys || []).length,
      suppressedCount: stats.suppressedCount
    }
  };

  const runKeys = Object.keys(nextRuns);
  if (runKeys.length > 50) {
    runKeys.sort((a, b) => (nextRuns[a].timestamp || 0) - (nextRuns[b].timestamp || 0));
    for (let i = 0; i < runKeys.length - 50; i++) {
      delete nextRuns[runKeys[i]];
    }
  }

  // Always advance cycle markers: any item whose Telegram batch failed keeps its
  // prior lastAlertedCycle, so the next cycle retries only the failed items
  // without re-alerting items that were already delivered.
  return {
    lastDate: dateStr,
    lastRunHour: hour,
    lastRunId: runId,
    lastCycleId: cycleId,
    lastDailyCycleId: dailyCycleId,
    lastWeeklyCycleId: weeklyCycleId,
    items: nextItems,
    lastRuns: nextRuns
  };
}

module.exports = {
  getCacheFilePath,
  emptyCache,
  loadCache,
  saveCacheAtomic,
  readJsonAtomic,
  writeJsonAtomic,
  getIstContext,
  isWithinActiveWindow,
  normalizeProductName,
  extractPackFromItem,
  getCanonicalItemKey,
  evaluateDeals,
  commitDeliveryResults
};
