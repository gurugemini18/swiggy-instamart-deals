'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { NOICE_COLLECTIONS, loadConfig, validateConfig } = require('../src/config');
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
  parseCookiesForDomains,
  parseProxyArg,
  detectWafFromHeaders
} = require('../src/scraper');
const {
  escapeHtml,
  redactToken,
  formatCompactItem,
  buildAlertBatches,
  sendMessageWithRetry,
  sendBatchAlerts
} = require('../src/telegram');

test('NOICE_COLLECTIONS matches strictly the 16 IDs from swiggy-hunter-v4.js (no 428607)', () => {
  const expected = [
    '408822', '377503', '377513', '377515',
    '395522', '377517', '377520', '377510',
    '377514', '377516', '365176', '377519',
    '285297', '377521', '359943', '290645'
  ];
  assert.equal(NOICE_COLLECTIONS.length, 16);
  assert.deepEqual(NOICE_COLLECTIONS.map((c) => c.id), expected);
  assert.ok(!NOICE_COLLECTIONS.some((c) => c.id === '428607'));
});

test('config defaults use MIN_DISCOUNT=70 and INTERVAL_MINUTES=30', () => {
  const cfg = loadConfig({ SWIGGY_STORE_ID: '1400216' });
  assert.equal(cfg.minDiscount, 70);
  assert.equal(cfg.schedule.intervalMinutes, 30);
  assert.equal(cfg.schedule.refreshCycle, 'weekly');
  assert.equal(cfg.store.pid, '1400216');
  assert.equal(cfg.store.secid, '');
  assert.equal(validateConfig(cfg, { requireTelegram: false }).length, 0);
  assert.equal(validateConfig(cfg, { requireTelegram: true }).length, 2);
});

test('generateMatcher emits base36 digits shifted by +7 and matches length', () => {
  const m = generateMatcher();
  assert.equal(m.length, 23); // 5 + 13 (epoch ms) + 5
  assert.match(m, /^[7-9a-g]+$/);
});

test('parsePrice and parseItemsFromData enforce strict price bounds and skip ads/OOS', () => {
  assert.equal(parsePrice({ units: '120', nanos: 500000000 }), 120.5);
  assert.equal(parsePrice('99'), 99);
  assert.ok(Number.isNaN(parsePrice(null)));

  const payload = {
    data: {
      cards: [
        {
          '@type': 'type.googleapis.com/InlineBannerCard',
          variations: [{ skuId: 'AD1', displayName: 'Banner Item', price: { mrp: { units: '100' }, offerPrice: { units: '10' } } }]
        },
        {
          productId: 'PROD12345',
          variations: [
            { skuId: 'OK1', displayName: 'Valid Deal', quantityDescription: '200 g', inventory: { inStock: true }, price: { mrp: { units: '200' }, offerPrice: { units: '50' } } },
            { skuId: 'ZERO1', displayName: 'Zero Offer Price', inventory: { inStock: true }, price: { mrp: { units: '200' }, offerPrice: { units: '0' } } },
            { skuId: 'INV1', displayName: 'Inverted Price', inventory: { inStock: true }, price: { mrp: { units: '100' }, offerPrice: { units: '150' } } },
            { skuId: 'OOS1', displayName: 'Sold Out', inventory: { inStock: false }, price: { mrp: { units: '200' }, offerPrice: { units: '20' } } }
          ]
        }
      ]
    }
  };

  const items = parseItemsFromData(payload, { subCategory: 'Top Deals', collectionId: '408822' });
  assert.equal(items.length, 1);
  assert.equal(items[0].name, 'Valid Deal');
  assert.equal(items[0].discount, 75);
  assert.equal(items[0].itemLink, 'https://www.swiggy.com/instamart/item/PROD12345');
  assert.equal(items[0].subCategory, 'Top Deals');
});

