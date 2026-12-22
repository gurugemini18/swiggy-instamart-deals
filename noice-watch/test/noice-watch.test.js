'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { NOICE_COLLECTIONS, loadConfig, validateConfig } = require('../src/config');
const {
  getBrandThresholdMatch,
  getBrandMaxPriceMatch,
  isStaticCooldownCandidate
} = require('../src/filters');
const {
  emptyCache,
  getIstContext,
  isWithinActiveWindow,
  getCanonicalItemKey,
  evaluateDeals,
  commitDeliveryResults,
  saveCacheAtomic,
  loadCache
} = require('../src/tracker');
const {
  generateMatcher,
  parsePrice,
  parseItemsFromData,
  getNextOffset,
  shouldFetchFilterPage2,
  buildFilterRequestUrl,
  buildFilterRequestBody,
  dedupeTasksForRun,
  groupRawPages,
  parseCookiesForDomains,
  parseProxyArg,
  detectWafFromHeaders
} = require('../src/scraper');
const { selectDueGroups } = require('../src/index');
const {
  escapeHtml,
  redactToken,
  formatCompactItem,
  buildAlertBatches,
  sendMessageWithRetry,
  sendBatchAlerts
} = require('../src/telegram');

test('catalog sync keeps strictly 16 NOICE IDs (no 428607) and configures Stage 1+2 groups', () => {
  const expected = [
    '408822', '377503', '377513', '377515',
    '395522', '377517', '377520', '377510',
    '377514', '377516', '365176', '377519',
    '285297', '377521', '359943', '290645'
  ];
  assert.equal(NOICE_COLLECTIONS.length, 16);
  assert.deepEqual(NOICE_COLLECTIONS.map((c) => c.id), expected);
  assert.ok(!NOICE_COLLECTIONS.some((c) => c.id === '428607'));

  const cfg = loadConfig({ SWIGGY_STORE_ID: '1400216' });
  assert.equal(cfg.catalog.categoryCount, 36);
  assert.equal(cfg.catalog.totalTasks, 474);
  assert.equal(cfg.groups.noice.enabled, true);
  assert.equal(cfg.groups.topDeals.enabled, true);
  assert.equal(cfg.groups.topDeals.tasks.length, 13);
  assert.equal(cfg.groups.fresh.enabled, true);
  assert.equal(cfg.groups.grocery.enabled, true);
  assert.equal(cfg.groups.bazaar.enabled, true);
  assert.equal(cfg.groups.bazaar.onlyDayOfWeek, 3);
  assert.equal(cfg.groups.snacks.enabled, false);
  // Fresh & Grocery exclude Top Deals when topDeals is enabled (no duplicate scans).
  assert.ok(cfg.groups.fresh.tasks.every((t) => !t.isTopDeal));
  assert.ok(cfg.groups.grocery.tasks.every((t) => !t.isTopDeal));
  // Preserves exact Swiggy API cName ("and", not "&").
  const dairyTask = cfg.groups.fresh.tasks.find((t) => t.category === 'Dairy, Bread & Eggs');
  assert.equal(dairyTask.categoryName, 'Dairy, Bread and Eggs');
  assert.equal(validateConfig(cfg, { requireTelegram: false }).length, 0);
});

