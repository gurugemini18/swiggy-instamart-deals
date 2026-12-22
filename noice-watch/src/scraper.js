'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getCanonicalItemKey } = require('./tracker');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randBetween = (min, max) => min + Math.floor(Math.random() * (Math.max(min, max) - min + 1));

function generateMatcher() {
  const rand5 = () => Math.floor(10000 + Math.random() * 90000).toString();
  const raw = rand5() + Date.now().toString() + rand5();
  return raw
    .split('')
    .map((d) => (parseInt(d, 10) + 7).toString(36))
    .join('');
}

function getOrCreateDeviceId(cfg) {
  if (cfg.scrape.deviceId) return cfg.scrape.deviceId;
  const filePath = path.join(cfg.dataDir, 'device-id');
  try {
    if (fs.existsSync(filePath)) {
      const existing = fs.readFileSync(filePath, 'utf8').trim();
      if (existing.length >= 16) return existing;
    }
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    const id = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
    fs.writeFileSync(filePath, id, 'utf8');
    return id;
  } catch {
    return crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
  }
}

function findBrowserExecutable(overridePath = '') {
  if (overridePath && fs.existsSync(overridePath)) return overridePath;
  const candidates = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function parsePrice(val) {
  if (val === null || val === undefined) return NaN;
  if (typeof val === 'object') {
    const units = val.units !== undefined ? Number(val.units) : NaN;
    if (!Number.isFinite(units)) return NaN;
    const nanos = val.nanos !== undefined ? Number(val.nanos) : 0;
    return units + (Number.isFinite(nanos) ? nanos / 1e9 : 0);
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : NaN;
}

function extractVariations(node, out, parentInfo = {}) {
  if (!node || typeof node !== 'object') return;

  const cardType = node['@type'] || '';
  if (
    cardType.includes('InlineBanner') ||
    cardType.includes('OOSItemCollectionCard') ||
    node.adTag === 'SPONSORED'
  ) {
    return;
  }

  if (Array.isArray(node.badges) && node.badges.some((b) => b?.type === 'BADGE_TYPE_AD')) {
    return;
  }

  const currentParent = {
    productId:
      node.productId ||
      node.product_id ||
      (node.id && /^[A-Za-z0-9_-]{6,16}$/.test(node.id) ? node.id : null) ||
      parentInfo.productId,
    parentProductId: node.parentProductId || node.parent_product_id || parentInfo.parentProductId,
    displayName: node.displayName || parentInfo.displayName
  };

  if (Array.isArray(node.variations)) {
    for (const v of node.variations) {
      if (!v || typeof v !== 'object') continue;
      if (currentParent.parentProductId && !v.parentProductId) v.parentProductId = currentParent.parentProductId;
      if (currentParent.productId && !v.productId) v.productId = currentParent.productId;
      if (currentParent.displayName && !v.parentDisplayName) v.parentDisplayName = currentParent.displayName;
      out.push(v);
    }
  } else if (node.displayName && (node.price || node.offerPrice)) {
    if (currentParent.parentProductId && !node.parentProductId) node.parentProductId = currentParent.parentProductId;
    if (currentParent.productId && !node.productId) node.productId = currentParent.productId;
    out.push(node);
  } else {
    for (const v of Object.values(node)) {
      extractVariations(v, out, currentParent);
    }
  }
}

function parseItemsFromData(data, meta = {}) {
  if (!data?.data) return [];
  const rawList = [];
  extractVariations(data.data, rawList);
  if (rawList.length === 0) return [];

  const items = [];
  const seenSkus = new Set();

  for (const v of rawList) {
    if (v.inventory?.inStock === false) continue;
    const name = typeof v.displayName === 'string' ? v.displayName.trim() : '';
    if (!name) continue;

    const rawSku = v.skuId || v.spinId;
    const skuId = rawSku || name;
    if (seenSkus.has(skuId)) continue;
    seenSkus.add(skuId);

    const mrp = parsePrice(v.price?.mrp ?? v.mrp);
    const price = parsePrice(v.price?.offerPrice ?? v.offerPrice);
    // Strict price guard: avoid false 100% OFF alerts on missing/zero/inverted prices.
    if (!Number.isFinite(mrp) || !Number.isFinite(price) || mrp <= 0 || price <= 0 || price > mrp) {
      continue;
    }

    const discount = Math.round(((mrp - price) / mrp) * 100);
    const parentProductId = v.parentProductId || null;
    const rawProductId = v.productId || v.parentProductId || null;
    const candidateId =
      rawProductId || (rawSku && /^[A-Za-z0-9_-]{6,16}$/.test(rawSku) ? rawSku : null);

    const searchLink = `https://www.swiggy.com/instamart/search?custom_back=true&query=${encodeURIComponent(name)}`;
    const itemLink = candidateId
      ? `https://www.swiggy.com/instamart/item/${candidateId}`
      : searchLink;

    items.push({
      skuId,
      productId: candidateId,
      parentProductId,
      name,
      brand: v.brandName || v.brand || 'NOICE',
      pack: v.quantityDescription || '',
      price,
      mrp,
      discount,
      category: meta.category || 'The NOICE Store',
      subCategory: meta.subCategory || v.subCategoryType || '',
      collectionId: meta.collectionId || null,
      dealType: 'noice',
      itemLink,
      searchLink
    });
  }

  return items;
}

function getNextOffset(data, currentOffset, seenOffsets) {
  const next = data?.data?.pageOffset?.nextOffset;
  if (next === null || next === undefined || next === '') return null;
  const nextStr = String(next).trim();
  if (!nextStr || seenOffsets.has(nextStr)) return null;

  const curNum = Number(currentOffset);
  const nextNum = Number(nextStr);
  if (Number.isFinite(curNum) && Number.isFinite(nextNum)) {
    return nextNum > curNum ? nextStr : null;
  }

  // Opaque string cursor support
  return nextStr !== String(currentOffset) ? nextStr : null;
}

function buildCollectionUrl(origin, collectionId, store, offset) {
  const params = new URLSearchParams({
    collectionId: String(collectionId),
    isMonetised: 'true',
    storeId: store.sid,
    primaryStoreId: store.pid || store.sid,
    secondaryStoreId: store.secid || '',
    offset: String(offset),
    serviceLine: 'INSTAMART'
  });
  return `${origin}/api/instamart/collection/items?${params.toString()}`;
}

function parseCookiesForDomains(cookieHeader) {
  if (!cookieHeader) return [];
  const pairs = String(cookieHeader)
    .split(';')
    .map((c) => c.trim())
    .filter(Boolean);

  const out = [];
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = pair.slice(0, eqIdx).trim();
    const value = pair.slice(eqIdx + 1).trim();
    if (!name || !value) continue;
    out.push({ name, value, domain: '.swiggy.com', path: '/' });
    out.push({ name, value, domain: '.instamart.in', path: '/' });
  }
  return out;
}

function parseProxyArg(proxyUrl) {
  if (!proxyUrl) return { serverArg: null, auth: null };
  const parsed = new URL(proxyUrl);
  const serverArg = `--proxy-server=${parsed.protocol}//${parsed.host}`;
  const auth = parsed.username
    ? {
        username: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password || '')
      }
    : null;
  return { serverArg, auth };
}

