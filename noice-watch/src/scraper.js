'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getCanonicalItemKey } = require('./tracker');

const ITEMS_PER_FILTER_PAGE = 26;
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

    const subLabel = meta.category && meta.category !== 'The NOICE Store' && meta.subCategory
      ? `${meta.category} › ${meta.subCategory}`
      : meta.subCategory || v.subCategoryType || '';

    items.push({
      skuId,
      productId: candidateId,
      parentProductId,
      name,
      brand: v.brandName || v.brand || (meta.group === 'noice' ? 'NOICE' : 'Instamart'),
      pack: v.quantityDescription || '',
      price,
      mrp,
      discount,
      category: meta.category || 'The NOICE Store',
      subCategory: subLabel,
      collectionId: meta.collectionId || null,
      filterId: meta.filterId || null,
      group: meta.group || 'noice',
      dealType: meta.group || 'noice',
      minDiscount: Number.isFinite(meta.minDiscount) ? meta.minDiscount : null,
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

  return nextStr !== String(currentOffset) ? nextStr : null;
}

function shouldFetchFilterPage2(parsedItems, minDiscount = 60) {
  if (!Array.isArray(parsedItems) || parsedItems.length < 15) return false;
  // Filter-v2 sorts discountPercentHighToLow; check last 2 items to tolerate 1 stray promoted item.
  const tail = parsedItems.slice(-2);
  return tail.some((it) => it && Number.isFinite(it.discount) && it.discount >= minDiscount);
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

function buildFilterRequestUrl(origin, store, pageNo = 0) {
  const params = new URLSearchParams({
    storeId: store.sid,
    primaryStoreId: store.pid || store.sid,
    secondaryStoreId: store.secid || '',
    pageNo: String(pageNo),
    offset: String(pageNo),
    page_name: 'category_listing_filter'
  });
  return `${origin}/api/instamart/category-listing/filter/v2?${params.toString()}`;
}

function buildFilterRequestBody(task, pageNo = 0) {
  return {
    categoryName: task.categoryName || task.category,
    filterName: task.filterName || task.name,
    filterId: String(task.filterId),
    taxonomyType: task.taxonomyType || 'taxonomy 5',
    items_offset: String(pageNo * ITEMS_PER_FILTER_PAGE),
    facets: [],
    sortAttribute: 'discountPercentHighToLow'
  };
}

function dedupeTasksForRun(tasks) {
  const byKey = new Map();
  for (const t of tasks || []) {
    const key = t.type === 'filter' ? `filter:${t.filterId}` : `collection:${t.collectionId}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        ...t,
        taskKey: key,
        groups: [t.group || 'noice'],
        groupThresholds: { [t.group || 'noice']: t.minDiscount }
      });
    } else {
      const grp = t.group || 'noice';
      if (!existing.groups.includes(grp)) existing.groups.push(grp);
      existing.groupThresholds[grp] = t.minDiscount;
      if (Number.isFinite(t.minDiscount) && (!Number.isFinite(existing.minDiscount) || t.minDiscount < existing.minDiscount)) {
        existing.minDiscount = t.minDiscount;
      }
      if ((t.maxPages || 0) > (existing.maxPages || 0)) existing.maxPages = t.maxPages;
    }
  }
  return Array.from(byKey.values());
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

function groupRawPages(rawPages, tasks) {
  const pagesByGroup = {};
  const statsByGroup = {};
  const taskGroups = new Set();

  for (const t of tasks) {
    for (const grp of t.groups || [t.group || 'noice']) {
      taskGroups.add(grp);
      pagesByGroup[grp] = pagesByGroup[grp] || [];
      statsByGroup[grp] = statsByGroup[grp] || { totalTasks: 0, okTasks: 0, failedTasks: 0, emptyTasks: 0, itemsCount: 0 };
      statsByGroup[grp].totalTasks++;
    }
  }

  const seenOkTaskByGroup = new Set();
  const nonEmptyTaskByGroup = new Set();

  for (const page of rawPages || []) {
    const meta = page._meta || {};
    const targets = Array.isArray(meta.groups) && meta.groups.length > 0 ? meta.groups : [meta.group || 'noice'];
    const parsedCheck = parseItemsFromData(page, meta);
    for (const grp of targets) {
      if (!pagesByGroup[grp]) pagesByGroup[grp] = [];
      if (!statsByGroup[grp]) statsByGroup[grp] = { totalTasks: 0, okTasks: 0, failedTasks: 0, emptyTasks: 0, itemsCount: 0 };
      const groupMin = meta.groupThresholds?.[grp] ?? meta.minDiscount;
      pagesByGroup[grp].push({
        ...page,
        _meta: { ...meta, group: grp, minDiscount: groupMin }
      });
      const tk = `${grp}::${meta.taskKey || meta.collectionId || meta.filterId}`;
      seenOkTaskByGroup.add(tk);
      if (parsedCheck.length > 0) nonEmptyTaskByGroup.add(tk);
    }
  }

  const itemsByGroup = {};
  for (const grp of taskGroups) {
    itemsByGroup[grp] = dedupeItems(pagesByGroup[grp]);
    let okCount = 0;
    let emptyCount = 0;
    for (const t of tasks) {
      if (!(t.groups || [t.group || 'noice']).includes(grp)) continue;
      const tk = `${grp}::${t.taskKey}`;
      if (seenOkTaskByGroup.has(tk)) {
        okCount++;
        if (!nonEmptyTaskByGroup.has(tk)) emptyCount++;
      }
    }
    statsByGroup[grp].okTasks = okCount;
    statsByGroup[grp].emptyTasks = emptyCount;
    statsByGroup[grp].failedTasks = Math.max(0, statsByGroup[grp].totalTasks - okCount);
    statsByGroup[grp].itemsCount = itemsByGroup[grp].length;
  }

  return { itemsByGroup, statsByGroup };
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

async function fetchTaskPageDirect(origin, task, pageOrOffset, cfg, deviceId) {
  const isFilter = task.type === 'filter';
  const url = isFilter
    ? buildFilterRequestUrl(origin, cfg.store, Number(pageOrOffset))
    : buildCollectionUrl(origin, task.collectionId, cfg.store, pageOrOffset);
  const headers = buildDirectHeaders(origin, cfg.scrape.buildVersion, deviceId, cfg.scrape.cookie);
  const opts = {
    method: isFilter ? 'POST' : 'GET',
    headers,
    signal: AbortSignal.timeout(cfg.scrape.requestTimeoutMs)
  };
  if (isFilter) opts.body = JSON.stringify(buildFilterRequestBody(task, Number(pageOrOffset)));

  const res = await fetch(url, opts);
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

function makeTaskMeta(task) {
  return {
    taskKey: task.taskKey,
    group: task.group || 'noice',
    groups: task.groups || [task.group || 'noice'],
    groupThresholds: task.groupThresholds || {},
    category: task.category || 'The NOICE Store',
    subCategory: task.name,
    collectionId: task.collectionId || null,
    filterId: task.filterId || null,
    minDiscount: task.minDiscount
  };
}

async function scrapeTasksDirect(cfg, rawTasks, deviceId) {
  const tasks = dedupeTasksForRun(rawTasks);
  const stats = { statuses: {}, empty200: 0, wafHits: 0, failedTasks: 0, lastError: null };
  const rawPages = [];
  if (tasks.length === 0) {
    return { itemsByGroup: {}, statsByGroup: {}, modeUsed: 'direct', origin: cfg.scrape.baseUrls[0], stats, wafBlocked: false };
  }

  let activeOrigin = null;
  const origins = orderedOrigins(cfg.scrape.baseUrls);
  const firstTask = tasks[0];

  for (const origin of origins) {
    try {
      const res = await fetchTaskPageDirect(origin, firstTask, 0, cfg, deviceId);
      const key = String(res.status);
      stats.statuses[key] = (stats.statuses[key] || 0) + 1;
      if (res.isWaf) stats.wafHits++;
      if (res.status === 200 && !res.json?.data) stats.empty200++;

      if (res.ok) {
        activeOrigin = origin;
        cachedPreferredOrigin = origin;
        res.json._meta = makeTaskMeta(firstTask);
        rawPages.push(res.json);
        break;
      }
      if (res.wafAction) stats.lastError = `WAF action "${res.wafAction}" on ${origin}`;
    } catch (err) {
      stats.statuses.error = (stats.statuses.error || 0) + 1;
      stats.lastError = err.message;
    }
  }

  if (!activeOrigin) {
    return {
      ...groupRawPages([], tasks),
      modeUsed: 'direct',
      origin: origins[0],
      stats,
      wafBlocked: stats.wafHits > 0
    };
  }

  let consecutiveFails = 0;

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const maxPages = task.maxPages || (task.type === 'filter' ? 2 : cfg.scrape.maxPagesPerCollection);

    if (task.type === 'filter') {
      let page1Json = i === 0 ? rawPages[0] : null;
      if (!page1Json) {
        await sleep(randBetween(cfg.scrape.collectionDelayMinMs, cfg.scrape.collectionDelayMaxMs));
        try {
          const res = await fetchTaskPageDirect(activeOrigin, task, 0, cfg, deviceId);
          const key = String(res.status);
          stats.statuses[key] = (stats.statuses[key] || 0) + 1;
          if (res.isWaf) stats.wafHits++;
          if (res.status === 200 && !res.json?.data) stats.empty200++;
          if (!res.ok) {
            consecutiveFails++;
            stats.failedTasks++;
            if (res.wafAction || consecutiveFails >= 3) {
              stats.lastError = res.wafAction
                ? `WAF challenge (${res.wafAction}) triggered; stopping direct scan`
                : '3 consecutive failures on direct scan; aborting';
              return { ...groupRawPages(rawPages, tasks), modeUsed: 'direct', origin: activeOrigin, stats, wafBlocked: true };
            }
            continue;
          }
          consecutiveFails = 0;
          page1Json = res.json;
          page1Json._meta = makeTaskMeta(task);
          rawPages.push(page1Json);
        } catch (err) {
          consecutiveFails++;
          stats.failedTasks++;
          stats.statuses.error = (stats.statuses.error || 0) + 1;
          stats.lastError = err.message;
          if (consecutiveFails >= 3) break;
          continue;
        }
      }

      if (maxPages >= 2) {
        const parsed1 = parseItemsFromData(page1Json, makeTaskMeta(task));
        const threshold = Number.isFinite(task.minDiscount) ? task.minDiscount : cfg.minDiscount;
        if (shouldFetchFilterPage2(parsed1, threshold)) {
          await sleep(randBetween(cfg.scrape.collectionDelayMinMs, cfg.scrape.collectionDelayMaxMs));
          try {
            const res2 = await fetchTaskPageDirect(activeOrigin, task, 1, cfg, deviceId);
            const key = String(res2.status);
            stats.statuses[key] = (stats.statuses[key] || 0) + 1;
            if (res2.ok) {
              res2.json._meta = makeTaskMeta(task);
              rawPages.push(res2.json);
            }
          } catch {}
        }
      }
      continue;
    }

    // Collection task pagination
    const seenOffsets = new Set();
    let offset = '0';
    let pageCount = 0;

    if (i === 0) {
      seenOffsets.add('0');
      const next = getNextOffset(rawPages[0], offset, seenOffsets);
      if (!next || maxPages <= 1) continue;
      offset = next;
      pageCount = 1;
    }

    while (pageCount < maxPages) {
      pageCount++;
      seenOffsets.add(offset);
      await sleep(randBetween(cfg.scrape.collectionDelayMinMs, cfg.scrape.collectionDelayMaxMs));
      try {
        const res = await fetchTaskPageDirect(activeOrigin, task, offset, cfg, deviceId);
        const key = String(res.status);
        stats.statuses[key] = (stats.statuses[key] || 0) + 1;
        if (res.isWaf) stats.wafHits++;
        if (res.status === 200 && !res.json?.data) stats.empty200++;
        if (!res.ok) {
          consecutiveFails++;
          stats.failedTasks++;
          if (res.wafAction || consecutiveFails >= 3) {
            stats.lastError = res.wafAction
              ? `WAF challenge (${res.wafAction}) triggered; stopping direct scan`
              : '3 consecutive failures on direct scan; aborting';
            return { ...groupRawPages(rawPages, tasks), modeUsed: 'direct', origin: activeOrigin, stats, wafBlocked: true };
          }
          break;
        }
        consecutiveFails = 0;
        res.json._meta = makeTaskMeta(task);
        rawPages.push(res.json);
        const next = getNextOffset(res.json, offset, seenOffsets);
        if (!next) break;
        offset = next;
      } catch (err) {
        consecutiveFails++;
        stats.failedTasks++;
        stats.statuses.error = (stats.statuses.error || 0) + 1;
        stats.lastError = err.message;
        if (consecutiveFails >= 3) {
          return { ...groupRawPages(rawPages, tasks), modeUsed: 'direct', origin: activeOrigin, stats, wafBlocked: false };
        }
        break;
      }
    }
  }

  return {
    ...groupRawPages(rawPages, tasks),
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
  } catch {}

  await page.evaluateOnNewDocument(() => {
    try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); } catch {}
    try { Object.defineProperty(navigator, 'languages', { get: () => ['en-IN', 'en'] }); } catch {}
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
            ? Promise.resolve({ state: typeof Notification !== 'undefined' ? Notification.permission : 'default' })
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
        buildVersion: window.__BUILD_VERSION__ || window.__SWIGGY_GLOBAL__?.buildVersion || null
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

async function runInPageTasksFetch(page, tasks, cfg, deviceId) {
  return page.evaluate(
    async (taskList, store, opt, devId) => {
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
        return raw.split('').map((d) => (parseInt(d, 10) + 7).toString(36)).join('');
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

      const extractDiscountsInPage = (data) => {
        const discounts = [];
        const walk = (node) => {
          if (!node || typeof node !== 'object') return;
          const cardType = node['@type'] || '';
          if (cardType.includes('InlineBanner') || cardType.includes('OOSItemCollectionCard') || node.adTag === 'SPONSORED') return;
          if (Array.isArray(node.badges) && node.badges.some((b) => b?.type === 'BADGE_TYPE_AD')) return;
          if (Array.isArray(node.variations)) {
            for (const v of node.variations) {
              if (!v || v.inventory?.inStock === false) continue;
              const mrp = parseFloat(v.price?.mrp?.units ?? v.price?.mrp ?? 0);
              const price = parseFloat(v.price?.offerPrice?.units ?? v.price?.offerPrice ?? 0);
              if (mrp > 0 && price > 0 && price <= mrp) discounts.push(Math.round(((mrp - price) / mrp) * 100));
            }
          } else {
            for (const val of Object.values(node)) walk(val);
          }
        };
        walk(data?.data);
        return discounts;
      };

      const shouldGrabFilterPage2 = (json, threshold) => {
        const discs = extractDiscountsInPage(json);
        if (discs.length < 15) return false;
        return discs.slice(-2).some((d) => d >= threshold);
      };

      const makeMeta = (task) => ({
        taskKey: task.taskKey,
        group: task.group || 'noice',
        groups: task.groups || [task.group || 'noice'],
        groupThresholds: task.groupThresholds || {},
        category: task.category || 'The NOICE Store',
        subCategory: task.name,
        collectionId: task.collectionId || null,
        filterId: task.filterId || null,
        minDiscount: task.minDiscount
      });

      const stats = { statuses: {}, empty200: 0, wafHits: 0, failedTasks: 0, lastError: null };
      const rawPages = [];
      const failedQueue = [];

      const fetchTaskPage = async (task, pageOrOffset) => {
        const isFilter = task.type === 'filter';
        const headers = {
          accept: '*/*',
          'content-type': 'application/json',
          matcher: makeMatcher(),
          'x-build-version': buildVersion,
          'x-device-id': devId
        };

        let url;
        let opts;
        if (isFilter) {
          const p = new URLSearchParams({
            storeId: store.sid,
            primaryStoreId: store.pid || store.sid,
            secondaryStoreId: store.secid || '',
            pageNo: String(pageOrOffset),
            offset: String(pageOrOffset),
            page_name: 'category_listing_filter'
          });
          url = `${origin}/api/instamart/category-listing/filter/v2?${p.toString()}`;
          opts = {
            method: 'POST',
            credentials: 'include',
            headers,
            body: JSON.stringify({
              categoryName: task.categoryName || task.category,
              filterName: task.filterName || task.name,
              filterId: String(task.filterId),
              taxonomyType: task.taxonomyType || 'taxonomy 5',
              items_offset: String(Number(pageOrOffset) * 26),
              facets: [],
              sortAttribute: 'discountPercentHighToLow'
            })
          };
        } else {
          const p = new URLSearchParams({
            collectionId: String(task.collectionId),
            isMonetised: 'true',
            storeId: store.sid,
            primaryStoreId: store.pid || store.sid,
            secondaryStoreId: store.secid || '',
            offset: String(pageOrOffset),
            serviceLine: 'INSTAMART'
          });
          url = `${origin}/api/instamart/collection/items?${p.toString()}`;
          opts = { method: 'GET', credentials: 'include', headers };
        }

        try {
          const res = await fetch(url, opts);
          const key = String(res.status);
          stats.statuses[key] = (stats.statuses[key] || 0) + 1;
          const wafAction = res.headers.get('x-amzn-waf-action') || '';
          const xRateLimit = res.headers.get('x-rate-limit') || '';
          const isWaf = Boolean(wafAction) || Boolean(xRateLimit) || res.status === 202 || res.status === 403 || res.status === 429;
          if (isWaf) stats.wafHits++;

          const json = await res.json().catch(() => null);
          if (res.status === 200 && json?.data) {
            return { ok: true, status: res.status, json, isWaf: false };
          }
          if (res.status === 200 && !json?.data) stats.empty200++;
          return { ok: false, status: res.status, json: null, isWaf, wafAction };
        } catch (err) {
          stats.statuses.error = (stats.statuses.error || 0) + 1;
          stats.lastError = err?.message || String(err);
          return { ok: false, status: 0, json: null, isWaf: false };
        }
      };

      let consecutiveFails = 0;
      let sawWaf = false;

      for (let i = 0; i < taskList.length; i++) {
        const task = taskList[i];
        const maxPages = task.maxPages || (task.type === 'filter' ? 2 : opt.maxPagesPerCollection);

        if (task.type === 'filter') {
          const res = await fetchTaskPage(task, 0);
          if (res.ok) {
            consecutiveFails = 0;
            res.json._meta = makeMeta(task);
            rawPages.push(res.json);
            const thr = Number.isFinite(task.minDiscount) ? task.minDiscount : opt.defaultMinDiscount;
            if (maxPages >= 2 && shouldGrabFilterPage2(res.json, thr)) {
              await pSleep(jitter(opt.delayMinMs, opt.delayMaxMs));
              const res2 = await fetchTaskPage(task, 1);
              if (res2.ok) {
                res2.json._meta = makeMeta(task);
                rawPages.push(res2.json);
              }
            }
          } else {
            consecutiveFails++;
            failedQueue.push({ task, pageOrOffset: 0 });
            if (res.isWaf) {
              sawWaf = true;
              await pSleep(jitter(3500, 6000));
            }
          }
        } else {
          const seenOffsets = new Set();
          let offset = '0';
          let pageCount = 0;
          while (pageCount < maxPages) {
            pageCount++;
            seenOffsets.add(offset);
            const res = await fetchTaskPage(task, offset);
            if (res.ok) {
              consecutiveFails = 0;
              res.json._meta = makeMeta(task);
              rawPages.push(res.json);
              const next = nextOffsetOf(res.json, offset, seenOffsets);
              if (!next) break;
              offset = next;
            } else {
              consecutiveFails++;
              failedQueue.push({ task, pageOrOffset: offset });
              if (res.isWaf) {
                sawWaf = true;
                await pSleep(jitter(3500, 6000));
              }
              break;
            }
            if (pageCount < maxPages) await pSleep(jitter(opt.delayMinMs, opt.delayMaxMs));
          }
        }

        if (consecutiveFails >= 4 && i < taskList.length - 1) {
          for (let j = i + 1; j < taskList.length; j++) {
            failedQueue.push({ task: taskList[j], pageOrOffset: 0 });
          }
          break;
        }
        await pSleep(jitter(opt.delayMinMs, opt.delayMaxMs));
      }

      if (failedQueue.length > 0 && rawPages.length > 0) {
        await pSleep(sawWaf ? jitter(8000, 12000) : jitter(2500, 4000));
        let retryFails = 0;
        for (const entry of failedQueue) {
          const res = await fetchTaskPage(entry.task, entry.pageOrOffset);
          if (res.ok) {
            retryFails = 0;
            res.json._meta = makeMeta(entry.task);
            rawPages.push(res.json);
          } else {
            retryFails++;
            stats.failedTasks++;
            if (retryFails >= 3) break;
          }
          await pSleep(jitter(opt.delayMinMs, opt.delayMaxMs));
        }
      } else {
        stats.failedTasks = failedQueue.length;
      }

      return { origin, buildVersion, rawPages, stats };
    },
    tasks,
    cfg.store,
    {
      buildVersion: cfg.scrape.buildVersion,
      maxPagesPerCollection: cfg.scrape.maxPagesPerCollection,
      delayMinMs: cfg.scrape.collectionDelayMinMs,
      delayMaxMs: cfg.scrape.collectionDelayMaxMs,
      defaultMinDiscount: cfg.minDiscount
    },
    deviceId
  );
}

async function scrapeTasksWithBrowser(cfg, rawTasks, deviceId) {
  const tasks = dedupeTasksForRun(rawTasks);
  const { browser, page } = await launchBrowserSession(cfg);
  try {
    const navInfo = await navigateToWorkingOrigin(page, cfg.scrape.baseUrls);
    console.log(
      `[Scraper] Browser ready | origin=${navInfo?.origin || 'unknown'} | navStatus=${navInfo?.navStatus ?? 'n/a'} | tasks=${tasks.length} | title="${(navInfo?.title || '').slice(0, 60)}"`
    );

    let data = await runInPageTasksFetch(page, tasks, cfg, deviceId);

    if ((data.rawPages || []).length === 0) {
      console.warn('[Scraper] 0 pages scraped in browser pass 1; refreshing session once...');
      await sleep(randBetween(4000, 6000));
      await navigateToWorkingOrigin(page, cfg.scrape.baseUrls);
      data = await runInPageTasksFetch(page, tasks, cfg, deviceId);
    }

    const wafBlocked = data.stats.wafHits > 0 && (data.rawPages || []).length === 0;
    return {
      ...groupRawPages(data.rawPages, tasks),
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

async function scrapeTasks(cfg, tasks) {
  const deviceId = getOrCreateDeviceId(cfg);
  const mode = cfg.scrape.mode;
  const skipDirect = mode === 'browser' || (mode === 'auto' && Boolean(cfg.scrape.proxyUrl));

  if (!skipDirect) {
    const directRes = await scrapeTasksDirect(cfg, tasks, deviceId);
    const totalItems = Object.values(directRes.itemsByGroup || {}).reduce((acc, arr) => acc + arr.length, 0);
    if (totalItems > 0 || mode === 'direct') {
      return directRes;
    }
    console.warn(
      `[Scraper] Direct HTTP returned 0 items (statuses=${JSON.stringify(directRes.stats.statuses)}, wafHits=${directRes.stats.wafHits}). Falling back to stealth Chromium...`
    );
  }

  return scrapeTasksWithBrowser(cfg, tasks, deviceId);
}

async function scrapeNoiceDeals(cfg) {
  const tasks = (cfg.groups?.noice?.tasks || cfg.collections.map((c) => ({
    type: 'collection',
    collectionId: c.id,
    category: 'The NOICE Store',
    name: c.name,
    group: 'noice',
    minDiscount: cfg.minDiscount,
    maxPages: cfg.scrape.maxPagesPerCollection
  })));
  const res = await scrapeTasks(cfg, tasks);
  return {
    items: res.itemsByGroup?.noice || [],
    modeUsed: res.modeUsed,
    origin: res.origin,
    buildVersion: res.buildVersion,
    stats: res.stats,
    wafBlocked: res.wafBlocked
  };
}

async function probeConnectivity(cfg) {
  const deviceId = getOrCreateDeviceId(cfg);
  const collTask = {
    type: 'collection',
    collectionId: cfg.collections[0].id,
    category: 'The NOICE Store',
    name: cfg.collections[0].name,
    group: 'noice',
    maxPages: 1,
    minDiscount: cfg.minDiscount
  };
  const filterTask = cfg.groups?.topDeals?.tasks?.[0] || null;
  const probeTasks = filterTask ? [collTask, { ...filterTask, maxPages: 1 }] : [collTask];

  const report = {
    tasks: probeTasks.map((t) => ({ type: t.type, category: t.category, name: t.name, id: t.collectionId || t.filterId })),
    arch: process.arch,
    node: process.version,
    chromiumPath: findBrowserExecutable(cfg.scrape.executablePath),
    direct: [],
    browser: null,
    recommendation: ''
  };

  for (const origin of cfg.scrape.baseUrls) {
    for (const task of probeTasks) {
      try {
        const res = await fetchTaskPageDirect(origin, task, 0, cfg, deviceId);
        const parsed = res.ok ? parseItemsFromData(res.json, makeTaskMeta({ ...task, taskKey: task.collectionId || task.filterId })) : [];
        const nextOffset = res.ok ? res.json?.data?.pageOffset?.nextOffset : undefined;
        report.direct.push({
          origin,
          taskType: task.type,
          name: `${task.category} › ${task.name}`,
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
        report.direct.push({ origin, taskType: task.type, name: task.name, ok: false, error: err.message });
      }
    }
  }

  const anyDirectOk = report.direct.some((d) => d.ok);
  if ((!anyDirectOk || cfg.scrape.mode === 'browser') && report.chromiumPath) {
    try {
      const bRes = await scrapeTasksWithBrowser(
        { ...cfg, scrape: { ...cfg.scrape, maxPagesPerCollection: 1 } },
        probeTasks,
        deviceId
      );
      report.browser = {
        ok: Object.values(bRes.itemsByGroup || {}).some((a) => a.length > 0),
        origin: bRes.origin,
        buildVersion: bRes.buildVersion,
        statsByGroup: bRes.statsByGroup,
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
  ITEMS_PER_FILTER_PAGE,
  generateMatcher,
  getOrCreateDeviceId,
  findBrowserExecutable,
  parsePrice,
  extractVariations,
  parseItemsFromData,
  getNextOffset,
  shouldFetchFilterPage2,
  buildCollectionUrl,
  buildFilterRequestUrl,
  buildFilterRequestBody,
  dedupeTasksForRun,
  groupRawPages,
  parseCookiesForDomains,
  parseProxyArg,
  resetBrowserProfile,
  dedupeItems,
  detectWafFromHeaders,
  scrapeTasksDirect,
  scrapeTasksWithBrowser,
  scrapeTasks,
  scrapeNoiceDeals,
  probeConnectivity
};
