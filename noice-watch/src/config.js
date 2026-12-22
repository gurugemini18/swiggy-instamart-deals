'use strict';

const fs = require('fs');
const path = require('path');

// Strictly the 16 collection IDs for "The NOICE Store" copied from swiggy-hunter-v4.js (lines 30-51).
const NOICE_COLLECTIONS = Object.freeze([
  { id: '408822', name: 'Top Deals' },
  { id: '377503', name: 'Dairy, Bread Eggs & More' },
  { id: '377513', name: 'Chocolates & Ice Creams' },
  { id: '377515', name: 'Munchies' },
  { id: '395522', name: 'Atta & Ghee' },
  { id: '377517', name: 'Beverages' },
  { id: '377520', name: 'Spreads & Dips' },
  { id: '377510', name: 'Cakes & Cookies' },
  { id: '377514', name: 'Indian Sweets' },
  { id: '377516', name: 'Chocolates' },
  { id: '365176', name: 'Dry Fruits' },
  { id: '377519', name: 'Veg Frozen Food' },
  { id: '285297', name: 'Non Veg Frozen Food' },
  { id: '377521', name: 'Chutneys & Pickles' },
  { id: '359943', name: 'Coffee' },
  { id: '290645', name: 'Protein Bars' }
]);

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

function parseBaseUrls(raw) {
  const defaults = ['https://instamart.in', 'https://www.swiggy.com'];
  if (!raw) return defaults;
  const urls = String(raw)
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter((u) => /^https?:\/\//i.test(u));
  return urls.length > 0 ? urls : defaults;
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

  const tokenRaw = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  const telegramToken = tokenRaw && tokenRaw !== 'your_bot_token_here' ? tokenRaw : '';
  const chatRaw = String(env.TELEGRAM_CHAT_ID || '').trim();
  const telegramChatId = chatRaw && chatRaw !== 'your_chat_id_here' ? chatRaw : '';

  return {
    collections: NOICE_COLLECTIONS,
    store: { sid, pid, secid },
    telegram: {
      token: telegramToken,
      chatId: telegramChatId
    },
    minDiscount: parseIntClamped(
      env.NOICE_MIN_DISCOUNT !== undefined && env.NOICE_MIN_DISCOUNT !== ''
        ? env.NOICE_MIN_DISCOUNT
        : env.MIN_DISCOUNT_PERCENT,
      70,
      1,
      99
    ),
    schedule: {
      intervalMinutes: parseIntClamped(env.INTERVAL_MINUTES, 30, 5, 1440),
      jitterMaxSeconds: parseIntClamped(env.JITTER_MAX_SECONDS, 120, 0, 600),
      activeStartHour: parseIntClamped(env.ACTIVE_START_HOUR, 9, 0, 23),
      activeEndHour: parseIntClamped(env.ACTIVE_END_HOUR, 23, 0, 23),
      refreshCycle,
      weeklyResetDay: parseIntClamped(env.WEEKLY_RESET_DAY, 1, 0, 6)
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
    dataDir: path.resolve(env.DATA_DIR || path.join(__dirname, '..', 'data'))
  };
}

function validateConfig(cfg, { requireTelegram = true } = {}) {
  const errors = [];
  if (!cfg.store.sid || cfg.store.sid === 'your_store_id_here') {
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
  return errors;
}

module.exports = {
  NOICE_COLLECTIONS,
  loadDotEnv,
  loadConfig,
  validateConfig
};