test('filter-v2 request builders, smart page 2, task dedupe, and groupRawPages work cleanly', () => {
  const url = buildFilterRequestUrl('https://instamart.in', { sid: '123', pid: '123', secid: '456' }, 1);
  assert.match(url, /\/api\/instamart\/category-listing\/filter\/v2\?/);
  assert.match(url, /pageNo=1/);
  const body = buildFilterRequestBody(
    { category: 'Dairy, Bread & Eggs', categoryName: 'Dairy, Bread and Eggs', name: 'Milk', filterId: 'abc', taxonomyType: 'Speciality taxonomy 1' },
    1
  );
  assert.equal(body.categoryName, 'Dairy, Bread and Eggs');
  assert.equal(body.items_offset, '26');
  assert.equal(body.sortAttribute, 'discountPercentHighToLow');

  const high15 = Array.from({ length: 15 }, (_, i) => ({ discount: 80 - i }));
  assert.equal(shouldFetchFilterPage2(high15, 60), true); // tail 66 >= 60
  const low15 = Array.from({ length: 15 }, (_, i) => ({ discount: 55 - i }));
  assert.equal(shouldFetchFilterPage2(low15, 60), false);
  assert.equal(shouldFetchFilterPage2(high15.slice(0, 10), 60), false);

  const deduped = dedupeTasksForRun([
    { type: 'filter', filterId: 'F1', name: 'Top Deals', group: 'topDeals', minDiscount: 60 },
    { type: 'filter', filterId: 'F1', name: 'Top Deals', group: 'fresh', minDiscount: 65 }
  ]);
  assert.equal(deduped.length, 1);
  assert.deepEqual(deduped[0].groups, ['topDeals', 'fresh']);
  assert.equal(deduped[0].minDiscount, 60);

  // Page 1 has items, Page 2 is empty -> task must NOT be counted as empty.
  const page1 = {
    _meta: { taskKey: 'filter:F1', groups: ['topDeals'], group: 'topDeals', filterId: 'F1', category: 'Fresh', subCategory: 'Top Deals' },
    data: { variations: [{ skuId: 'S1', displayName: 'Milk', inventory: { inStock: true }, price: { mrp: 100, offerPrice: 30 } }] }
  };
  const page2Empty = {
    _meta: { taskKey: 'filter:F1', groups: ['topDeals'], group: 'topDeals', filterId: 'F1', category: 'Fresh', subCategory: 'Top Deals' },
    data: { variations: [] }
  };
  const grouped = groupRawPages([page1, page2Empty], [{ taskKey: 'filter:F1', groups: ['topDeals'] }]);
  assert.equal(grouped.statsByGroup.topDeals.okTasks, 1);
  assert.equal(grouped.statsByGroup.topDeals.emptyTasks, 0);
  assert.equal(grouped.itemsByGroup.topDeals.length, 1);
});

test('selectDueGroups staggers warm groups and gates Wednesday Bazaar to Wednesdays IST', () => {
  const cfg = loadConfig({ SWIGGY_STORE_ID: '1400216' });
  const mondayCtx = getIstContext({ nowMs: Date.parse('2026-12-21T05:00:00Z') }); // Mon
  const wedCtx = getIstContext({ nowMs: Date.parse('2026-12-23T05:00:00Z') }); // Wed

  // First tick on Monday: noice + topDeals (hot) + 1 warm (fresh or grocery), NO bazaar.
  const tick1 = selectDueGroups(cfg.groups, { lastRunByGroup: {} }, mondayCtx, { maxWarmGroupsPerTick: 1 });
  const ids1 = tick1.map((g) => g.id);
  assert.ok(ids1.includes('noice'));
  assert.ok(ids1.includes('topDeals'));
  assert.ok(!ids1.includes('bazaar'));
  assert.equal(ids1.filter((id) => id === 'fresh' || id === 'grocery').length, 1);

  // Next tick 30 min later: picks the OTHER warm group automatically.
  const state2 = {
    lastRunByGroup: {
      noice: mondayCtx.nowMs,
      topDeals: mondayCtx.nowMs,
      fresh: mondayCtx.nowMs
    }
  };
  const tick2 = selectDueGroups(cfg.groups, state2, { ...mondayCtx, nowMs: mondayCtx.nowMs + 30 * 60 * 1000 }, { maxWarmGroupsPerTick: 1 });
  assert.deepEqual(tick2.map((g) => g.id).sort(), ['grocery', 'noice', 'topDeals']);

  // Wednesday: bazaar becomes due alongside hot groups.
  const wedTick = selectDueGroups(cfg.groups, { lastRunByGroup: {} }, wedCtx, { maxWarmGroupsPerTick: 1 });
  assert.ok(wedTick.some((g) => g.id === 'bazaar'));
});