test('getNextOffset supports numeric offsets and opaque string cursors without loops', () => {
  const seen = new Set(['0']);
  assert.equal(getNextOffset({ data: { pageOffset: { nextOffset: 1 } } }, '0', seen), '1');
  assert.equal(getNextOffset({ data: { pageOffset: { nextOffset: 0 } } }, '0', seen), null);
  assert.equal(getNextOffset({ data: { pageOffset: { nextOffset: 'cursor_abc' } } }, '0', seen), 'cursor_abc');
  seen.add('cursor_abc');
  assert.equal(getNextOffset({ data: { pageOffset: { nextOffset: 'cursor_abc' } } }, '0', seen), null);
});

test('parseCookiesForDomains, parseProxyArg, and detectWafFromHeaders handle edge cases', () => {
  const cookies = parseCookiesForDomains('_session=abc=123; sid=xyz');
  assert.equal(cookies.length, 4);
  assert.equal(cookies[0].value, 'abc=123');

  const proxy = parseProxyArg('http://alice:p%40ss@1.2.3.4:8080');
  assert.equal(proxy.serverArg, '--proxy-server=http://1.2.3.4:8080');
  assert.deepEqual(proxy.auth, { username: 'alice', password: 'p@ss' });

  const hdrs = new Headers({ 'x-amzn-waf-action': 'challenge', 'content-length': '0' });
  assert.equal(detectWafFromHeaders(202, hdrs, false).isWaf, true);
  assert.equal(detectWafFromHeaders(200, new Headers({ 'content-type': 'application/json' }), true).isWaf, false);
});

