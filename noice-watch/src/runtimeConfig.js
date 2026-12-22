'use strict';

const fs = require('fs');
const path = require('path');
const { readJsonAtomic, writeJsonAtomic } = require('./tracker');

const ALLOWED_GROUPS = ['noice', 'topDeals', 'bazaar', 'fresh', 'grocery', 'snacks', 'beauty', 'household'];
const SECRET_ENV_KEYS = ['TELEGRAM_BOT_TOKEN', 'SWIGGY_COOKIE', 'PROXY_URL'];

function getOverridesPath(dataDir) {
  return path.join(dataDir, 'runtime-config.json');
}

function loadOverrides(dataDir) {
  const raw = readJsonAtomic(getOverridesPath(dataDir), {});
  return raw && typeof raw === 'object' ? raw : {};
}

function saveOverrides(dataDir, overrides) {
  writeJsonAtomic(getOverridesPath(dataDir), overrides);
}

function clearOverrides(dataDir) {
  try {
    fs.rmSync(getOverridesPath(dataDir), { force: true });
  } catch {}
}

/**
 * Builds an effective env map by layering runtime UI overrides over process.env.
 * Secrets are only overridden when explicitly provided (or explicitly cleared via null/empty flag).
 */
function buildEffectiveEnv(baseEnv, overrides = {}) {
  const env = { ...baseEnv };
  if (!overrides || typeof overrides !== 'object') return env;

  if (overrides.env && typeof overrides.env === 'object') {
    for (const [k, v] of Object.entries(overrides.env)) {
      if (v === undefined) continue;
      env[k] = v === null ? '' : String(v);
    }
  }
  return env;
}

/**
 * Applies per-group interval/cycle/minDiscount overrides on top of loadConfig()'s groups.
 */
function applyGroupOverrides(cfg, overrides = {}) {
  const groupOv = overrides?.groups;
  if (!groupOv || typeof groupOv !== 'object') return cfg;

  for (const [gid, patch] of Object.entries(groupOv)) {
    if (!cfg.groups[gid] || !patch || typeof patch !== 'object') continue;
    const g = cfg.groups[gid];
    if (patch.intervalMinutes !== undefined) {
      const n = parseInt(patch.intervalMinutes, 10);
      if (Number.isFinite(n)) g.intervalMinutes = Math.min(1440, Math.max(5, n));
    }
    if (patch.refreshCycle === 'daily' || patch.refreshCycle === 'weekly') {
      g.refreshCycle = patch.refreshCycle;
    }
    if (patch.minDiscount !== undefined && patch.minDiscount !== null && gid !== 'topDeals') {
      const n = parseInt(patch.minDiscount, 10);
      if (Number.isFinite(n)) {
        const clamped = Math.min(99, Math.max(1, n));
        g.minDiscount = clamped;
        g.tasks = g.tasks.map((t) => ({ ...t, minDiscount: clamped }));
      }
    }
  }
  return cfg;
}