test('brand filters, word-boundary safety, lighting guard, and 30-day static cooldown work', () => {
  assert.equal(getBrandThresholdMatch({ name: 'Fresh Green Capsicum', brand: 'Instamart', category: 'Fresh Vegetables' }), null);
  assert.equal(getBrandThresholdMatch({ name: 'Cultured Desi Ghee', brand: 'NOICE', category: 'The NOICE Store' }), null);
  assert.equal(getBrandThresholdMatch({ name: 'Philips 9W LED Bulb', brand: 'Philips' })?.threshold, 80);
  assert.equal(getBrandThresholdMatch({ name: 'Philips Mixer Grinder', brand: 'Philips' }), null);
  assert.equal(getBrandThresholdMatch({ name: 'HIT Ant Killer Chalk', brand: 'HIT', category: 'Cleaners' }), null);
  assert.equal(getBrandThresholdMatch({ name: 'boAt Airdopes 141', brand: 'boAt' })?.threshold, 90);
  assert.equal(getBrandMaxPriceMatch({ name: 'NVR Gold Earrings', brand: 'NVR' })?.maxPrice, 10);
  assert.equal(isStaticCooldownCandidate({ name: 'boAt Cable', brand: 'boAt' }), true);
  assert.equal(isStaticCooldownCandidate({ name: 'NOICE Dark Chocolate', brand: 'NOICE' }), false);

  const mondayMs = Date.parse('2026-12-21T04:30:00Z');
  const ctx = getIstContext({ nowMs: mondayMs, refreshCycle: 'daily' });
  const ev = evaluateDeals(
    [
      { name: 'boAt Earbuds', brand: 'boAt', mrp: 2000, price: 300, discount: 85, category: 'Electronics' }, // blocked (<90%)
      { name: 'NVR Studs', brand: 'NVR', mrp: 1000, price: 20, discount: 98, category: 'Fashion' }, // blocked (>₹10)
      { name: 'Desi Ghee', brand: 'Local', mrp: 1000, price: 350, discount: 65, category: 'Oils & Ghee', minDiscount: 60 } // passes
    ],
    emptyCache(),
    { minDiscount: 70, refreshCycle: 'daily', context: ctx }
  );
  assert.equal(ev.stats.discardedByBrandThreshold, 1);
  assert.equal(ev.stats.discardedByBrandPriceCap, 1);
  assert.equal(ev.alerts.length, 1);
  assert.equal(ev.alerts[0].name, 'Desi Ghee');

  // 30-day static cooldown blocks same-price re-alert even on a new daily cycle.
  const decor = { name: 'Fairy String Light', brand: 'Local', mrp: 1000, price: 100, discount: 90, subCategory: 'Home decor' };
  const evD1 = evaluateDeals([decor], emptyCache(), { minDiscount: 70, refreshCycle: 'daily', context: ctx });
  assert.equal(evD1.alerts.length, 1);
  const c1 = commitDeliveryResults(emptyCache(), evD1, { committedKeys: [evD1.alerts[0].canonicalKey], failedKeys: [] });

  const nextDayCtx = getIstContext({ nowMs: mondayMs + 24 * 60 * 60 * 1000, refreshCycle: 'daily' });
  const evD2 = evaluateDeals([decor], c1, { minDiscount: 70, refreshCycle: 'daily', context: nextDayCtx });
  assert.equal(evD2.alerts.length, 0);
  assert.equal(evD2.stats.cooldownSuppressed, 1);
});