test('tracker suppresses duplicates, fires PRICE_DROP, and only commits delivered deals', () => {
  const mondayMs = Date.parse('2026-12-21T04:30:00Z'); // 10:00 IST Monday
  const mondayLaterMs = Date.parse('2026-12-21T05:30:00Z'); // 11:00 IST Monday
  const nextMondayMs = Date.parse('2026-12-28T04:30:00Z'); // 10:00 IST next Monday

  const itemA = {
    name: 'Noice Dark Chocolate',
    pack: '100 g',
    parentProductId: 'P100',
    mrp: 200,
    price: 50,
    discount: 75,
    subCategory: 'Chocolates'
  };
  const itemB = {
    name: 'Noice Roasted Almonds',
    pack: '200 g',
    parentProductId: 'P200',
    mrp: 400,
    price: 100,
    discount: 75,
    subCategory: 'Dry Fruits'
  };

  // Run 1: A succeeds, B fails delivery -> only A is marked alerted.
  const ctx1 = getIstContext({ nowMs: mondayMs, refreshCycle: 'weekly', resetDay: 1 });
  const ev1 = evaluateDeals([itemA, itemB], emptyCache(), { minDiscount: 70, refreshCycle: 'weekly', context: ctx1 });
  assert.equal(ev1.alerts.length, 2);

  const keyA = getCanonicalItemKey(itemA);
  const keyB = getCanonicalItemKey(itemB);
  const cacheAfter1 = commitDeliveryResults(emptyCache(), ev1, { committedKeys: [keyA], failedKeys: [keyB] });
  assert.equal(cacheAfter1.items[keyA].lastAlertedDiscount, 75);
  assert.equal(cacheAfter1.items[keyB].lastAlertedDiscount, null);
  assert.equal(cacheAfter1.lastWeeklyCycleId, ctx1.weeklyCycleId);

  // Run 2 (same cycle, A unchanged, B still un-alerted): A suppressed, B retried.
  const ctx2 = getIstContext({ nowMs: mondayLaterMs, refreshCycle: 'weekly', resetDay: 1 });
  const ev2 = evaluateDeals([itemA, itemB], cacheAfter1, { minDiscount: 70, refreshCycle: 'weekly', context: ctx2 });
  assert.equal(ev2.alerts.length, 1);
  assert.equal(ev2.alerts[0].canonicalKey, keyB);

  const cacheAfter2 = commitDeliveryResults(cacheAfter1, ev2, { committedKeys: [keyB], failedKeys: [] });
  assert.equal(cacheAfter2.lastWeeklyCycleId, ctx2.weeklyCycleId);

  // Run 3 (price drop on A): alerts PRICE_DROP.
  const itemADrop = { ...itemA, price: 30, discount: 85 };
  const ev3 = evaluateDeals([itemADrop, itemB], cacheAfter2, { minDiscount: 70, refreshCycle: 'weekly', context: ctx2 });
  assert.equal(ev3.alerts.length, 1);
  assert.equal(ev3.alerts[0].alertType, 'PRICE_DROP');
  assert.equal(ev3.alerts[0].prevDiscount, 75);

  const cacheAfter3 = commitDeliveryResults(cacheAfter2, ev3, { committedKeys: [keyA], failedKeys: [] });

  // Run 4 (next Monday rollover): refreshes both deals.
  const ctx4 = getIstContext({ nowMs: nextMondayMs, refreshCycle: 'weekly', resetDay: 1 });
  const ev4 = evaluateDeals([itemADrop, itemB], cacheAfter3, { minDiscount: 70, refreshCycle: 'weekly', context: ctx4 });
  assert.equal(ev4.alerts.length, 2);
  assert.ok(ev4.alerts.every((a) => a.alertType === 'WEEKLY_REFRESH'));

  // Atomic save/load roundtrip.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noice-test-'));
  try {
    saveCacheAtomic(tmpDir, cacheAfter3);
    const loaded = loadCache(tmpDir);
    assert.equal(loaded.items[keyA].lastAlertedDiscount, 85);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isWithinActiveWindow handles standard and wrap-around ranges', () => {
  assert.equal(isWithinActiveWindow(9, 9, 23), true);
  assert.equal(isWithinActiveWindow(8, 9, 23), false);
  assert.equal(isWithinActiveWindow(23, 9, 23), true);
  assert.equal(isWithinActiveWindow(1, 22, 6), true);
  assert.equal(isWithinActiveWindow(12, 22, 6), false);
});

test('telegram formatting escapes HTML, chunks under limit, redacts token, and retries 429', async () => {
  assert.equal(escapeHtml('<a & "b">'), '&lt;a &amp; &quot;b&quot;&gt;');
  assert.equal(redactToken('err botSECRET123/send', 'SECRET123'), 'err bot[REDACTED]/send');

  const deals = Array.from({ length: 40 }, (_, i) => ({
    canonicalKey: `k${i}`,
    name: `NOICE Snack <Pack> #${i} `.repeat(4),
    pack: '250 g',
    mrp: 300,
    price: 75,
    discount: 75,
    subCategory: 'Munchies',
    alertType: i === 0 ? 'PRICE_DROP' : 'NEW_DEAL',
    prevPrice: 90,
    prevDiscount: 70
  }));

  const batches = buildAlertBatches(deals, { timeString: '10:00 AM IST', minDiscount: 70 });
  assert.ok(batches.length > 1);
  for (const b of batches) {
    assert.ok(b.text.length <= 4096);
  }
  assert.match(formatCompactItem(deals[0], 1), /was ₹90 \/ 70% OFF/);

  let calls = 0;
  const mockFetch = async () => {
    calls++;
    if (calls === 1) {
      return new Response(JSON.stringify({ ok: false, parameters: { retry_after: 1 } }), { status: 429 });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
  };

  const res = await sendMessageWithRetry(
    { token: 'TOK', chatId: '123', fetchImpl: mockFetch, sleepImpl: async () => {} },
    'hello'
  );
  assert.equal(res.ok, true);
  assert.equal(calls, 2);

  // Batch partial failure keeps committedKeys vs failedKeys distinct.
  let batchCall = 0;
  const partialFetch = async () => {
    batchCall++;
    if (batchCall === 1) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    return new Response(JSON.stringify({ ok: false, description: 'bad request' }), { status: 400 });
  };
  const delivery = await sendBatchAlerts(
    { token: 'TOK', chatId: '123' },
    deals,
    { fetchImpl: partialFetch, sleepImpl: async () => {} }
  );
  assert.equal(delivery.messagesSent, 1);
  assert.equal(delivery.messagesFailed, batches.length - 1);
  assert.equal(delivery.committedKeys.length, batches[0].keys.length);
  assert.equal(delivery.failedKeys.length, deals.length - batches[0].keys.length);
});