function cleanStaleProfileLocks(profileDir) {
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try {
      fs.rmSync(path.join(profileDir, name), { force: true });
    } catch {}
  }
}

function resetBrowserProfile(dataDir) {
  const profileDir = path.join(dataDir, 'browser-profile');
  try {
    fs.rmSync(profileDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function dedupeItems(rawPages) {
  const resultMap = new Map();
  for (const page of rawPages || []) {
    const items = parseItemsFromData(page, page._meta || {});
    for (const item of items) {
      const key = getCanonicalItemKey(item);
      const existing = resultMap.get(key);
      if (
        !existing ||
        item.discount > existing.discount ||
        (item.discount === existing.discount && item.price < existing.price)
      ) {
        resultMap.set(key, item);
      }
    }
  }
  const all = Array.from(resultMap.values());
  all.sort((a, b) => b.discount - a.discount || a.price - b.price);
  return all;
}

function detectWafFromHeaders(status, headers, hasJsonData) {
  const xCache = headers.get('x-cache') || '';
  const xRateLimit = headers.get('x-rate-limit') || '';
  const wafAction = headers.get('x-amzn-waf-action') || '';
  const contentLength = headers.get('content-length');

  const isWaf =
    Boolean(wafAction) ||
    Boolean(xRateLimit) ||
    xCache.toLowerCase().includes('error') ||
    status === 202 ||
    status === 403 ||
    status === 429 ||
    (status === 200 && contentLength === '0') ||
    (status === 200 && !hasJsonData && contentLength !== null && Number(contentLength) === 0);

  return { isWaf, wafAction, xCache, xRateLimit, contentLength };
}

function buildDirectHeaders(origin, buildVersion, deviceId, cookie) {
  const headers = {
    accept: '*/*',
    'accept-language': 'en-IN,en;q=0.9',
    'content-type': 'application/json',
    matcher: generateMatcher(),
    'x-build-version': buildVersion,
    'x-device-id': deviceId,
    origin,
    referer: origin.includes('swiggy.com') ? `${origin}/instamart` : `${origin}/`,
    'user-agent': 'Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  };
  if (cookie) headers.cookie = cookie;
  return headers;
}

let cachedPreferredOrigin = null;

function orderedOrigins(baseUrls) {
  if (!cachedPreferredOrigin || !baseUrls.includes(cachedPreferredOrigin)) return baseUrls;
  return [cachedPreferredOrigin, ...baseUrls.filter((u) => u !== cachedPreferredOrigin)];
}

async function fetchSingleDirect(origin, collId, offset, cfg, deviceId) {
  const url = buildCollectionUrl(origin, collId, cfg.store, offset);
  const headers = buildDirectHeaders(origin, cfg.scrape.buildVersion, deviceId, cfg.scrape.cookie);
  const res = await fetch(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(cfg.scrape.requestTimeoutMs)
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}

  const waf = detectWafFromHeaders(res.status, res.headers, Boolean(json?.data));
  return {
    ok: res.status === 200 && Boolean(json?.data),
    status: res.status,
    json,
    contentType: res.headers.get('content-type') || '',
    bodyLength: text.length,
    ...waf
  };
}

async function scrapeDirect(cfg, deviceId) {
  const stats = { statuses: {}, empty200: 0, wafHits: 0, failedCollections: 0, lastError: null };
  const rawPages = [];
  let activeOrigin = null;

  const origins = orderedOrigins(cfg.scrape.baseUrls);
  const firstColl = cfg.collections[0];

  // Probe the first collection across candidate origins before scanning all 16.
  for (const origin of origins) {
    try {
      const res = await fetchSingleDirect(origin, firstColl.id, 0, cfg, deviceId);
      const key = String(res.status);
      stats.statuses[key] = (stats.statuses[key] || 0) + 1;
      if (res.isWaf) stats.wafHits++;
      if (res.status === 200 && !res.json?.data) stats.empty200++;

      if (res.ok) {
        activeOrigin = origin;
        cachedPreferredOrigin = origin;
        res.json._meta = {
          category: 'The NOICE Store',
          subCategory: firstColl.name,
          collectionId: firstColl.id
        };
        rawPages.push(res.json);
        break;
      }

      if (res.wafAction) {
        stats.lastError = `WAF action "${res.wafAction}" on ${origin}`;
      }
    } catch (err) {
      stats.statuses.error = (stats.statuses.error || 0) + 1;
      stats.lastError = err.message;
    }
  }

  if (!activeOrigin) {
    return {
      items: [],
      modeUsed: 'direct',
      origin: origins[0],
      stats,
      wafBlocked: stats.wafHits > 0
    };
  }

  // Page remaining pages of the first collection, then collections 1..15.
  let consecutiveFails = 0;

  for (let i = 0; i < cfg.collections.length; i++) {
    const coll = cfg.collections[i];
    const seenOffsets = new Set();
    let offset = '0';
    let pageCount = 0;

    if (i === 0) {
      seenOffsets.add('0');
      const next = getNextOffset(rawPages[0], offset, seenOffsets);
      if (!next || cfg.scrape.maxPagesPerCollection <= 1) continue;
      offset = next;
      pageCount = 1;
    }

    while (pageCount < cfg.scrape.maxPagesPerCollection) {
      pageCount++;
      seenOffsets.add(offset);
      await sleep(randBetween(cfg.scrape.collectionDelayMinMs, cfg.scrape.collectionDelayMaxMs));

      try {
        const res = await fetchSingleDirect(activeOrigin, coll.id, offset, cfg, deviceId);
        const key = String(res.status);
        stats.statuses[key] = (stats.statuses[key] || 0) + 1;
        if (res.isWaf) stats.wafHits++;
        if (res.status === 200 && !res.json?.data) stats.empty200++;

        if (!res.ok) {
          consecutiveFails++;
          stats.failedCollections++;
          if (res.wafAction || consecutiveFails >= 3) {
            stats.lastError = res.wafAction
              ? `WAF challenge (${res.wafAction}) triggered; stopping direct scan`
              : `3 consecutive failures on direct scan; aborting`;
            return {
              items: dedupeItems(rawPages),
              modeUsed: 'direct',
              origin: activeOrigin,
              stats,
              wafBlocked: true
            };
          }
          break;
        }

        consecutiveFails = 0;
        res.json._meta = {
          category: 'The NOICE Store',
          subCategory: coll.name,
          collectionId: coll.id
        };
        rawPages.push(res.json);

        const next = getNextOffset(res.json, offset, seenOffsets);
        if (!next) break;
        offset = next;
      } catch (err) {
        consecutiveFails++;
        stats.statuses.error = (stats.statuses.error || 0) + 1;
        stats.lastError = err.message;
        if (consecutiveFails >= 3) {
          return {
            items: dedupeItems(rawPages),
            modeUsed: 'direct',
            origin: activeOrigin,
            stats,
            wafBlocked: false
          };
        }
        break;
      }
    }
  }

  return {
    items: dedupeItems(rawPages),
    modeUsed: 'direct',
    origin: activeOrigin,
    stats,
    wafBlocked: stats.wafHits > 0 && rawPages.length === 0
  };
}

async function applyStealthFingerprint(page, browser, stealthEnabled) {
  await page.setViewport({ width: 1366, height: 768, deviceScaleFactor: 1 });
  await page.emulateTimezone('Asia/Kolkata').catch(() => {});
  await page.setExtraHTTPHeaders({ 'accept-language': 'en-IN,en;q=0.9' });

  const rawUa = await browser.userAgent();
  const cleanUa = rawUa.replace(/HeadlessChrome\//g, 'Chrome/');
  const versionMatch = cleanUa.match(/Chrome\/(\d+\.\d+\.\d+\.\d+)/);
  const fullVersion = versionMatch ? versionMatch[1] : '131.0.0.0';
  const majorVersion = fullVersion.split('.')[0];
  const arch = process.arch === 'arm64' ? 'arm' : 'x86';

  await page.setUserAgent(cleanUa);

  if (!stealthEnabled) return;

  try {
    const client = await page.createCDPSession();
    await client.send('Emulation.setUserAgentOverride', {
      userAgent: cleanUa,
      acceptLanguage: 'en-IN,en;q=0.9',
      platform: 'Linux',
      userAgentMetadata: {
        brands: [
          { brand: 'Chromium', version: majorVersion },
          { brand: 'Not_A Brand', version: '24' }
        ],
        fullVersionList: [
          { brand: 'Chromium', version: fullVersion },
          { brand: 'Not_A Brand', version: '24.0.0.0' }
        ],
        fullVersion,
        platform: 'Linux',
        platformVersion: '6.1.0',
        architecture: arch,
        model: '',
        mobile: false,
        bitness: '64'
      }
    });
  } catch {
    // Non-fatal on older/alternative Chromium builds.
  }

  await page.evaluateOnNewDocument(() => {
    try {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    } catch {}
    try {
      Object.defineProperty(navigator, 'languages', { get: () => ['en-IN', 'en'] });
    } catch {}
    try {
      if (!window.chrome) {
        Object.defineProperty(window, 'chrome', { value: { runtime: {} }, configurable: true });
      }
    } catch {}
    try {
      if (navigator.permissions && navigator.permissions.query) {
        const origQuery = navigator.permissions.query.bind(navigator.permissions);
        navigator.permissions.query = (params) =>
          params && params.name === 'notifications'
            ? Promise.resolve({ state: Notification.permission })
            : origQuery(params);
      }
    } catch {}
  });
}

async function launchBrowserSession(cfg) {
  const executablePath = findBrowserExecutable(cfg.scrape.executablePath);
  if (!executablePath) {
    throw new Error('No Chromium/Chrome executable found. Set PUPPETEER_EXECUTABLE_PATH or install chromium.');
  }

  const puppeteer = require('puppeteer-core');
  const profileDir = path.join(cfg.dataDir, 'browser-profile');
  fs.mkdirSync(profileDir, { recursive: true });
  cleanStaleProfileLocks(profileDir);

  const { serverArg, auth } = parseProxyArg(cfg.scrape.proxyUrl);
  const args = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-blink-features=AutomationControlled',
    '--window-size=1366,768',
    '--lang=en-IN',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-default-apps',
    '--metrics-recording-only'
  ];
  if (serverArg) args.push(serverArg);

  const browser = await puppeteer.launch({
    executablePath,
    headless: 'new',
    userDataDir: profileDir,
    args
  });

  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(35000);
  if (auth) await page.authenticate(auth);

  await applyStealthFingerprint(page, browser, cfg.scrape.stealthEnabled);

  if (cfg.scrape.blockHeavyResources) {
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const type = req.resourceType();
      if (type === 'image' || type === 'media' || type === 'font') {
        return req.abort().catch(() => {});
      }
      return req.continue().catch(() => {});
    });
  }

  const cookies = parseCookiesForDomains(cfg.scrape.cookie);
  if (cookies.length > 0) {
    await page.setCookie(...cookies).catch(() => {});
  }

  return { browser, page };
}

async function navigateToWorkingOrigin(page, baseUrls) {
  const origins = orderedOrigins(baseUrls);
  let lastInfo = null;

  for (const origin of origins) {
    const entryUrl = origin.includes('swiggy.com') ? `${origin}/instamart` : origin;
    try {
      const res = await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
      const navStatus = res ? res.status() : null;
      await sleep(randBetween(5000, 7000));

      if (navStatus === 202 || navStatus === 403 || navStatus === 429) {
        console.warn(`[Scraper] Initial nav ${entryUrl} returned HTTP ${navStatus}; waiting for challenge settle...`);
        await sleep(randBetween(4500, 6500));
      }

      const info = await page.evaluate(() => ({
        origin: window.location.origin,
        title: document.title || '',
        buildVersion:
          window.__BUILD_VERSION__ ||
          window.__SWIGGY_GLOBAL__?.buildVersion ||
          null
      }));

      lastInfo = { ...info, navStatus };
      if (info.origin && /^https?:\/\//i.test(info.origin) && navStatus !== 403) {
        cachedPreferredOrigin = info.origin;
        return lastInfo;
      }
    } catch (err) {
      console.warn(`[Scraper] Navigation warning for ${entryUrl}:`, err.message);
      lastInfo = { origin, navStatus: 0, title: '', buildVersion: null, error: err.message };
    }
  }

  return lastInfo;
}

async function runInPageCollectionFetch(page, collections, cfg, deviceId) {
  return page.evaluate(
    async (colls, store, opt, devId) => {
      const origin =
        window.location?.origin && window.location.origin.startsWith('http')
          ? window.location.origin
          : 'https://instamart.in';

      const detectBuild = () => {
        try {
          if (window.__BUILD_VERSION__) return window.__BUILD_VERSION__;
          if (window.__SWIGGY_GLOBAL__?.buildVersion) return window.__SWIGGY_GLOBAL__.buildVersion;
          for (const e of performance.getEntries()) {
            const m = e.name.match(/build[-_]?version[=/:]([0-9.]+)/i);
            if (m) return m[1];
          }
        } catch {}
        return opt.buildVersion;
      };

      const buildVersion = detectBuild();
      const rand5 = () => Math.floor(10000 + Math.random() * 90000).toString();
      const makeMatcher = () => {
        const raw = rand5() + Date.now().toString() + rand5();
        return raw
          .split('')
          .map((d) => (parseInt(d, 10) + 7).toString(36))
          .join('');
      };
      const pSleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const jitter = (min, max) => min + Math.floor(Math.random() * (Math.max(min, max) - min + 1));

      const nextOffsetOf = (json, curOffset, seen) => {
        const next = json?.data?.pageOffset?.nextOffset;
        if (next === null || next === undefined || next === '') return null;
        const nextStr = String(next).trim();
        if (!nextStr || seen.has(nextStr)) return null;
        const curNum = Number(curOffset);
        const nextNum = Number(nextStr);
        if (Number.isFinite(curNum) && Number.isFinite(nextNum)) {
          return nextNum > curNum ? nextStr : null;
        }
        return nextStr !== String(curOffset) ? nextStr : null;
      };

      const stats = { statuses: {}, empty200: 0, wafHits: 0, failedCollections: 0, lastError: null };
      const rawPages = [];
      const failedQueue = [];

      const fetchOne = async (coll, offset) => {
        const params = new URLSearchParams({
          collectionId: String(coll.id),
          isMonetised: 'true',
          storeId: store.sid,
          primaryStoreId: store.pid || store.sid,
          secondaryStoreId: store.secid || '',
          offset: String(offset),
          serviceLine: 'INSTAMART'
        });
        const url = `${origin}/api/instamart/collection/items?${params.toString()}`;
        try {
          const res = await fetch(url, {
            method: 'GET',
            credentials: 'include',
            headers: {
              accept: '*/*',
              'content-type': 'application/json',
              matcher: makeMatcher(),
              'x-build-version': buildVersion,
              'x-device-id': devId
            }
          });
          const key = String(res.status);
          stats.statuses[key] = (stats.statuses[key] || 0) + 1;
          const wafAction = res.headers.get('x-amzn-waf-action') || '';
          const xRateLimit = res.headers.get('x-rate-limit') || '';
          const isWaf =
            Boolean(wafAction) ||
            Boolean(xRateLimit) ||
            res.status === 202 ||
            res.status === 403 ||
            res.status === 429;
          if (isWaf) stats.wafHits++;

          const json = await res.json().catch(() => null);
          if (res.status === 200 && json?.data) {
            return { ok: true, status: res.status, json, isWaf: false };
          }
          if (res.status === 200 && !json?.data) {
            stats.empty200++;
          }
          return { ok: false, status: res.status, json: null, isWaf, wafAction };
        } catch (err) {
          stats.statuses.error = (stats.statuses.error || 0) + 1;
          stats.lastError = err?.message || String(err);
          return { ok: false, status: 0, json: null, isWaf: false };
        }
      };

      // Pass 1: polite sequential scan with circuit breaker.
      let consecutiveFails = 0;
      let sawWaf = false;

      for (let i = 0; i < colls.length; i++) {
        const coll = colls[i];
        const seenOffsets = new Set();
        let offset = '0';
        let pageCount = 0;

        while (pageCount < opt.maxPagesPerCollection) {
          pageCount++;
          seenOffsets.add(offset);
          const res = await fetchOne(coll, offset);
          if (res.ok) {
            consecutiveFails = 0;
            res.json._meta = {
              category: 'The NOICE Store',
              subCategory: coll.name,
              collectionId: coll.id
            };
            rawPages.push(res.json);
            const next = nextOffsetOf(res.json, offset, seenOffsets);
            if (!next) break;
            offset = next;
          } else {
            consecutiveFails++;
            failedQueue.push({ coll, offset });
            if (res.isWaf) {
              sawWaf = true;
              await pSleep(jitter(3500, 6000));
            }
            break;
          }
          await pSleep(jitter(opt.delayMinMs, opt.delayMaxMs));
        }

        if (consecutiveFails >= 4 && i < colls.length - 1) {
          for (let j = i + 1; j < colls.length; j++) {
            failedQueue.push({ coll: colls[j], offset: '0' });
          }
          break;
        }
      }

      // Pass 2: single cooldown retry for queued failures.
      if (failedQueue.length > 0 && rawPages.length > 0) {
        await pSleep(sawWaf ? jitter(8000, 12000) : jitter(2500, 4000));
        let retryFails = 0;
        for (const entry of failedQueue) {
          const res = await fetchOne(entry.coll, entry.offset);
          if (res.ok) {
            retryFails = 0;
            res.json._meta = {
              category: 'The NOICE Store',
              subCategory: entry.coll.name,
              collectionId: entry.coll.id
            };
            rawPages.push(res.json);
          } else {
            retryFails++;
            stats.failedCollections++;
            if (retryFails >= 3) break;
          }
          await pSleep(jitter(opt.delayMinMs, opt.delayMaxMs));
        }
      } else {
        stats.failedCollections = failedQueue.length;
      }

      return {
        origin,
        buildVersion,
        rawPages,
        stats
      };
    },
    collections,
    cfg.store,
    {
      buildVersion: cfg.scrape.buildVersion,
      maxPagesPerCollection: cfg.scrape.maxPagesPerCollection,
      delayMinMs: cfg.scrape.collectionDelayMinMs,
      delayMaxMs: cfg.scrape.collectionDelayMaxMs
    },
    deviceId
  );
}

async function scrapeWithBrowser(cfg, deviceId) {
  const { browser, page } = await launchBrowserSession(cfg);
  try {
    const navInfo = await navigateToWorkingOrigin(page, cfg.scrape.baseUrls);
    console.log(
      `[Scraper] Browser ready | origin=${navInfo?.origin || 'unknown'} | navStatus=${navInfo?.navStatus ?? 'n/a'} | title="${(navInfo?.title || '').slice(0, 60)}"`
    );

    let data = await runInPageCollectionFetch(page, cfg.collections, cfg, deviceId);

    // One recovery reload if 0 pages succeeded (helps after initial WAF token settle).
    if ((data.rawPages || []).length === 0) {
      console.warn('[Scraper] 0 pages scraped in browser pass 1; refreshing session once...');
      await sleep(randBetween(4000, 6000));
      await navigateToWorkingOrigin(page, cfg.scrape.baseUrls);
      data = await runInPageCollectionFetch(page, cfg.collections, cfg, deviceId);
    }

    const items = dedupeItems(data.rawPages);
    const wafBlocked = data.stats.wafHits > 0 && (data.rawPages || []).length === 0;
    return {
      items,
      modeUsed: 'browser',
      origin: data.origin,
      buildVersion: data.buildVersion,
      stats: data.stats,
      wafBlocked
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

async function scrapeNoiceDeals(cfg) {
  const deviceId = getOrCreateDeviceId(cfg);
  const mode = cfg.scrape.mode;

  // Proxy credentials/SOCKS work natively in Chromium without extra npm deps.
  const skipDirect = mode === 'browser' || (mode === 'auto' && Boolean(cfg.scrape.proxyUrl));

  if (!skipDirect) {
    const directRes = await scrapeDirect(cfg, deviceId);
    if (directRes.items.length > 0 || mode === 'direct') {
      return directRes;
    }
    console.warn(
      `[Scraper] Direct HTTP returned 0 items (statuses=${JSON.stringify(directRes.stats.statuses)}, wafHits=${directRes.stats.wafHits}). Falling back to stealth Chromium...`
    );
  }

  return scrapeWithBrowser(cfg, deviceId);
}

async function probeConnectivity(cfg) {
  const deviceId = getOrCreateDeviceId(cfg);
  const firstColl = cfg.collections[0]; // 408822 Top Deals
  const report = {
    collection: firstColl,
    arch: process.arch,
    node: process.version,
    chromiumPath: findBrowserExecutable(cfg.scrape.executablePath),
    direct: [],
    browser: null,
    recommendation: ''
  };

  for (const origin of cfg.scrape.baseUrls) {
    try {
      const res = await fetchSingleDirect(origin, firstColl.id, 0, cfg, deviceId);
      const parsed = res.ok ? parseItemsFromData(res.json, { subCategory: firstColl.name }) : [];
      const nextOffset = res.ok ? res.json?.data?.pageOffset?.nextOffset : undefined;
      report.direct.push({
        origin,
        ok: res.ok,
        status: res.status,
        contentType: res.contentType,
        bodyLength: res.bodyLength,
        isWaf: res.isWaf,
        wafAction: res.wafAction || null,
        xCache: res.xCache || null,
        itemsParsed: parsed.length,
        nextOffsetType: typeof nextOffset,
        nextOffsetSample: nextOffset === undefined ? null : String(nextOffset).slice(0, 40)
      });
    } catch (err) {
      report.direct.push({ origin, ok: false, error: err.message });
    }
  }

  const anyDirectOk = report.direct.some((d) => d.ok);
  if ((!anyDirectOk || cfg.scrape.mode === 'browser') && report.chromiumPath) {
    const singleCfg = {
      ...cfg,
      collections: [firstColl],
      scrape: { ...cfg.scrape, maxPagesPerCollection: 1 }
    };
    try {
      const bRes = await scrapeWithBrowser(singleCfg, deviceId);
      report.browser = {
        ok: bRes.items.length > 0,
        origin: bRes.origin,
        buildVersion: bRes.buildVersion,
        itemsParsed: bRes.items.length,
        wafBlocked: bRes.wafBlocked,
        stats: bRes.stats
      };
    } catch (err) {
      report.browser = { ok: false, error: err.message };
    }
  }

  if (anyDirectOk) {
    report.recommendation = 'SCRAPE_MODE=direct (fast, lowest RAM) or auto';
  } else if (report.browser?.ok) {
    report.recommendation = 'SCRAPE_MODE=browser (direct HTTP blocked; stealth Chromium succeeded)';
  } else {
    report.recommendation = 'Blocked on both direct and Chromium. Set SWIGGY_COOKIE or an Indian residential PROXY_URL.';
  }

  return report;
}

module.exports = {
  generateMatcher,
  getOrCreateDeviceId,
  findBrowserExecutable,
  parsePrice,
  extractVariations,
  parseItemsFromData,
  getNextOffset,
  buildCollectionUrl,
  parseCookiesForDomains,
  parseProxyArg,
  resetBrowserProfile,
  dedupeItems,
  detectWafFromHeaders,
  scrapeDirect,
  scrapeWithBrowser,
  scrapeNoiceDeals,
  probeConnectivity
};