test('generateMatcher, parsePrice, parseItemsFromData, getNextOffset, cookies, proxy, WAF', () => {
  assert.match(generateMatcher(), /^[7-9a-g]{23}$/);
  assert.equal(parsePrice({ units: '120', nanos: 500000000 }), 120.5);
  assert.equal(parsePrice('99'), 99);
  assert.ok(Number.isNaN(parsePrice(null)));

  const payload = {
    data: {
      cards: [
        { '@type': 'type.googleapis.com/InlineBannerCard', variations: [{ skuId: 'AD1', displayName: 'Banner', price: { mrp: { units: '100' }, offerPrice: { units: '10' } } }] },
        {
          productId: 'PROD12345',
          variations: [
            { skuId: 'OK1', displayName: 'Valid Deal', quantityDescription: '200 g', inventory: { inStock: true }, price: { mrp: { units: '200' }, offerPrice: { units: '50' } } },
            { skuId: 'ZERO1', displayName: 'Zero Price', inventory: { inStock: true }, price: { mrp: { units: '200' }, offerPrice: { units: '0' } } },
            { skuId: 'INV1', displayName: 'Inverted', inventory: { inStock: true }, price: { mrp: { units: '100' }, offerPrice: { units: '150' } } },
            { skuId: 'OOS1', displayName: 'Sold Out', inventory: { inStock: false }, price: { mrp: { units: '200' }, offerPrice: { units: '20' } } }
          ]
        }
      ]
    }
  };
  const items = parseItemsFromData(payload, { category: 'The NOICE Store', subCategory: 'Top Deals', collectionId: '408822', group: 'noice' });
  assert.equal(items.length, 1);
  assert.equal(items[0].discount, 75);
  assert.equal(items[0].itemLink, 'https://www.swiggy.com/instamart/item/PROD12345');

  const seen = new Set(['0']);
  assert.equal(getNextOffset({ data: { pageOffset: { nextOffset: 1 } } }, '0', seen), '1');
  assert.equal(getNextOffset({ data: { pageOffset: { nextOffset: 'cursor_abc' } } }, '0', seen), 'cursor_abc');
  seen.add('cursor_abc');
  assert.equal(getNextOffset({ data: { pageOffset: { nextOffset: 'cursor_abc' } } }, '0', seen), null);

  assert.equal(parseCookiesForDomains('_session=abc=123; sid=xyz')[0].value, 'abc=123');
  const proxy = parseProxyArg('http://alice:p%40ss@1.2.3.4:8080');
  assert.equal(proxy.serverArg, '--proxy-server=http://1.2.3.4:8080');
  assert.deepEqual(proxy.auth, { username: 'alice', password: 'p@ss' });
  assert.equal(detectWafFromHeaders(202, new Headers({ 'x-amzn-waf-action': 'challenge', 'content-length': '0' }), false).isWaf, true);
});

