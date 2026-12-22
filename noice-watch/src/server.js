'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const { listAllCachedDeals, clearGroupCache } = require('./tracker');
const {
  ALLOWED_GROUPS,
  serializeConfigForUi,
  mergeConfigPatch
} = require('./runtimeConfig');

const PUBLIC_DIR = path.join(__dirname, 'public');
const STATIC_FILES = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/styles.css', { file: 'styles.css', type: 'text/css; charset=utf-8' }],
  ['/app.js', { file: 'app.js', type: 'application/javascript; charset=utf-8' }],
  ['/favicon.svg', { file: 'favicon.svg', type: 'image/svg+xml' }]
]);

const MAX_BODY_BYTES = 512 * 1024;
const SESSION_COOKIE = 'nw_session';
const SESSION_TTL_SEC = 7 * 24 * 60 * 60;

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest();
}

function timingSafeEqualStr(a, b) {
  const ha = sha256(a);
  const hb = sha256(b);
  return crypto.timingSafeEqual(ha, hb);
}

function getOrCreateSessionSecret(dataDir) {
  const filePath = path.join(dataDir, 'session-secret');
  try {
    if (fs.existsSync(filePath)) {
      const existing = fs.readFileSync(filePath, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    fs.mkdirSync(dataDir, { recursive: true });
    const secret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(filePath, secret, { encoding: 'utf8', mode: 0o600 });
    return secret;
  } catch {
    return crypto.randomBytes(32).toString('hex');
  }
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  }
  return out;
}

function signSession(secret, password) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const pwdHash = sha256(password).toString('hex').slice(0, 16);
  const payload = `${exp}.${pwdHash}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifySession(token, secret, password) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [expStr, pwdHash, sig] = parts;
  const exp = parseInt(expStr, 10);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expectedPwdHash = sha256(password).toString('hex').slice(0, 16);
  if (!timingSafeEqualStr(pwdHash, expectedPwdHash)) return false;
  const expectedSig = crypto.createHmac('sha256', secret).update(`${expStr}.${pwdHash}`).digest('hex');
  return timingSafeEqualStr(sig, expectedSig);
}

function csvCell(val) {
  let s = String(val ?? '');
  // Neutralize spreadsheet formula injection.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'self' https://*.e2b.app"
  );
}

function sendJson(res, status, data, extraHeaders = {}) {
  setSecurityHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function filterAndSortDeals(deals, searchParams) {
  const group = (searchParams.get('group') || 'all').trim();
  const status = (searchParams.get('status') || 'all').trim();
  const minDisc = parseInt(searchParams.get('minDiscount') || '0', 10) || 0;
  const q = (searchParams.get('q') || '').trim().toLowerCase();
  const sort = (searchParams.get('sort') || 'discount').trim();
  const limit = Math.min(500, Math.max(1, parseInt(searchParams.get('limit') || '100', 10) || 100));
  const offset = Math.max(0, parseInt(searchParams.get('offset') || '0', 10) || 0);

  let list = deals;
  if (group && group !== 'all') list = list.filter((d) => d.group === group);
  if (status === 'alerted') list = list.filter((d) => d.isAlerted);
  if (status === 'unalerted') list = list.filter((d) => !d.isAlerted);
  if (minDisc > 0) list = list.filter((d) => (d.discount || 0) >= minDisc);
  if (q) {
    list = list.filter((d) =>
      `${d.name || ''} ${d.brand || ''} ${d.subCategory || ''} ${d.category || ''}`
        .toLowerCase()
        .includes(q)
    );
  }

  list = [...list];
  if (sort === 'priceAsc') list.sort((a, b) => (a.price || 0) - (b.price || 0));
  else if (sort === 'priceDesc') list.sort((a, b) => (b.price || 0) - (a.price || 0));
  else if (sort === 'lastAlerted') list.sort((a, b) => (b.lastAlertedTimestamp || 0) - (a.lastAlertedTimestamp || 0));
  else if (sort === 'lastSeen') list.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  else list.sort((a, b) => (b.discount || 0) - (a.discount || 0) || (a.price || 0) - (b.price || 0));

  return {
    total: list.length,
    limit,
    offset,
    items: list.slice(offset, offset + limit),
    allFiltered: list
  };
}

function createDashboardServer(controller) {
  const secret = getOrCreateSessionSecret(controller.getConfig().dataDir);
  const sseClients = new Set();

  const unsubscribeLogs = controller.logger.subscribe((entry) => {
    const payload = `data: ${JSON.stringify(entry)}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch { sseClients.delete(res); }
    }
  });

  const keepAliveTimer = setInterval(() => {
    for (const res of sseClients) {
      try { res.write(': ping\n\n'); } catch { sseClients.delete(res); }
    }
  }, 25000);
  keepAliveTimer.unref();

  function isAuthenticated(req) {
    const password = controller.getConfig().dashboard?.password || '';
    if (!password) return true;

    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      const provided = authHeader.slice(7).trim();
      if (timingSafeEqualStr(provided, password)) return true;
    }

    const cookies = parseCookies(req.headers.cookie || '');
    return verifySession(cookies[SESSION_COOKIE], secret, password);
  }

  function isHttpsRequest(req) {
    return req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket?.encrypted);
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // Public health endpoint (minimal metadata only).
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, status: 'ok' });
    }

    // Auth status & login/logout endpoints.
    if (method === 'GET' && pathname === '/api/auth/status') {
      const authEnabled = Boolean(controller.getConfig().dashboard?.password);
      return sendJson(res, 200, { authEnabled, authenticated: isAuthenticated(req) });
    }

    if (method === 'POST' && pathname === '/api/login') {
      const password = controller.getConfig().dashboard?.password || '';
      if (!password) return sendJson(res, 200, { ok: true, authEnabled: false });
      try {
        const body = await readJsonBody(req);
        if (!timingSafeEqualStr(String(body.password || ''), password)) {
          return sendJson(res, 401, { error: 'Invalid password' });
        }
        const token = signSession(secret, password);
        const cookieFlags = [
          `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
          'HttpOnly',
          'SameSite=Lax',
          'Path=/',
          `Max-Age=${SESSION_TTL_SEC}`
        ];
        if (isHttpsRequest(req)) cookieFlags.push('Secure');
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookieFlags.join('; ') });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    if (method === 'POST' && pathname === '/api/logout') {
      return sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` }
      );
    }

    // Serve allowlisted static frontend files.
    if (method === 'GET' && STATIC_FILES.has(pathname)) {
      const meta = STATIC_FILES.get(pathname);
      const filePath = path.join(PUBLIC_DIR, meta.file);
      try {
        const content = fs.readFileSync(filePath);
        setSecurityHeaders(res);
        res.writeHead(200, {
          'Content-Type': meta.type,
          'Cache-Control': pathname === '/' || pathname === '/index.html' ? 'no-cache' : 'public, max-age=300'
        });
        return res.end(content);
      } catch {
        return sendJson(res, 404, { error: 'Asset not found' });
      }
    }

    // All remaining /api/* routes require authentication when DASHBOARD_PASSWORD is set.
    if (pathname.startsWith('/api/')) {
      if (!isAuthenticated(req)) {
        return sendJson(res, 401, { error: 'Authentication required' });
      }

      const cfg = controller.getConfig();

      if (method === 'GET' && pathname === '/api/status') {
        const { summaryByGroup } = listAllCachedDeals(cfg.dataDir, ALLOWED_GROUPS);
        const totalTracked = Object.values(summaryByGroup).reduce((s, x) => s + x.trackedCount, 0);
        const totalAlerted = Object.values(summaryByGroup).reduce((s, x) => s + x.alertedCount, 0);
        const snapshot = controller.getStatusSnapshot();
        return sendJson(res, 200, {
          ...snapshot,
          authEnabled: Boolean(cfg.dashboard?.password),
          summary: {
            totalTracked,
            totalAlerted,
            activeGroups: Object.values(cfg.groups).filter((g) => g.enabled).length,
            totalGroups: Object.keys(cfg.groups).length,
            catalogCategories: cfg.catalog.categoryCount,
            catalogTasks: cfg.catalog.totalTasks
          },
          groups: Object.values(cfg.groups).map((g) => ({
            id: g.id,
            name: g.name,
            tag: g.tag,
            tier: g.tier,
            enabled: g.enabled,
            intervalMinutes: g.intervalMinutes,
            minDiscount: g.minDiscount,
            refreshCycle: g.refreshCycle,
            onlyDayOfWeek: g.onlyDayOfWeek,
            taskCount: g.tasks.length,
            lastRunAt: snapshot.state.lastRunByGroup?.[g.id] || null,
            cache: summaryByGroup[g.id] || { trackedCount: 0, alertedCount: 0 }
          })),
          storeConfigured: Boolean(cfg.store.sid && cfg.store.sid !== 'your_store_id_here'),
          telegramConfigured: Boolean(cfg.telegram.token && cfg.telegram.chatId)
        });
      }

      if (method === 'GET' && pathname === '/api/config') {
        return sendJson(res, 200, serializeConfigForUi(cfg, controller.getOverrides()));
      }

      if (method === 'PATCH' && pathname === '/api/config') {
        try {
          const patch = await readJsonBody(req);
          const { errors, overrides } = mergeConfigPatch(controller.getOverrides(), patch);
          if (errors.length > 0) return sendJson(res, 400, { error: errors.join(' '), errors });
          const updatedCfg = controller.applyOverrides(overrides);
          console.log('[Dashboard] Runtime configuration updated and hot-reloaded.');
          return sendJson(res, 200, { ok: true, config: serializeConfigForUi(updatedCfg, overrides) });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (method === 'DELETE' && pathname === '/api/config/overrides') {
        const updatedCfg = controller.resetOverrides();
        console.log('[Dashboard] Runtime configuration reset to environment defaults.');
        return sendJson(res, 200, { ok: true, config: serializeConfigForUi(updatedCfg, {}) });
      }

      if (method === 'GET' && pathname === '/api/catalog') {
        const categories = Object.values(cfg.catalog.categories).map((c) => ({
          key: c.key,
          categoryName: c.categoryName,
          section: c.section,
          kind: c.kind,
          taxonomyType: c.taxonomyType || null,
          collectionId: c.collectionId || null,
          taskCount: c.tasks.length,
          tasks: c.tasks.map((t) => ({
            type: t.type,
            name: t.name,
            id: t.collectionId || t.filterId,
            isTopDeal: Boolean(t.isTopDeal)
          }))
        }));
        return sendJson(res, 200, {
          source: cfg.catalog.source,
          categoryCount: cfg.catalog.categoryCount,
          totalTasks: cfg.catalog.totalTasks,
          categories
        });
      }

      if (method === 'GET' && pathname === '/api/deals') {
        const { deals, summaryByGroup } = listAllCachedDeals(cfg.dataDir, ALLOWED_GROUPS);
        const filtered = filterAndSortDeals(deals, url.searchParams);
        return sendJson(res, 200, {
          total: filtered.total,
          limit: filtered.limit,
          offset: filtered.offset,
          items: filtered.items,
          summaryByGroup
        });
      }

      if (method === 'GET' && pathname === '/api/deals.csv') {
        const { deals } = listAllCachedDeals(cfg.dataDir, ALLOWED_GROUPS);
        const filtered = filterAndSortDeals(deals, url.searchParams);
        const header = ['Group', 'Category', 'SubCategory', 'Brand', 'Name', 'Pack', 'MRP', 'Price', 'Discount%', 'Savings', 'Alerted', 'LastAlerted', 'LastSeen', 'Link'];
        const rows = [header.join(',')];
        for (const d of filtered.allFiltered) {
          rows.push([
            d.group,
            d.category,
            d.subCategory,
            d.brand,
            d.name,
            d.pack,
            d.mrp,
            d.price,
            d.discount,
            d.savings,
            d.isAlerted ? 'yes' : 'no',
            d.lastAlertedTimestamp ? new Date(d.lastAlertedTimestamp).toISOString() : '',
            d.lastSeen ? new Date(d.lastSeen).toISOString() : '',
            d.itemLink || ''
          ].map(csvCell).join(','));
        }
        setSecurityHeaders(res);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="instamart-deals.csv"',
          'Cache-Control': 'no-store'
        });
        return res.end(rows.join('\n') + '\n');
      }

      if (method === 'GET' && pathname === '/api/history') {
        return sendJson(res, 200, {
          runs: controller.getHistory(),
          lastProbe: controller.getLastProbe()
        });
      }

      if (method === 'GET' && pathname === '/api/logs') {
        const entries = controller.logger.getEntries({
          level: url.searchParams.get('level') || 'all',
          search: url.searchParams.get('q') || '',
          limit: url.searchParams.get('limit') || 250
        });
        return sendJson(res, 200, { entries });
      }

      if (method === 'GET' && pathname === '/api/logs/stream') {
        setSecurityHeaders(res);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });
        res.write(': connected\n\n');
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/logs/download') {
        const logPath = controller.logger.getRawLogPath();
        const content = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
        setSecurityHeaders(res);
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Content-Disposition': 'attachment; filename="instamart-watch-logs.jsonl"',
          'Cache-Control': 'no-store'
        });
        return res.end(content);
      }

      if (method === 'POST' && pathname === '/api/logs/clear') {
        controller.logger.clear();
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'POST' && pathname === '/api/actions/run') {
        try {
          const body = await readJsonBody(req);
          const groups = Array.isArray(body.groups) && body.groups.length > 0
            ? body.groups.filter((g) => ALLOWED_GROUPS.includes(g))
            : null;
          const dryRun = Boolean(body.dryRun);
          const result = controller.triggerRun({ groups, dryRun });
          if (!result.started) {
            return sendJson(res, 409, { error: result.reason || 'A job is already running.' });
          }
          return sendJson(res, 202, { ok: true, started: true, job: result.job });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (method === 'POST' && pathname === '/api/actions/probe') {
        const result = await controller.runProbe();
        if (!result.ok && result.busy) return sendJson(res, 409, { error: result.error });
        return sendJson(res, result.ok ? 200 : 500, result);
      }

      if (method === 'POST' && pathname === '/api/actions/test-telegram') {
        const result = await controller.testTelegram();
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (method === 'POST' && pathname === '/api/actions/rotate-profile') {
        const result = controller.rotateProfile();
        return sendJson(res, result.ok ? 200 : 409, result);
      }

      if (method === 'POST' && pathname === '/api/actions/scheduler') {
        try {
          const body = await readJsonBody(req);
          const paused = Boolean(body.paused);
          const state = controller.setPaused(paused);
          return sendJson(res, 200, { ok: true, paused: state.paused });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (method === 'DELETE' && pathname.startsWith('/api/cache/')) {
        const gid = pathname.slice('/api/cache/'.length);
        if (!ALLOWED_GROUPS.includes(gid)) {
          return sendJson(res, 400, { error: `Unknown group: ${gid}` });
        }
        const ok = clearGroupCache(cfg.dataDir, gid);
        console.log(`[Dashboard] Cleared cache for group "${gid}".`);
        return sendJson(res, ok ? 200 : 500, { ok, group: gid });
      }

      return sendJson(res, 404, { error: 'API route not found' });
    }

    return sendJson(res, 404, { error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error('[Dashboard] Unhandled error:', err?.message || err);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    });
  });

  return {
    server,
    start(port) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '0.0.0.0', () => {
          server.removeListener('error', reject);
          console.log(`[Dashboard] Listening on http://0.0.0.0:${port}`);
          resolve(server.address());
        });
      });
    },
    close() {
      clearInterval(keepAliveTimer);
      unsubscribeLogs();
      for (const res of sseClients) {
        try { res.end(); } catch {}
      }
      sseClients.clear();
      return new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

module.exports = {
  createDashboardServer,
  verifySession,
  signSession,
  csvCell
};
