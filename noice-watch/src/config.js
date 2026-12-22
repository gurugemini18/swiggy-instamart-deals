'use strict';

const fs = require('fs');
const path = require('path');

const catalog = require('./catalog.json');
const defaultFilters = require('./filters.json');

// Strictly the 16 collection IDs for "The NOICE Store" (synced from swiggy-hunter-v4.js).
const NOICE_COLLECTIONS = Object.freeze(
  (catalog.categories['The NOICE Store']?.tasks || []).map((t) => ({
    id: t.collectionId,
    name: t.name
  }))
);

function loadDotEnv(envPath = path.join(__dirname, '..', '.env')) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!key || Object.prototype.hasOwnProperty.call(process.env, key)) continue;
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

function parseIntClamped(raw, fallback, min, max) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function parseBool(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function parseList(raw, defaults) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return defaults;
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseBaseUrls(raw) {
  const defaults = ['https://instamart.in', 'https://www.swiggy.com'];
  if (!raw) return defaults;
  const urls = String(raw)
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter((u) => /^https?:\/\//i.test(u));
  return urls.length > 0 ? urls : defaults;
}

function collectSectionTasks(sectionName, { excludeTopDeals = false, minDiscount = 70 } = {}) {
  const tasks = [];
  for (const cat of Object.values(catalog.categories)) {
    if (cat.section !== sectionName) continue;
    for (const t of cat.tasks) {
      if (excludeTopDeals && t.isTopDeal) continue;
      tasks.push({ ...t, minDiscount });
    }
  }
  return tasks;
}

function buildGroups(env, enabledList, { noiceMinDiscount, refreshCycle, weeklyResetDay }) {
  const enabledSet = new Set(enabledList.map((g) => g.toLowerCase()));
  const warmRefreshCycle = String(env.WARM_REFRESH_CYCLE || 'daily').trim().toLowerCase() === 'weekly'
    ? 'weekly'
    : 'daily';

  const freshMin = parseIntClamped(env.FRESH_MIN_DISCOUNT, 60, 1, 99);
  const groceryMin = parseIntClamped(env.GROCERY_MIN_DISCOUNT, 60, 1, 99);
  const bazaarMin = parseIntClamped(env.BAZAAR_MIN_DISCOUNT, 60, 1, 99);
  const snacksMin = parseIntClamped(env.SNACKS_MIN_DISCOUNT, 70, 1, 99);
  const beautyMin = parseIntClamped(env.BEAUTY_MIN_DISCOUNT, 70, 1, 99);
  const householdMin = parseIntClamped(env.HOUSEHOLD_MIN_DISCOUNT, 85, 1, 99);
  const electronicsTopMin = parseIntClamped(env.ELECTRONICS_TOP_DEAL_MIN_DISCOUNT, 89, 1, 99);

  const topDealsEnabled = enabledSet.has('topdeals');

  const topDealThreshold = (t) => {
    if (t.section === 'Fresh') return freshMin;
    if (t.section === 'Grocery') return groceryMin;
    if (t.category === 'Electronics & Appliances') return electronicsTopMin;
    if (t.category === 'Cleaners & Repellents') return 70;
    return snacksMin;
  };

  const noiceTasks = (catalog.categories['The NOICE Store']?.tasks || []).map((t) => ({
    ...t,
    group: 'noice',
    minDiscount: noiceMinDiscount
  }));

  const topDealTasks = [];
  for (const cat of Object.values(catalog.categories)) {
    if (cat.key === 'The NOICE Store') continue;
    for (const t of cat.tasks) {
      if (t.isTopDeal) {
        topDealTasks.push({
          ...t,
          group: 'topDeals',
          minDiscount: topDealThreshold(t)
        });
      }
    }
  }

  const bazaarTasks = (catalog.categories['Wednesday Bazaar']?.tasks || []).map((t) => ({
    ...t,
    group: 'bazaar',
    minDiscount: bazaarMin
  }));

  const groups = {
    noice: {
      id: 'noice',
      name: 'The NOICE Store',
      tag: '✨',
      tier: 'hot',
      enabled: enabledSet.has('noice'),
      intervalMinutes: parseIntClamped(env.NOICE_INTERVAL_MINUTES || env.INTERVAL_MINUTES, 30, 5, 1440),
      minDiscount: noiceMinDiscount,
      refreshCycle,
      weeklyResetDay,
      onlyDayOfWeek: null,
      tasks: noiceTasks
    },
    topDeals: {
      id: 'topDeals',
      name: 'Top Deals Shortcuts',
      tag: '🔥',
      tier: 'hot',
      enabled: topDealsEnabled,
      intervalMinutes: parseIntClamped(env.TOP_DEALS_INTERVAL_MINUTES || env.INTERVAL_MINUTES, 30, 5, 1440),
      minDiscount: null, // per-task threshold
      refreshCycle: warmRefreshCycle,
      weeklyResetDay,
      onlyDayOfWeek: null,
      tasks: topDealTasks
    },
    bazaar: {
      id: 'bazaar',
      name: 'Wednesday Bazaar',
      tag: '🛍️',
      tier: 'hot',
      enabled: enabledSet.has('bazaar'),
      intervalMinutes: parseIntClamped(env.BAZAAR_INTERVAL_MINUTES, 60, 15, 1440),
      minDiscount: bazaarMin,
      refreshCycle: 'daily',
      weeklyResetDay,
      onlyDayOfWeek: 3, // Wednesday IST
      tasks: bazaarTasks
    },
    fresh: {
      id: 'fresh',
      name: 'Fresh Produce, Dairy & Meat',
      tag: '🥦',
      tier: 'warm',
      enabled: enabledSet.has('fresh'),
      intervalMinutes: parseIntClamped(env.FRESH_INTERVAL_MINUTES, 120, 30, 1440),
      minDiscount: freshMin,
      refreshCycle: warmRefreshCycle,
      weeklyResetDay,
      onlyDayOfWeek: null,
      tasks: collectSectionTasks('Fresh', { excludeTopDeals: topDealsEnabled, minDiscount: freshMin }).map((t) => ({
        ...t,
        group: 'fresh'
      }))
    },
    grocery: {
      id: 'grocery',
      name: 'Grocery, Staples & Breakfast',
      tag: '🌾',
      tier: 'warm',
      enabled: enabledSet.has('grocery'),
      intervalMinutes: parseIntClamped(env.GROCERY_INTERVAL_MINUTES, 120, 30, 1440),
      minDiscount: groceryMin,
      refreshCycle: warmRefreshCycle,
      weeklyResetDay,
      onlyDayOfWeek: null,
      tasks: collectSectionTasks('Grocery', { excludeTopDeals: topDealsEnabled, minDiscount: groceryMin }).map((t) => ({
        ...t,
        group: 'grocery'
      }))
    },
    snacks: {
      id: 'snacks',
      name: 'Snacks, Treats & Beverages',
      tag: '🍿',
      tier: 'warm',
      enabled: enabledSet.has('snacks'),
      intervalMinutes: parseIntClamped(env.SNACKS_INTERVAL_MINUTES, 180, 60, 1440),
      minDiscount: snacksMin,
      refreshCycle: warmRefreshCycle,
      weeklyResetDay,
      onlyDayOfWeek: null,
      tasks: collectSectionTasks('Snacks', { excludeTopDeals: topDealsEnabled, minDiscount: snacksMin }).map((t) => ({
        ...t,
        group: 'snacks'
      }))
    },
    beauty: {
      id: 'beauty',
      name: 'Beauty, Personal & Baby Care',
      tag: '🧴',
      tier: 'warm',
      enabled: enabledSet.has('beauty'),
      intervalMinutes: parseIntClamped(env.BEAUTY_INTERVAL_MINUTES, 240, 60, 1440),
      minDiscount: beautyMin,
      refreshCycle: warmRefreshCycle,
      weeklyResetDay,
      onlyDayOfWeek: null,
      tasks: collectSectionTasks('Beauty', { excludeTopDeals: topDealsEnabled, minDiscount: beautyMin }).map((t) => ({
        ...t,
        group: 'beauty'
      }))
    },
    household: {
      id: 'household',
      name: 'Home, Cleaning & Electronics',
      tag: '🧹',
      tier: 'warm',
      enabled: enabledSet.has('household'),
      intervalMinutes: parseIntClamped(env.HOUSEHOLD_INTERVAL_MINUTES, 360, 60, 1440),
      minDiscount: householdMin,
      refreshCycle: 'weekly',
      weeklyResetDay,
      onlyDayOfWeek: null,
      tasks: collectSectionTasks('Household', { excludeTopDeals: topDealsEnabled, minDiscount: householdMin }).map((t) => ({
        ...t,
        group: 'household'
      }))
    }
  };

  return groups;
}

function loadConfig(env = process.env) {
  const sid = String(env.SWIGGY_STORE_ID || '').trim();
  const pid = String(env.SWIGGY_PRIMARY_STORE_ID || sid).trim();
  const secid = String(env.SWIGGY_SECONDARY_STORE_ID || '').trim();

  const delayMin = parseIntClamped(env.COLLECTION_DELAY_MIN_MS, 1500, 200, 30000);
  const delayMax = parseIntClamped(env.COLLECTION_DELAY_MAX_MS, 3200, delayMin, 60000);

  const scrapeModeRaw = String(env.SCRAPE_MODE || 'auto').trim().toLowerCase();
  const scrapeMode = ['auto', 'direct', 'browser'].includes(scrapeModeRaw) ? scrapeModeRaw : 'auto';

  const refreshCycleRaw = String(env.REFRESH_CYCLE || 'weekly').trim().toLowerCase();
  const refreshCycle = refreshCycleRaw === 'daily' ? 'daily' : 'weekly';
  const warmRefreshCycle = String(env.WARM_REFRESH_CYCLE || 'daily').trim().toLowerCase() === 'weekly' ? 'weekly' : 'daily';
  const weeklyResetDay = parseIntClamped(env.WEEKLY_RESET_DAY, 1, 0, 6);

  const tokenRaw = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  const telegramToken = tokenRaw && tokenRaw !== 'your_bot_token_here' ? tokenRaw : '';
  const chatRaw = String(env.TELEGRAM_CHAT_ID || '').trim();
  const telegramChatId = chatRaw && chatRaw !== 'your_chat_id_here' ? chatRaw : '';

  const minDiscount = parseIntClamped(
    env.NOICE_MIN_DISCOUNT !== undefined && env.NOICE_MIN_DISCOUNT !== ''
      ? env.NOICE_MIN_DISCOUNT
      : env.MIN_DISCOUNT_PERCENT,
    70,
    1,
    99
  );

  // Stage 1 + Stage 2 defaults: hot NOICE + Top Deals + Wednesday Bazaar, staggered Fresh + Grocery.
  const enabledGroups = parseList(env.ENABLED_GROUPS, ['noice', 'topDeals', 'fresh', 'grocery', 'bazaar']);
  const groups = buildGroups(env, enabledGroups, {
    noiceMinDiscount: minDiscount,
    refreshCycle,
    weeklyResetDay
  });

  let customBrandThresholds = {};
  if (env.BRAND_MIN_DISCOUNTS) {
    try {
      customBrandThresholds = JSON.parse(env.BRAND_MIN_DISCOUNTS);
    } catch {
      console.warn('[Config] Could not parse BRAND_MIN_DISCOUNTS JSON; ignoring override.');
    }
  }

  return {
    catalog,
    collections: NOICE_COLLECTIONS,
    groups,
    enabledGroups,
    store: { sid, pid, secid },
    telegram: {
      token: telegramToken,
      chatId: telegramChatId
    },
    minDiscount,
    schedule: {
      intervalMinutes: parseIntClamped(env.INTERVAL_MINUTES, 30, 5, 1440),
      jitterMaxSeconds: parseIntClamped(env.JITTER_MAX_SECONDS, 120, 0, 600),
      activeStartHour: parseIntClamped(env.ACTIVE_START_HOUR, 9, 0, 23),
      activeEndHour: parseIntClamped(env.ACTIVE_END_HOUR, 23, 0, 23),
      refreshCycle,
      warmRefreshCycle,
      weeklyResetDay,
      maxWarmGroupsPerTick: parseIntClamped(env.MAX_WARM_GROUPS_PER_TICK, 1, 1, 10)
    },
    filters: {
      enableBrandFilters: parseBool(env.ENABLE_BRAND_FILTERS, true),
      enableStaticCooldown: parseBool(env.ENABLE_STATIC_COOLDOWN, true),
      brandThresholds: {
        ...(defaultFilters.brandThresholds || {}),
        ...customBrandThresholds
      },
      brandMaxPrices: {
        ...(defaultFilters.brandMaxPrices || {})
      }
    },
    scrape: {
      mode: scrapeMode,
      stealthEnabled: parseBool(env.STEALTH_ENABLED, true),
      maxPagesPerCollection: parseIntClamped(env.MAX_PAGES_PER_COLLECTION, 3, 1, 10),
      collectionDelayMinMs: delayMin,
      collectionDelayMaxMs: delayMax,
      blockHeavyResources: parseBool(env.BLOCK_HEAVY_RESOURCES, false),
      baseUrls: parseBaseUrls(env.SWIGGY_BASE_URLS),
      buildVersion: String(env.SWIGGY_BUILD_VERSION || '2.393.0').trim(),
      cookie: String(env.SWIGGY_COOKIE || '').trim(),
      deviceId: String(env.SWIGGY_DEVICE_ID || '').trim(),
      proxyUrl: String(env.PROXY_URL || '').trim(),
      executablePath: String(env.PUPPETEER_EXECUTABLE_PATH || '').trim(),
      profileRotateFailures: parseIntClamped(env.PROFILE_ROTATE_FAILURES, 3, 1, 20),
      requestTimeoutMs: parseIntClamped(env.REQUEST_TIMEOUT_MS, 20000, 5000, 60000)
    },
    alerts: {
      failureThreshold: parseIntClamped(env.FAILURE_ALERT_THRESHOLD, 3, 1, 50),
      failureCooldownMinutes: parseIntClamped(env.FAILURE_ALERT_COOLDOWN_MINUTES, 360, 15, 10080)
    },
    dashboard: {
      enabled: parseBool(env.DASHBOARD_ENABLED, true),
      port: parseIntClamped(env.PORT || env.DASHBOARD_PORT, 3000, 1, 65535),
      password: String(env.DASHBOARD_PASSWORD || env.ADMIN_PASSWORD || '').trim()
    },
    dataDir: path.resolve(env.DATA_DIR || path.join(__dirname, '..', 'data'))
  };
}

function validateConfig(cfg, { requireTelegram = true, requireStore = true } = {}) {
  const errors = [];
  if (requireStore && (!cfg.store.sid || cfg.store.sid === 'your_store_id_here')) {
    errors.push('SWIGGY_STORE_ID is required (find it in a Swiggy Instamart category URL).');
  }
  if (requireTelegram) {
    if (!cfg.telegram.token) {
      errors.push('TELEGRAM_BOT_TOKEN is required (create a bot via @BotFather).');
    }
    if (!cfg.telegram.chatId) {
      errors.push('TELEGRAM_CHAT_ID is required (get your chat ID via @userinfobot).');
    }
  }
  if (cfg.scrape.proxyUrl) {
    try {
      new URL(cfg.scrape.proxyUrl);
    } catch {
      errors.push('PROXY_URL must be a valid URL (e.g. http://user:pass@host:port or socks5://host:port).');
    }
  }
  const activeCount = Object.values(cfg.groups || {}).filter((g) => g.enabled).length;
  if (activeCount === 0) {
    errors.push('ENABLED_GROUPS did not match any valid group (available: noice, topDeals, fresh, grocery, bazaar, snacks, beauty, household).');
  }
  return errors;
}

module.exports = {
  NOICE_COLLECTIONS,
  loadDotEnv,
  loadConfig,
  validateConfig
};