function previewSecret(val) {
  if (!val) return '';
  const s = String(val);
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

function previewProxy(val) {
  if (!val) return '';
  try {
    const u = new URL(val);
    return `${u.protocol}//${u.username ? '***@' : ''}${u.host}`;
  } catch {
    return 'configured';
  }
}

function serializeConfigForUi(cfg, overrides = {}) {
  const groups = Object.values(cfg.groups).map((g) => ({
    id: g.id,
    name: g.name,
    tag: g.tag,
    tier: g.tier,
    enabled: g.enabled,
    intervalMinutes: g.intervalMinutes,
    minDiscount: g.minDiscount,
    refreshCycle: g.refreshCycle,
    onlyDayOfWeek: g.onlyDayOfWeek,
    taskCount: g.tasks.length
  }));

  let customBrands = {};
  try {
    if (overrides.env?.BRAND_MIN_DISCOUNTS) {
      customBrands = JSON.parse(overrides.env.BRAND_MIN_DISCOUNTS);
    } else if (process.env.BRAND_MIN_DISCOUNTS) {
      customBrands = JSON.parse(process.env.BRAND_MIN_DISCOUNTS);
    }
  } catch {}

  return {
    store: {
      sid: cfg.store.sid,
      pid: cfg.store.pid,
      secid: cfg.store.secid
    },
    telegram: {
      chatId: cfg.telegram.chatId,
      hasToken: Boolean(cfg.telegram.token),
      tokenPreview: previewSecret(cfg.telegram.token)
    },
    schedule: { ...cfg.schedule },
    thresholds: {
      noiceMinDiscount: cfg.groups.noice?.minDiscount ?? 70,
      freshMinDiscount: cfg.groups.fresh?.minDiscount ?? 60,
      groceryMinDiscount: cfg.groups.grocery?.minDiscount ?? 60,
      bazaarMinDiscount: cfg.groups.bazaar?.minDiscount ?? 60,
      snacksMinDiscount: cfg.groups.snacks?.minDiscount ?? 70,
      beautyMinDiscount: cfg.groups.beauty?.minDiscount ?? 70,
      householdMinDiscount: cfg.groups.household?.minDiscount ?? 85,
      electronicsTopDealMinDiscount: Number(
        overrides.env?.ELECTRONICS_TOP_DEAL_MIN_DISCOUNT ||
          process.env.ELECTRONICS_TOP_DEAL_MIN_DISCOUNT ||
          89
      )
    },
    scrape: {
      mode: cfg.scrape.mode,
      stealthEnabled: cfg.scrape.stealthEnabled,
      blockHeavyResources: cfg.scrape.blockHeavyResources,
      maxPagesPerCollection: cfg.scrape.maxPagesPerCollection,
      collectionDelayMinMs: cfg.scrape.collectionDelayMinMs,
      collectionDelayMaxMs: cfg.scrape.collectionDelayMaxMs,
      profileRotateFailures: cfg.scrape.profileRotateFailures,
      baseUrls: cfg.scrape.baseUrls.join(','),
      buildVersion: cfg.scrape.buildVersion,
      hasCookie: Boolean(cfg.scrape.cookie),
      hasProxy: Boolean(cfg.scrape.proxyUrl),
      proxyPreview: previewProxy(cfg.scrape.proxyUrl),
      deviceId: cfg.scrape.deviceId
    },
    filters: {
      enableBrandFilters: cfg.filters.enableBrandFilters,
      enableStaticCooldown: cfg.filters.enableStaticCooldown,
      customBrandThresholds: customBrands,
      builtInBrandCount: Object.keys(cfg.filters.brandThresholds || {}).length,
      builtInBrands: cfg.filters.brandThresholds || {},
      brandMaxPrices: cfg.filters.brandMaxPrices || {}
    },
    alerts: { ...cfg.alerts },
    groups,
    dashboard: {
      authEnabled: Boolean(cfg.dashboard?.password),
      port: cfg.dashboard?.port || 3000
    },
    hasOverrides: Boolean(
      (overrides.env && Object.keys(overrides.env).length > 0) ||
        (overrides.groups && Object.keys(overrides.groups).length > 0)
    ),
    updatedAt: overrides.updatedAt || null
  };
}

function clampInt(val, min, max, fallback) {
  const n = parseInt(val, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Validates and merges a PATCH payload from the dashboard into runtime-config.json.
 */
function mergeConfigPatch(existingOverrides, patch = {}) {
  const env = { ...(existingOverrides?.env || {}) };
  const groups = { ...(existingOverrides?.groups || {}) };
  const errors = [];

  if (patch.store && typeof patch.store === 'object') {
    if (patch.store.sid !== undefined) env.SWIGGY_STORE_ID = String(patch.store.sid).trim();
    if (patch.store.pid !== undefined) env.SWIGGY_PRIMARY_STORE_ID = String(patch.store.pid).trim();
    if (patch.store.secid !== undefined) env.SWIGGY_SECONDARY_STORE_ID = String(patch.store.secid).trim();
  }

  if (patch.telegram && typeof patch.telegram === 'object') {
    if (patch.telegram.chatId !== undefined) env.TELEGRAM_CHAT_ID = String(patch.telegram.chatId).trim();
    if (patch.telegram.clearToken) {
      env.TELEGRAM_BOT_TOKEN = '';
    } else if (typeof patch.telegram.token === 'string' && patch.telegram.token.trim()) {
      env.TELEGRAM_BOT_TOKEN = patch.telegram.token.trim();
    }
  }

  if (patch.schedule && typeof patch.schedule === 'object') {
    if (patch.schedule.intervalMinutes !== undefined) env.INTERVAL_MINUTES = String(clampInt(patch.schedule.intervalMinutes, 5, 1440, 30));
    if (patch.schedule.maxWarmGroupsPerTick !== undefined) env.MAX_WARM_GROUPS_PER_TICK = String(clampInt(patch.schedule.maxWarmGroupsPerTick, 1, 10, 1));
    if (patch.schedule.jitterMaxSeconds !== undefined) env.JITTER_MAX_SECONDS = String(clampInt(patch.schedule.jitterMaxSeconds, 0, 600, 120));
    if (patch.schedule.activeStartHour !== undefined) env.ACTIVE_START_HOUR = String(clampInt(patch.schedule.activeStartHour, 0, 23, 9));
    if (patch.schedule.activeEndHour !== undefined) env.ACTIVE_END_HOUR = String(clampInt(patch.schedule.activeEndHour, 0, 23, 23));
    if (patch.schedule.refreshCycle === 'daily' || patch.schedule.refreshCycle === 'weekly') env.REFRESH_CYCLE = patch.schedule.refreshCycle;
    if (patch.schedule.warmRefreshCycle === 'daily' || patch.schedule.warmRefreshCycle === 'weekly') env.WARM_REFRESH_CYCLE = patch.schedule.warmRefreshCycle;
    if (patch.schedule.weeklyResetDay !== undefined) env.WEEKLY_RESET_DAY = String(clampInt(patch.schedule.weeklyResetDay, 0, 6, 1));
  }

  if (patch.thresholds && typeof patch.thresholds === 'object') {
    const map = {
      noiceMinDiscount: 'NOICE_MIN_DISCOUNT',
      freshMinDiscount: 'FRESH_MIN_DISCOUNT',
      groceryMinDiscount: 'GROCERY_MIN_DISCOUNT',
      bazaarMinDiscount: 'BAZAAR_MIN_DISCOUNT',
      snacksMinDiscount: 'SNACKS_MIN_DISCOUNT',
      beautyMinDiscount: 'BEAUTY_MIN_DISCOUNT',
      householdMinDiscount: 'HOUSEHOLD_MIN_DISCOUNT',
      electronicsTopDealMinDiscount: 'ELECTRONICS_TOP_DEAL_MIN_DISCOUNT'
    };
    for (const [k, envKey] of Object.entries(map)) {
      if (patch.thresholds[k] !== undefined) {
        env[envKey] = String(clampInt(patch.thresholds[k], 1, 99, 70));
      }
    }
  }

  if (patch.scrape && typeof patch.scrape === 'object') {
    if (['auto', 'direct', 'browser'].includes(patch.scrape.mode)) env.SCRAPE_MODE = patch.scrape.mode;
    if (patch.scrape.stealthEnabled !== undefined) env.STEALTH_ENABLED = patch.scrape.stealthEnabled ? 'true' : 'false';
    if (patch.scrape.blockHeavyResources !== undefined) env.BLOCK_HEAVY_RESOURCES = patch.scrape.blockHeavyResources ? 'true' : 'false';
    if (patch.scrape.maxPagesPerCollection !== undefined) env.MAX_PAGES_PER_COLLECTION = String(clampInt(patch.scrape.maxPagesPerCollection, 1, 10, 3));
    if (patch.scrape.collectionDelayMinMs !== undefined) env.COLLECTION_DELAY_MIN_MS = String(clampInt(patch.scrape.collectionDelayMinMs, 200, 30000, 1500));
    if (patch.scrape.collectionDelayMaxMs !== undefined) env.COLLECTION_DELAY_MAX_MS = String(clampInt(patch.scrape.collectionDelayMaxMs, 200, 60000, 3200));
    if (patch.scrape.profileRotateFailures !== undefined) env.PROFILE_ROTATE_FAILURES = String(clampInt(patch.scrape.profileRotateFailures, 1, 20, 3));
    if (patch.scrape.baseUrls !== undefined) env.SWIGGY_BASE_URLS = String(patch.scrape.baseUrls).trim();
    if (patch.scrape.buildVersion !== undefined) env.SWIGGY_BUILD_VERSION = String(patch.scrape.buildVersion).trim();
    if (patch.scrape.deviceId !== undefined) env.SWIGGY_DEVICE_ID = String(patch.scrape.deviceId).trim();

    if (patch.scrape.clearCookie) {
      env.SWIGGY_COOKIE = '';
    } else if (typeof patch.scrape.cookie === 'string' && patch.scrape.cookie.trim()) {
      env.SWIGGY_COOKIE = patch.scrape.cookie.trim();
    }

    if (patch.scrape.clearProxy) {
      env.PROXY_URL = '';
    } else if (typeof patch.scrape.proxyUrl === 'string' && patch.scrape.proxyUrl.trim()) {
      try {
        new URL(patch.scrape.proxyUrl.trim());
        env.PROXY_URL = patch.scrape.proxyUrl.trim();
      } catch {
        errors.push('PROXY_URL must be a valid URL (e.g. http://user:pass@host:port).');
      }
    }
  }

  if (patch.filters && typeof patch.filters === 'object') {
    if (patch.filters.enableBrandFilters !== undefined) env.ENABLE_BRAND_FILTERS = patch.filters.enableBrandFilters ? 'true' : 'false';
    if (patch.filters.enableStaticCooldown !== undefined) env.ENABLE_STATIC_COOLDOWN = patch.filters.enableStaticCooldown ? 'true' : 'false';
    if (patch.filters.customBrandThresholds && typeof patch.filters.customBrandThresholds === 'object') {
      const cleaned = {};
      for (const [brand, pct] of Object.entries(patch.filters.customBrandThresholds)) {
        const b = String(brand || '').trim();
        const n = parseInt(pct, 10);
        if (b && Number.isFinite(n) && n >= 1 && n <= 99) cleaned[b] = n;
      }
      env.BRAND_MIN_DISCOUNTS = JSON.stringify(cleaned);
    }
  }

  if (patch.alerts && typeof patch.alerts === 'object') {
    if (patch.alerts.failureThreshold !== undefined) env.FAILURE_ALERT_THRESHOLD = String(clampInt(patch.alerts.failureThreshold, 1, 50, 3));
    if (patch.alerts.failureCooldownMinutes !== undefined) env.FAILURE_ALERT_COOLDOWN_MINUTES = String(clampInt(patch.alerts.failureCooldownMinutes, 15, 10080, 360));
  }

  if (Array.isArray(patch.groups)) {
    const enabled = [];
    for (const g of patch.groups) {
      if (!g || !ALLOWED_GROUPS.includes(g.id)) continue;
      if (g.enabled) enabled.push(g.id);
      const prev = groups[g.id] || {};
      const next = { ...prev };
      if (g.intervalMinutes !== undefined) next.intervalMinutes = clampInt(g.intervalMinutes, 5, 1440, 30);
      if (g.refreshCycle === 'daily' || g.refreshCycle === 'weekly') next.refreshCycle = g.refreshCycle;
      if (g.minDiscount !== undefined && g.minDiscount !== null && g.id !== 'topDeals') {
        next.minDiscount = clampInt(g.minDiscount, 1, 99, 70);
      }
      groups[g.id] = next;
    }
    if (enabled.length === 0) {
      errors.push('At least one group must remain enabled.');
    } else {
      env.ENABLED_GROUPS = enabled.join(',');
    }
  }

  return {
    errors,
    overrides: {
      env,
      groups,
      updatedAt: Date.now()
    }
  };
}

module.exports = {
  ALLOWED_GROUPS,
  SECRET_ENV_KEYS,
  getOverridesPath,
  loadOverrides,
  saveOverrides,
  clearOverrides,
  buildEffectiveEnv,
  applyGroupOverrides,
  serializeConfigForUi,
  mergeConfigPatch
};