test('tracker commits only delivered items and migrates legacy noice cache seamlessly', () => {
  const mondayMs = Date.parse('2026-12-21T04:30:00Z');
  const laterMs = Date.parse('2026-12-21T05:30:00Z');
  const nextMondayMs = Date.parse('2026-12-28T04:30:00Z');

  const itemA = { name: 'Noice Dark Chocolate', pack: '100 g', parentProductId: 'P100', mrp: 200, price: 50, discount: 75 };
  const itemB = { name: 'Noice Roasted Almonds', pack: '200 g', parentProductId: 'P200', mrp: 400, price: 100, discount: 75 };

  const ctx1 = getIstContext({ nowMs: mondayMs, refreshCycle: 'weekly', resetDay: 1 });
  const ev1 = evaluateDeals([itemA, itemB], emptyCache(), { minDiscount: 70, refreshCycle: 'weekly', context: ctx1 });
  const keyA = getCanonicalItemKey(itemA);
  const keyB = getCanonicalItemKey(itemB);
  const c1 = commitDeliveryResults(emptyCache(), ev1, { committedKeys: [keyA], failedKeys: [keyB] });
  assert.equal(c1.lastWeeklyCycleId, ctx1.weeklyCycleId);
  assert.equal(c1.items[keyB].lastAlertedDiscount, null);

  const ctx2 = getIstContext({ nowMs: laterMs, refreshCycle: 'weekly', resetDay: 1 });
  const ev2 = evaluateDeals([itemA, itemB], c1, { minDiscount: 70, refreshCycle: 'weekly', context: ctx2 });
  assert.equal(ev2.alerts.length, 1);
  assert.equal(ev2.alerts[0].canonicalKey, keyB);
  const c2 = commitDeliveryResults(c1, ev2, { committedKeys: [keyB], failedKeys: [] });

  const itemADrop = { ...itemA, price: 30, discount: 85 };
  const ev3 = evaluateDeals([itemADrop, itemB], c2, { minDiscount: 70, refreshCycle: 'weekly', context: ctx2 });
  assert.equal(ev3.alerts.length, 1);
  assert.equal(ev3.alerts[0].alertType, 'PRICE_DROP');
  const c3 = commitDeliveryResults(c2, ev3, { committedKeys: [keyA], failedKeys: [] });

  const ctx4 = getIstContext({ nowMs: nextMondayMs, refreshCycle: 'weekly', resetDay: 1 });
  const ev4 = evaluateDeals([itemADrop, itemB], c3, { minDiscount: 70, refreshCycle: 'weekly', context: ctx4 });
  assert.equal(ev4.alerts.length, 2);
  assert.ok(ev4.alerts.every((a) => a.alertType === 'WEEKLY_REFRESH'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noice-mig-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'deals_cache_noice.json'), JSON.stringify(c3), 'utf8');
    const migrated = loadCache(tmpDir, 'noice');
    assert.equal(migrated.items[keyA].lastAlertedDiscount, 85);
    saveCacheAtomic(tmpDir, c3, 'fresh');
    assert.equal(loadCache(tmpDir, 'fresh').items[keyA].lastAlertedDiscount, 85);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isWithinActiveWindow and telegram formatting/retry/partial delivery work', async () => {
  assert.equal(isWithinActiveWindow(9, 9, 23), true);
  assert.equal(isWithinActiveWindow(8, 9, 23), false);
  assert.equal(isWithinActiveWindow(1, 22, 6), true);

  assert.equal(escapeHtml('<a & "b">'), '&lt;a &amp; &quot;b&quot;&gt;');
  assert.equal(redactToken('err botSECRET123/send', 'SECRET123'), 'err bot[REDACTED]/send');

  const deals = Array.from({ length: 40 }, (_, i) => ({
    canonicalKey: `k${i}`,
    name: `Snack <Pack> #${i} `.repeat(4),
    pack: '250 g',
    mrp: 300,
    price: 75,
    discount: 75,
    subCategory: 'Fresh › Top Deals',
    alertType: i === 0 ? 'PRICE_DROP' : 'NEW_DEAL',
    prevPrice: 90,
    prevDiscount: 70
  }));

  const batches = buildAlertBatches(deals, { headerTitle: '🥦 Fresh', timeString: '10:00 AM IST', minDiscount: 60 });
  assert.ok(batches.length > 1);
  assert.match(batches[0].text, /🥦 Fresh/);
  for (const b of batches) assert.ok(b.text.length <= 4096);
  assert.match(formatCompactItem(deals[0], 1), /was ₹90 \/ 70% OFF/);

  let calls = 0;
  const res = await sendMessageWithRetry(
    {
      token: 'TOK',
      chatId: '123',
      sleepImpl: async () => {},
      fetchImpl: async () => {
        calls++;
        if (calls === 1) return new Response(JSON.stringify({ ok: false, parameters: { retry_after: 1 } }), { status: 429 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
    },
    'hello'
  );
  assert.equal(res.ok, true);
  assert.equal(calls, 2);

  let batchCall = 0;
  const delivery = await sendBatchAlerts(
    { token: 'TOK', chatId: '123' },
    deals,
    {
      sleepImpl: async () => {},
      fetchImpl: async () => {
        batchCall++;
        return batchCall === 1
          ? new Response(JSON.stringify({ ok: true }), { status: 200 })
          : new Response(JSON.stringify({ ok: false, description: 'bad' }), { status: 400 });
      }
    }
  );
  assert.equal(delivery.messagesSent, 1);
  assert.equal(delivery.messagesFailed, batches.length - 1);
});
