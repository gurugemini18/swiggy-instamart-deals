'use strict';

(() => {
  const PAGE_META = {
    overview: { title: 'Overview', sub: 'Live scraper status, deal alerts & schedule health' },
    deals: { title: 'Deals Browser', sub: 'Explore tracked & alerted items across all group caches' },
    groups: { title: 'Groups & Catalog', sub: 'Tiered schedule groups and synced 36-category catalog' },
    history: { title: 'History & Probe', sub: 'Run telemetry, coverage breakdowns & connectivity probe' },
    logs: { title: 'Live Logs', sub: 'Real-time redacted console output via Server-Sent Events' },
    config: { title: 'Configuration', sub: 'Hot-reloaded runtime overrides persisted in /app/data/runtime-config.json' }
  };

  const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  const state = {
    view: 'overview',
    authEnabled: false,
    authenticated: false,
    status: null,
    deals: { total: 0, items: [], limit: 50, offset: 0, group: 'all', status: 'all', minDiscount: 0, q: '', sort: 'discount' },
    catalog: null,
    catalogFilter: { q: '', kind: 'all' },
    history: { runs: [], lastProbe: null },
    expandedRunId: null,
    logs: { entries: [], level: 'all', q: '', autoScroll: true, paused: false, sseStatus: 'disconnected' },
    config: null,
    draft: null,
    dirty: false,
    secretInputs: { token: '', clearToken: false, cookie: '', clearCookie: false, proxyUrl: '', clearProxy: false },
    showBuiltInBrands: false,
    pollTimer: null,
    sse: null,
    sseRetryTimer: null
  };

  const $ = (id) => document.getElementById(id);

  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeUrl(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      const u = new URL(url);
      if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
    } catch {}
    return '';
  }

  function fmtTime(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('en-IN', { hour12: true, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function fmtClock(ts) {
    if (!ts) return '--:--:--';
    const d = new Date(ts);
    return d.toLocaleTimeString('en-GB', { hour12: false });
  }

  function fmtRel(ts) {
    if (!ts) return 'Never';
    const diff = Date.now() - ts;
    const abs = Math.abs(diff);
    const future = diff < 0;
    const min = Math.floor(abs / 60000);
    const hr = Math.floor(min / 60);
    const day = Math.floor(hr / 24);
    let txt;
    if (abs < 60000) txt = `${Math.max(1, Math.floor(abs / 1000))}s`;
    else if (min < 60) txt = `${min}m`;
    else if (hr < 24) txt = `${hr}h ${min % 60}m`;
    else txt = `${day}d ${hr % 24}h`;
    return future ? `in ${txt}` : `${txt} ago`;
  }

  function fmtUptime(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  function fmtMs(ms) {
    if (!ms) return '—';
    if (ms < 1000) return `${ms}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
  }

  function toast(msg, kind = 'info') {
    const root = $('toast-root');
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  async function api(url, opts = {}) {
    const init = {
      credentials: 'same-origin',
      headers: { Accept: 'application/json', ...(opts.headers || {}) },
      ...opts
    };
    if (init.body && typeof init.body === 'object') {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(init.body);
    }
    const res = await fetch(url, init);
    if (res.status === 401 && !url.includes('/api/login')) {
      state.authenticated = false;
      showLogin();
      throw new Error('Authentication required');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('nw_theme', theme);
  }

  function showLogin() {
    closeSse();
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    $('app-shell').classList.add('hidden');
    $('save-bar').classList.add('hidden');
    $('login-screen').classList.remove('hidden');
    $('login-password').focus();
  }

  function showApp() {
    $('login-screen').classList.add('hidden');
    $('app-shell').classList.remove('hidden');
    $('logout-btn').classList.toggle('hidden', !state.authEnabled);
    $('auth-warning').classList.toggle('hidden', state.authEnabled);
  }

  function setDirty(flag) {
    state.dirty = flag;
    $('save-bar').classList.toggle('hidden', !(flag && state.view === 'config'));
  }

  function updateHeaderFromStatus() {
    const s = state.status;
    if (!s) return;

    const pill = $('live-pill');
    const pillText = $('live-pill-text');
    pill.className = 'status-pill';
    if (s.activeJob) {
      pill.classList.add('running');
      pillText.textContent = `Running: ${s.activeJob.kind}`;
    } else if (s.state?.paused) {
      pill.classList.add('warn');
      pillText.textContent = 'Scheduler paused';
    } else if (s.heartbeat?.status === 'error' || (s.state?.consecutiveFailures || 0) > 0) {
      pill.classList.add('err');
      pillText.textContent = `Errors (${s.state.consecutiveFailures})`;
    } else if (!s.storeConfigured) {
      pill.classList.add('warn');
      pillText.textContent = 'Needs setup';
    } else {
      pill.classList.add('ok');
      pillText.textContent = 'Healthy · Idle';
    }

    $('setup-warning').classList.toggle('hidden', Boolean(s.storeConfigured && s.telegramConfigured));

    const pauseBtn = $('btn-pause');
    pauseBtn.textContent = s.state?.paused ? 'Resume' : 'Pause';
    const busy = Boolean(s.activeJob);
    $('btn-run-now').disabled = busy;
    $('btn-dry-run').disabled = busy;
  }

  // ---------- Data Loaders ----------
  async function loadStatus() {
    try {
      state.status = await api('/api/status');
      updateHeaderFromStatus();
    } catch {}
  }

  async function loadDeals() {
    const d = state.deals;
    const params = new URLSearchParams({
      group: d.group,
      status: d.status,
      minDiscount: String(d.minDiscount || 0),
      q: d.q,
      sort: d.sort,
      limit: String(d.limit),
      offset: String(d.offset)
    });
    const res = await api(`/api/deals?${params.toString()}`);
    state.deals.total = res.total;
    state.deals.items = res.items;
  }

  async function loadCatalog() {
    state.catalog = await api('/api/catalog');
  }

  async function loadHistory() {
    state.history = await api('/api/history');
  }

  async function loadLogs() {
    const res = await api('/api/logs?limit=250');
    state.logs.entries = res.entries || [];
  }

  async function loadConfig() {
    const res = await api('/api/config');
    state.config = res;
    state.draft = structuredClone(res);
    state.secretInputs = { token: '', clearToken: false, cookie: '', clearCookie: false, proxyUrl: '', clearProxy: false };
    setDirty(false);
  }

  // ---------- SSE Logs ----------
  function closeSse() {
    if (state.sseRetryTimer) { clearTimeout(state.sseRetryTimer); state.sseRetryTimer = null; }
    if (state.sse) { state.sse.close(); state.sse = null; }
    state.logs.sseStatus = 'disconnected';
  }

  function connectSse() {
    if (state.sse || !state.authenticated) return;
    state.logs.sseStatus = 'connecting';
    const es = new EventSource('/api/logs/stream');
    state.sse = es;

    es.onopen = () => {
      state.logs.sseStatus = 'live';
      const el = $('sse-badge');
      if (el) { el.className = 'badge badge-ok'; el.textContent = 'LIVE'; }
    };

    es.onmessage = (ev) => {
      if (state.logs.paused) return;
      try {
        const entry = JSON.parse(ev.data);
        state.logs.entries.push(entry);
        if (state.logs.entries.length > 500) state.logs.entries.shift();
        if (state.view === 'logs') appendLogLineIfVisible(entry);
      } catch {}
    };

    es.onerror = () => {
      es.close();
      state.sse = null;
      state.logs.sseStatus = 'reconnecting';
      const el = $('sse-badge');
      if (el) { el.className = 'badge badge-warn'; el.textContent = 'RECONNECTING'; }
      if (state.authenticated && !state.sseRetryTimer) {
        state.sseRetryTimer = setTimeout(() => {
          state.sseRetryTimer = null;
          connectSse();
        }, 3000);
      }
    };
  }

  function logMatches(entry) {
    if (state.logs.level !== 'all' && entry.level !== state.logs.level) return false;
    const q = state.logs.q.trim().toLowerCase();
    const text = `${entry.scope || ''} ${entry.msg || ''}`.toLowerCase();
    if (q && !text.includes(q)) return false;
    return true;
  }

  function renderLogLineHtml(entry) {
    const lvl = entry.level || 'info';
    return `<div class="log-line"><span class="log-ts">${esc(fmtClock(entry.ts))}</span><span class="log-lvl-${esc(lvl)}">${esc(lvl.toUpperCase())}</span><span>${esc(entry.msg)}</span></div>`;
  }

  function appendLogLineIfVisible(entry) {
    if (!logMatches(entry)) return;
    const box = $('log-console');
    if (!box) return;
    const empty = box.querySelector('.empty-state');
    if (empty) empty.remove();
    box.insertAdjacentHTML('beforeend', renderLogLineHtml(entry));
    while (box.children.length > 500) box.firstElementChild.remove();
    if (state.logs.autoScroll) box.scrollTop = box.scrollHeight;
  }

  // ---------- Actions ----------
  async function triggerRun(groups = null, dryRun = false) {
    try {
      await api('/api/actions/run', { method: 'POST', body: { groups, dryRun } });
      toast(dryRun ? 'Dry run started' : 'Scan started', 'ok');
      await loadStatus();
      if (state.view === 'overview') renderOverview();
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  async function togglePause() {
    try {
      const next = !state.status?.state?.paused;
      await api('/api/actions/scheduler', { method: 'POST', body: { paused: next } });
      toast(next ? 'Scheduler paused' : 'Scheduler resumed', 'ok');
      await loadStatus();
      if (state.view === 'overview') renderOverview();
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  async function runProbeAction() {
    try {
      toast('Running connectivity & WAF probe...', 'info');
      const res = await api('/api/actions/probe', { method: 'POST' });
      toast(`Probe finished: ${res.report?.recommendation || 'ok'}`, 'ok');
      await loadHistory();
      if (state.view === 'history') renderHistory();
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  async function testTelegramAction() {
    try {
      await api('/api/actions/test-telegram', { method: 'POST' });
      toast('Test Telegram alert sent!', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  async function rotateProfileAction() {
    if (!confirm('Reset the persistent Chromium profile directory? It will regenerate on the next browser run.')) return;
    try {
      await api('/api/actions/rotate-profile', { method: 'POST' });
      toast('Browser profile rotated', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  async function clearCacheAction(gid) {
    if (!confirm(`Clear cached deals & cooldowns for group "${gid}"? Items will re-alert on the next scan.`)) return;
    try {
      await api(`/api/cache/${encodeURIComponent(gid)}`, { method: 'DELETE' });
      toast(`Cleared cache for ${gid}`, 'ok');
      await loadStatus();
      if (state.view === 'overview') renderOverview();
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  // ---------- Inline SVG Chart ----------
  function buildActivityChart(runs) {
    if (!runs || runs.length === 0) {
      return '<div class="empty-state">No scan history yet. Click <strong>Run Now</strong> or <strong>Dry Run</strong> to populate telemetry.</div>';
    }
    const W = 720;
    const H = 180;
    const padL = 32;
    const padB = 24;
    const padT = 12;
    const plotW = W - padL - 10;
    const plotH = H - padT - padB;
    const maxItems = Math.max(10, ...runs.map((r) => r.totalItems || 0));
    const maxAlerts = Math.max(5, ...runs.map((r) => r.alertsFound || 0));
    const step = plotW / Math.max(1, runs.length);
    const barW = Math.max(6, Math.min(26, step * 0.52));

    let bars = '';
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      const cx = padL + i * step + step / 2;
      const itemH = Math.max(r.totalItems ? 3 : 0, ((r.totalItems || 0) / maxItems) * plotH);
      const alertH = Math.max(r.alertsFound ? 3 : 0, ((r.alertsFound || 0) / maxAlerts) * plotH);
      const fillItem = r.ok ? 'rgba(56,189,248,0.45)' : 'rgba(239,68,68,0.5)';
      const title = `${fmtTime(r.startedAt)} | ${r.groups.join(', ')} | items=${r.totalItems} alerts=${r.alertsFound} (${r.ok ? 'ok' : 'err'})`;
      bars += `<g><title>${esc(title)}</title>`;
      bars += `<rect x="${(cx - barW / 2).toFixed(1)}" y="${(padT + plotH - itemH).toFixed(1)}" width="${barW.toFixed(1)}" height="${itemH.toFixed(1)}" rx="3" fill="${fillItem}"/>`;
      if (alertH > 0) {
        bars += `<rect x="${(cx - barW / 4).toFixed(1)}" y="${(padT + plotH - alertH).toFixed(1)}" width="${(barW / 2).toFixed(1)}" height="${alertH.toFixed(1)}" rx="2" fill="#fc8019"/>`;
      }
      if (runs.length <= 12 || i % Math.ceil(runs.length / 8) === 0 || i === runs.length - 1) {
        const lbl = new Date(r.startedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
        bars += `<text x="${cx.toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="#8b9bb4" font-size="10">${esc(lbl)}</text>`;
      }
      bars += '</g>';
    }

    const grid = `
      <line x1="${padL}" y1="${padT}" x2="${W - 10}" y2="${padT}" stroke="rgba(139,155,180,0.18)" stroke-dasharray="3 3"/>
      <line x1="${padL}" y1="${padT + plotH / 2}" x2="${W - 10}" y2="${padT + plotH / 2}" stroke="rgba(139,155,180,0.18)" stroke-dasharray="3 3"/>
      <line x1="${padL}" y1="${padT + plotH}" x2="${W - 10}" y2="${padT + plotH}" stroke="rgba(139,155,180,0.35)"/>
      <text x="${padL - 6}" y="${padT + 4}" text-anchor="end" fill="#8b9bb4" font-size="10">${maxItems}</text>
      <text x="${padL - 6}" y="${padT + plotH / 2 + 4}" text-anchor="end" fill="#8b9bb4" font-size="10">${Math.round(maxItems / 2)}</text>
      <text x="${padL - 6}" y="${padT + plotH + 3}" text-anchor="end" fill="#8b9bb4" font-size="10">0</text>
    `;

    return `
      <div class="chart-box">
        <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${grid}${bars}</svg>
      </div>
      <div class="chart-legend">
        <span><span class="legend-dot" style="background:rgba(56,189,248,0.55)"></span>Items scraped (max ${maxItems})</span>
        <span><span class="legend-dot" style="background:#fc8019"></span>Deals found (scaled, max ${maxAlerts})</span>
        <span><span class="legend-dot" style="background:rgba(239,68,68,0.55)"></span>Failed run</span>
      </div>
    `;
  }

  // ---------- Renderers ----------
  function renderOverview() {
    const s = state.status;
    if (!s) {
      $('content').innerHTML = '<div class="card"><div class="empty-state">Loading telemetry...</div></div>';
      return;
    }

    const last = s.lastRun;
    const statusBadge = s.activeJob
      ? `<span class="badge badge-info">Running: ${esc(s.activeJob.kind)}</span>`
      : s.state?.paused
      ? '<span class="badge badge-warn">Paused</span>'
      : (s.state?.consecutiveFailures || 0) > 0
      ? `<span class="badge badge-err">${s.state.consecutiveFailures} Fail Streak</span>`
      : '<span class="badge badge-ok">Healthy</span>';

    const groupsHtml = (s.groups || []).map((g) => {
      const enBadge = g.enabled
        ? '<span class="badge badge-ok">ON</span>'
        : '<span class="badge badge-muted">OFF</span>';
      const tierBadge = g.tier === 'hot'
        ? '<span class="badge badge-accent">HOT</span>'
        : '<span class="badge badge-info">WARM</span>';
      const wedNote = g.onlyDayOfWeek === 3 ? ' · Wed' : '';
      return `
        <div class="group-card">
          <div class="group-card-top">
            <div>
              <strong>${esc(g.tag)} ${esc(g.name)}</strong>
              <div class="small muted mono">${esc(g.id)} · ${g.taskCount} tasks${wedNote}</div>
            </div>
            <div style="display:flex;gap:4px">${tierBadge}${enBadge}</div>
          </div>
          <div class="group-card-meta">
            <span>Every: <strong>${g.intervalMinutes}m</strong></span>
            <span>Min Off: <strong>${g.minDiscount ?? 'tier'}%</strong></span>
            <span>Cycle: <strong>${esc(g.refreshCycle)}</strong></span>
            <span>Cache: <strong>${g.cache?.trackedCount || 0}</strong> (${g.cache?.alertedCount || 0} alerted)</span>
          </div>
          <div class="small muted">Last run: ${esc(fmtRel(g.lastRunAt))}</div>
          <div class="group-card-actions">
            <button class="btn btn-secondary btn-xs" data-act="run-group" data-group="${esc(g.id)}">Run</button>
            <button class="btn btn-ghost btn-xs" data-act="dry-group" data-group="${esc(g.id)}">Dry Run</button>
            <button class="btn btn-danger btn-xs" data-act="clear-cache" data-group="${esc(g.id)}" style="margin-left:auto">Clear Cache</button>
          </div>
        </div>
      `;
    }).join('');

    $('content').innerHTML = `
      <div class="kpi-grid">
        <div class="kpi">
          <div class="kpi-label">System Status</div>
          <div class="kpi-val" style="font-size:18px;padding-top:4px">${statusBadge}</div>
          <div class="kpi-sub">Uptime ${esc(fmtUptime(s.uptimeSec))} · Next tick ${esc(fmtRel(s.nextTickAt))}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Tracked Deals</div>
          <div class="kpi-val">${s.summary.totalTracked}</div>
          <div class="kpi-sub">${s.summary.totalAlerted} alerted across caches</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Active Groups</div>
          <div class="kpi-val">${s.summary.activeGroups}/${s.summary.totalGroups}</div>
          <div class="kpi-sub">${s.summary.catalogCategories} cats · ${s.summary.catalogTasks} tasks</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Last Scan</div>
          <div class="kpi-val" style="font-size:20px">${last ? `${last.totalItems} items` : '—'}</div>
          <div class="kpi-sub">${last ? `${esc(fmtRel(last.startedAt))} · ${last.alertsDelivered} sent · ${esc(fmtMs(last.durationMs))}` : 'No runs recorded'}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Last Mode</div>
          <div class="kpi-val" style="font-size:20px">${esc(last?.modeUsed || s.heartbeat?.mode || '—')}</div>
          <div class="kpi-sub">WAF hits: ${last?.wafHits ?? 0} · Consecutive fails: ${s.state?.consecutiveFailures || 0}</div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Quick Operations</h3>
          <span class="small muted">${s.storeConfigured ? 'Store ready' : 'Configure SWIGGY_STORE_ID'} · ${s.telegramConfigured ? 'Telegram ready' : 'Configure Telegram'}</span>
        </div>
        <div class="quick-actions">
          <button class="btn btn-primary btn-sm" data-act="run-all">Run Enabled Groups</button>
          <button class="btn btn-secondary btn-sm" data-act="dry-all">Dry Run Enabled</button>
          <button class="btn btn-secondary btn-sm" data-act="probe">Run Connectivity Probe</button>
          <button class="btn btn-secondary btn-sm" data-act="test-tg">Send Test Telegram</button>
          <button class="btn btn-secondary btn-sm" data-act="rotate">Rotate Browser Profile</button>
          <button class="btn btn-ghost btn-sm" data-act="nav-logs">View Live Logs →</button>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Recent Scan Activity (Last 24 Runs)</h3>
          <button class="btn btn-ghost btn-xs" data-act="nav-history">Full History →</button>
        </div>
        ${buildActivityChart(s.recentRuns)}
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Watch Groups</h3>
          <button class="btn btn-ghost btn-xs" data-act="nav-config">Edit Schedule &amp; Thresholds →</button>
        </div>
        <div class="group-grid">${groupsHtml}</div>
      </div>
    `;
  }

  function renderDeals() {
    const d = state.deals;
    const csvParams = new URLSearchParams({
      group: d.group,
      status: d.status,
      minDiscount: String(d.minDiscount || 0),
      q: d.q,
      sort: d.sort,
      limit: '500',
      offset: '0'
    });

    const groupOptions = ['all', ...(state.status?.groups?.map((g) => g.id) || ['noice', 'topDeals', 'bazaar', 'fresh', 'grocery', 'snacks', 'beauty', 'household'])]
      .map((gid) => `<option value="${esc(gid)}" ${d.group === gid ? 'selected' : ''}>${gid === 'all' ? 'All groups' : esc(gid)}</option>`)
      .join('');

    const rows = d.items.length === 0
      ? `<tr><td colspan="7"><div class="empty-state">No cached deals match your filters yet.</div></td></tr>`
      : d.items.map((item) => {
          const href = safeUrl(item.itemLink);
          const nameCell = href
            ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer"><strong>${esc(item.name)}</strong></a>`
            : `<strong>${esc(item.name)}</strong>`;
          return `
            <tr>
              <td>
                ${nameCell}
                <div class="small muted">${esc(item.brand || '—')}${item.pack ? ` · ${esc(item.pack)}` : ''}</div>
              </td>
              <td><span class="badge badge-muted">${esc(item.group)}</span><div class="small muted">${esc(item.subCategory || item.category || '')}</div></td>
              <td class="mono">₹${esc(item.price)}</td>
              <td class="mono muted" style="text-decoration:line-through">₹${esc(item.mrp)}</td>
              <td><span class="badge ${item.discount >= 70 ? 'badge-accent' : 'badge-info'}">${esc(item.discount)}% OFF</span></td>
              <td>${item.isAlerted ? '<span class="badge badge-ok">Alerted</span>' : '<span class="badge badge-muted">Tracked</span>'}</td>
              <td class="small muted">${esc(fmtRel(item.lastAlertedTimestamp || item.lastSeen))}</td>
            </tr>
          `;
        }).join('');

    const start = d.total === 0 ? 0 : d.offset + 1;
    const end = Math.min(d.total, d.offset + d.items.length);

    $('content').innerHTML = `
      <div class="card">
        <div class="toolbar">
          <input id="deals-q" type="search" placeholder="Search name, brand, category..." value="${esc(d.q)}" />
          <select id="deals-group">${groupOptions}</select>
          <select id="deals-status">
            <option value="all" ${d.status === 'all' ? 'selected' : ''}>All items</option>
            <option value="alerted" ${d.status === 'alerted' ? 'selected' : ''}>Alerted only</option>
            <option value="unalerted" ${d.status === 'unalerted' ? 'selected' : ''}>Tracked (unalerted)</option>
          </select>
          <input id="deals-mindisc" type="number" min="0" max="99" placeholder="Min %" value="${d.minDiscount || ''}" style="width:92px" />
          <select id="deals-sort">
            <option value="discount" ${d.sort === 'discount' ? 'selected' : ''}>Highest Discount</option>
            <option value="priceAsc" ${d.sort === 'priceAsc' ? 'selected' : ''}>Lowest Price</option>
            <option value="priceDesc" ${d.sort === 'priceDesc' ? 'selected' : ''}>Highest Price</option>
            <option value="lastAlerted" ${d.sort === 'lastAlerted' ? 'selected' : ''}>Recently Alerted</option>
            <option value="lastSeen" ${d.sort === 'lastSeen' ? 'selected' : ''}>Recently Seen</option>
          </select>
          <button id="deals-apply" class="btn btn-primary btn-sm">Apply</button>
          <a class="btn btn-secondary btn-sm" href="/api/deals.csv?${esc(csvParams.toString())}" download="instamart-deals.csv" style="margin-left:auto">Export CSV</a>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Product</th><th>Group / Subcategory</th><th>Price</th><th>MRP</th><th>Discount</th><th>Status</th><th>Updated</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
        <div class="pager">
          <span>Showing ${start}–${end} of ${d.total}</span>
          <div style="display:flex;gap:8px">
            <button id="deals-prev" class="btn btn-secondary btn-xs" ${d.offset <= 0 ? 'disabled' : ''}>← Prev</button>
            <button id="deals-next" class="btn btn-secondary btn-xs" ${d.offset + d.limit >= d.total ? 'disabled' : ''}>Next →</button>
          </div>
        </div>
      </div>
    `;

    const applyDeals = async (resetOffset = true) => {
      state.deals.q = $('deals-q').value.trim();
      state.deals.group = $('deals-group').value;
      state.deals.status = $('deals-status').value;
      state.deals.minDiscount = parseInt($('deals-mindisc').value || '0', 10) || 0;
      state.deals.sort = $('deals-sort').value;
      if (resetOffset) state.deals.offset = 0;
      await loadDeals();
      renderDeals();
    };
    $('deals-apply').addEventListener('click', () => applyDeals(true));
    $('deals-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyDeals(true); });
    ['deals-group', 'deals-status', 'deals-sort'].forEach((id) => $(id).addEventListener('change', () => applyDeals(true)));
    $('deals-prev').addEventListener('click', async () => { state.deals.offset = Math.max(0, state.deals.offset - state.deals.limit); await loadDeals(); renderDeals(); });
    $('deals-next').addEventListener('click', async () => { state.deals.offset += state.deals.limit; await loadDeals(); renderDeals(); });
  }

  function renderGroupsCatalog() {
    const cat = state.catalog;
    const groups = state.status?.groups || [];
    const q = state.catalogFilter.q.trim().toLowerCase();
    const kind = state.catalogFilter.kind;

    const groupRows = groups.map((g) => `
      <tr>
        <td><strong>${esc(g.tag)} ${esc(g.name)}</strong><div class="small muted mono">${esc(g.id)}</div></td>
        <td><span class="badge ${g.tier === 'hot' ? 'badge-accent' : 'badge-info'}">${esc(g.tier.toUpperCase())}</span></td>
        <td>${g.enabled ? '<span class="badge badge-ok">ON</span>' : '<span class="badge badge-muted">OFF</span>'}</td>
        <td>${g.intervalMinutes}m${g.onlyDayOfWeek === 3 ? ' (Wed)' : ''}</td>
        <td>${esc(g.refreshCycle)}</td>
        <td>${g.minDiscount ?? 'tier'}%</td>
        <td class="mono">${g.taskCount}</td>
        <td class="mono">${g.cache?.trackedCount || 0} / ${g.cache?.alertedCount || 0}</td>
      </tr>
    `).join('');

    const filteredCats = (cat?.categories || []).filter((c) => {
      if (kind !== 'all' && c.kind !== kind) return false;
      if (!q) return true;
      const inName = `${c.key} ${c.categoryName} ${c.section}`.toLowerCase().includes(q);
      if (inName) return true;
      return c.tasks.some((t) => `${t.name} ${t.id}`.toLowerCase().includes(q));
    });

    const catHtml = filteredCats.length === 0
      ? '<div class="empty-state">No categories match your filter.</div>'
      : filteredCats.map((c) => `
          <details class="cat-item">
            <summary>
              <div>
                <strong>${esc(c.categoryName)}</strong>
                <span class="small muted mono"> · ${esc(c.key)} · ${esc(c.section)}</span>
              </div>
              <div style="display:flex;gap:6px">
                <span class="badge badge-muted">${esc(c.kind)}</span>
                <span class="badge badge-info">${c.taskCount} tasks</span>
              </div>
            </summary>
            <div class="cat-tasks">
              ${c.tasks.map((t) => `<span class="badge ${t.isTopDeal ? 'badge-accent' : 'badge-muted'}">${esc(t.name)} <span class="mono" style="opacity:.7">(${esc(t.id)})</span></span>`).join('')}
            </div>
          </details>
        `).join('');

    $('content').innerHTML = `
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Schedule Groups</h3>
          <button class="btn btn-secondary btn-xs" data-act="nav-config">Edit Groups in Config →</button>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Group</th><th>Tier</th><th>State</th><th>Interval</th><th>Cycle</th><th>Min %</th><th>Tasks</th><th>Tracked / Alerted</th></tr></thead>
            <tbody>${groupRows}</tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Synced Catalog Explorer</h3>
          <span class="small muted">${cat ? `${cat.categoryCount} categories · ${cat.totalTasks} tasks (source: ${esc(cat.source)})` : ''}</span>
        </div>
        <div class="toolbar">
          <input id="cat-q" type="search" placeholder="Search category or subcategory/ID..." value="${esc(state.catalogFilter.q)}" />
          <select id="cat-kind">
            <option value="all" ${kind === 'all' ? 'selected' : ''}>All kinds</option>
            <option value="collection" ${kind === 'collection' ? 'selected' : ''}>Collection</option>
            <option value="filter" ${kind === 'filter' ? 'selected' : ''}>Filter-v2</option>
          </select>
          <span class="small muted">${filteredCats.length} shown</span>
        </div>
        <div>${catHtml}</div>
      </div>
    `;

    $('cat-q').addEventListener('input', (e) => { state.catalogFilter.q = e.target.value; renderGroupsCatalog(); const el = $('cat-q'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); });
    $('cat-kind').addEventListener('change', (e) => { state.catalogFilter.kind = e.target.value; renderGroupsCatalog(); });
  }

  function renderHistory() {
    const runs = state.history.runs || [];
    const probe = state.history.lastProbe;

    const runRows = runs.length === 0
      ? '<tr><td colspan="7"><div class="empty-state">No scan history recorded yet.</div></td></tr>'
      : runs.map((r) => {
          const isExp = state.expandedRunId === r.id;
          const detailsHtml = isExp ? `
            <tr><td colspan="7" style="background:var(--surface-2)">
              <div class="small" style="display:flex;flex-wrap:wrap;gap:12px">
                ${r.error ? `<span style="color:var(--err)"><strong>Error:</strong> ${esc(r.error)}</span>` : ''}
                <span><strong>Statuses:</strong> <code class="mono">${esc(JSON.stringify(r.statuses || {}))}</code></span>
                <span><strong>Origin:</strong> <code>${esc(r.origin || '—')}</code></span>
                <span><strong>WAF hits:</strong> ${r.wafHits || 0}</span>
              </div>
              <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:8px">
                ${Object.entries(r.groupDetails || {}).map(([gid, gd]) =>
                  `<span class="badge badge-muted">${esc(gid)}: ${gd.items} items · ${gd.okTasks}/${gd.totalTasks} ok · ${gd.alerts} alerts · ${gd.brandFiltered || 0} brandFilt · ${gd.cooldown || 0} cd</span>`
                ).join('')}
              </div>
            </td></tr>
          ` : '';
          return `
            <tr data-run-id="${esc(r.id)}" style="cursor:pointer">
              <td>${esc(fmtTime(r.startedAt))}</td>
              <td><span class="badge badge-muted">${esc(r.trigger)}</span></td>
              <td class="small">${esc((r.groups || []).join(', '))}</td>
              <td>${esc(r.modeUsed || '—')}</td>
              <td class="mono">${r.totalItems} / ${r.alertsFound} (${r.alertsDelivered} sent)</td>
              <td class="mono">${esc(fmtMs(r.durationMs))}</td>
              <td>${r.ok ? '<span class="badge badge-ok">OK</span>' : '<span class="badge badge-err">ERROR</span>'}</td>
            </tr>${detailsHtml}
          `;
        }).join('');

    $('content').innerHTML = `
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Last Connectivity &amp; WAF Probe</h3>
            <p class="small muted" style="margin:2px 0 0">${probe ? `Ran ${esc(fmtTime(probe.ranAt))} · Recommendation: ${esc(probe.recommendation)}` : 'No probe has been run yet.'}</p>
          </div>
          <button id="hist-probe-btn" class="btn btn-primary btn-sm">Run Probe Now</button>
        </div>
        ${probe ? `<pre class="json-box">${esc(JSON.stringify(probe, null, 2))}</pre>` : '<div class="empty-state">Click <strong>Run Probe Now</strong> to test direct fetch vs stealth Chromium connectivity from this container.</div>'}
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Run History (Last ${runs.length} / 200)</h3>
          <span class="small muted">Click any row for per-group coverage breakdown</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Started</th><th>Trigger</th><th>Groups</th><th>Mode</th><th>Items / Alerts</th><th>Duration</th><th>Status</th></tr></thead>
            <tbody>${runRows}</tbody>
          </table>
        </div>
      </div>
    `;

    $('hist-probe-btn').addEventListener('click', runProbeAction);
    document.querySelectorAll('tr[data-run-id]').forEach((tr) => {
      tr.addEventListener('click', () => {
        const id = tr.getAttribute('data-run-id');
        state.expandedRunId = state.expandedRunId === id ? null : id;
        renderHistory();
      });
    });
  }

  function renderLogs() {
    const filtered = state.logs.entries.filter(logMatches);
    const badgeClass = state.logs.sseStatus === 'live' ? 'badge-ok' : state.logs.sseStatus === 'reconnecting' ? 'badge-warn' : 'badge-muted';
    const badgeLabel = state.logs.sseStatus.toUpperCase();

    $('content').innerHTML = `
      <div class="card">
        <div class="toolbar">
          <span id="sse-badge" class="badge ${badgeClass}">${esc(badgeLabel)}</span>
          <select id="log-level">
            <option value="all" ${state.logs.level === 'all' ? 'selected' : ''}>All levels</option>
            <option value="info" ${state.logs.level === 'info' ? 'selected' : ''}>Info</option>
            <option value="warn" ${state.logs.level === 'warn' ? 'selected' : ''}>Warn</option>
            <option value="error" ${state.logs.level === 'error' ? 'selected' : ''}>Error</option>
          </select>
          <input id="log-q" type="search" placeholder="Filter log text..." value="${esc(state.logs.q)}" />
          <label class="check-row small"><input id="log-auto" type="checkbox" ${state.logs.autoScroll ? 'checked' : ''} /> Auto-scroll</label>
          <button id="log-pause" class="btn btn-secondary btn-xs">${state.logs.paused ? 'Resume Stream' : 'Pause Stream'}</button>
          <a class="btn btn-secondary btn-xs" href="/api/logs/download" download="instamart-watch-logs.jsonl">Download JSONL</a>
          <button id="log-clear" class="btn btn-danger btn-xs" style="margin-left:auto">Clear Logs</button>
        </div>
        <div id="log-console" class="log-console">
          ${filtered.length === 0 ? '<div class="empty-state">No log lines match your filter.</div>' : filtered.map(renderLogLineHtml).join('')}
        </div>
      </div>
    `;

    const box = $('log-console');
    if (state.logs.autoScroll) box.scrollTop = box.scrollHeight;

    $('log-level').addEventListener('change', (e) => { state.logs.level = e.target.value; renderLogs(); });
    $('log-q').addEventListener('input', (e) => { state.logs.q = e.target.value; const el = $('log-console'); el.innerHTML = state.logs.entries.filter(logMatches).map(renderLogLineHtml).join('') || '<div class="empty-state">No log lines match your filter.</div>'; });
    $('log-auto').addEventListener('change', (e) => { state.logs.autoScroll = e.target.checked; });
    $('log-pause').addEventListener('click', () => { state.logs.paused = !state.logs.paused; renderLogs(); });
    $('log-clear').addEventListener('click', async () => {
      if (!confirm('Clear buffered logs and truncate logs.jsonl?')) return;
      await api('/api/logs/clear', { method: 'POST' });
      state.logs.entries = [];
      renderLogs();
      toast('Logs cleared', 'ok');
    });
  }

  function renderConfig() {
    const c = state.draft;
    if (!c) {
      $('content').innerHTML = '<div class="card"><div class="empty-state">Loading configuration...</div></div>';
      return;
    }

    const customBrandEntries = Object.entries(c.filters.customBrandThresholds || {});
    const dayOpts = (sel) => DAY_NAMES.map((n, i) => `<option value="${i}" ${Number(sel) === i ? 'selected' : ''}>${n}</option>`).join('');

    const groupRows = c.groups.map((g, i) => `
      <tr>
        <td><input type="checkbox" data-g-idx="${i}" data-g-key="enabled" ${g.enabled ? 'checked' : ''} /></td>
        <td><strong>${esc(g.tag)} ${esc(g.name)}</strong><div class="small muted mono">${esc(g.id)} · ${g.taskCount} tasks${g.onlyDayOfWeek === 3 ? ' · Wed only' : ''}</div></td>
        <td><span class="badge ${g.tier === 'hot' ? 'badge-accent' : 'badge-info'}">${esc(g.tier.toUpperCase())}</span></td>
        <td><input type="number" min="5" max="1440" style="width:82px" data-g-idx="${i}" data-g-key="intervalMinutes" value="${esc(g.intervalMinutes)}" /></td>
        <td>
          <select style="width:100px" data-g-idx="${i}" data-g-key="refreshCycle">
            <option value="daily" ${g.refreshCycle === 'daily' ? 'selected' : ''}>daily</option>
            <option value="weekly" ${g.refreshCycle === 'weekly' ? 'selected' : ''}>weekly</option>
          </select>
        </td>
        <td>
          ${g.id === 'topDeals'
            ? '<span class="small muted">tier-based</span>'
            : `<input type="number" min="1" max="99" style="width:74px" data-g-idx="${i}" data-g-key="minDiscount" value="${esc(g.minDiscount)}" />`}
        </td>
      </tr>
    `).join('');

    const customBrandRows = customBrandEntries.map(([brand, pct], i) => `
      <div style="display:flex;gap:8px;align-items:center;margin-bottom:6px">
        <input type="text" value="${esc(brand)}" placeholder="Brand name" data-brand-name="${i}" />
        <input type="number" min="1" max="99" value="${esc(pct)}" style="width:88px" data-brand-pct="${i}" />
        <button class="btn btn-danger btn-xs" type="button" data-brand-del="${i}">Remove</button>
      </div>
    `).join('');

    const builtInList = state.showBuiltInBrands
      ? `<div style="margin-top:10px;max-height:240px;overflow-y:auto;display:flex;flex-wrap:wrap;gap:6px">
          ${Object.entries(c.filters.builtInBrands || {}).map(([b, p]) => `<span class="badge badge-muted">${esc(b)}: ${esc(p)}%</span>`).join('')}
         </div>
         <div class="small muted" style="margin-top:8px">Brand max prices: <code>${esc(JSON.stringify(c.filters.brandMaxPrices || {}))}</code></div>`
      : '';

    $('content').innerHTML = `
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Runtime Overrides</h3>
            <p class="small muted" style="margin:2px 0 0">${c.hasOverrides ? `Active overrides saved ${esc(fmtTime(c.updatedAt))}` : 'Using environment defaults (no overrides saved yet)'}</p>
          </div>
          <div style="display:flex;gap:8px">
            <button id="cfg-test-tg" class="btn btn-secondary btn-sm">Test Telegram</button>
            <button id="cfg-reset" class="btn btn-danger btn-sm" ${c.hasOverrides ? '' : 'disabled'}>Reset to Env Defaults</button>
          </div>
        </div>
        <p class="small muted" style="margin:0">Secrets are write-only and never echoed back. Leave secret inputs blank to keep existing values.</p>
      </div>

      <div class="card">
        <h3 class="card-title" style="margin-bottom:12px">Store &amp; Telegram</h3>
        <div class="form-grid">
          <label class="field"><span>SWIGGY_STORE_ID (sid)</span><input data-path="store.sid" value="${esc(c.store.sid)}" placeholder="e.g. 1397240" /></label>
          <label class="field"><span>SWIGGY_PRIMARY_STORE_ID (pid)</span><input data-path="store.pid" value="${esc(c.store.pid)}" placeholder="Optional, defaults to sid" /></label>
          <label class="field"><span>SWIGGY_SECONDARY_STORE_ID (secid)</span><input data-path="store.secid" value="${esc(c.store.secid)}" placeholder="Optional" /></label>
          <label class="field"><span>TELEGRAM_CHAT_ID</span><input data-path="telegram.chatId" value="${esc(c.telegram.chatId)}" placeholder="e.g. -1001234567890" /></label>
          <div class="field" style="grid-column:span 2;max-width:520px">
            <span>TELEGRAM_BOT_TOKEN ${c.telegram.hasToken ? `<span class="badge badge-ok">Set: ${esc(c.telegram.tokenPreview)}</span>` : '<span class="badge badge-warn">Not set</span>'}</span>
            <div class="secret-row">
              <input id="sec-token" type="password" autocomplete="new-password" placeholder="Leave blank to keep current token" value="${esc(state.secretInputs.token)}" />
              <label class="check-row small"><input id="sec-token-clear" type="checkbox" ${state.secretInputs.clearToken ? 'checked' : ''} /> Clear</label>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <h3 class="card-title" style="margin-bottom:12px">Schedule &amp; Active IST Window</h3>
        <div class="form-grid">
          <label class="field"><span>Base Tick Interval (min)</span><input type="number" min="5" max="1440" data-path="schedule.intervalMinutes" value="${esc(c.schedule.intervalMinutes)}" /></label>
          <label class="field"><span>Max Warm Groups / Tick</span><input type="number" min="1" max="10" data-path="schedule.maxWarmGroupsPerTick" value="${esc(c.schedule.maxWarmGroupsPerTick)}" /></label>
          <label class="field"><span>Jitter Max (seconds)</span><input type="number" min="0" max="600" data-path="schedule.jitterMaxSeconds" value="${esc(c.schedule.jitterMaxSeconds)}" /></label>
          <label class="field"><span>Active Start Hour (IST)</span><input type="number" min="0" max="23" data-path="schedule.activeStartHour" value="${esc(c.schedule.activeStartHour)}" /></label>
          <label class="field"><span>Active End Hour (IST)</span><input type="number" min="0" max="23" data-path="schedule.activeEndHour" value="${esc(c.schedule.activeEndHour)}" /></label>
          <label class="field"><span>Hot Refresh Cycle</span>
            <select data-path="schedule.refreshCycle">
              <option value="daily" ${c.schedule.refreshCycle === 'daily' ? 'selected' : ''}>daily</option>
              <option value="weekly" ${c.schedule.refreshCycle === 'weekly' ? 'selected' : ''}>weekly</option>
            </select>
          </label>
          <label class="field"><span>Warm Refresh Cycle</span>
            <select data-path="schedule.warmRefreshCycle">
              <option value="daily" ${c.schedule.warmRefreshCycle === 'daily' ? 'selected' : ''}>daily</option>
              <option value="weekly" ${c.schedule.warmRefreshCycle === 'weekly' ? 'selected' : ''}>weekly</option>
            </select>
          </label>
          <label class="field"><span>Weekly Reset Day (IST)</span>
            <select data-path="schedule.weeklyResetDay">${dayOpts(c.schedule.weeklyResetDay)}</select>
          </label>
        </div>
      </div>

      <div class="card">
        <h3 class="card-title" style="margin-bottom:12px">Watch Groups &amp; Per-Group Overrides</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>On</th><th>Group</th><th>Tier</th><th>Interval (m)</th><th>Cycle</th><th>Min %</th></tr></thead>
            <tbody>${groupRows}</tbody>
          </table>
        </div>
        <div style="margin-top:14px">
          <label class="field" style="max-width:260px">
            <span>Electronics Top Deal Min %</span>
            <input type="number" min="1" max="99" data-path="thresholds.electronicsTopDealMinDiscount" value="${esc(c.thresholds.electronicsTopDealMinDiscount)}" />
          </label>
        </div>
      </div>

      <div class="card">
        <h3 class="card-title" style="margin-bottom:12px">Scraping &amp; Stealth</h3>
        <div class="form-grid">
          <label class="field"><span>SCRAPE_MODE</span>
            <select data-path="scrape.mode">
              <option value="auto" ${c.scrape.mode === 'auto' ? 'selected' : ''}>auto (direct → browser fallback)</option>
              <option value="direct" ${c.scrape.mode === 'direct' ? 'selected' : ''}>direct only</option>
              <option value="browser" ${c.scrape.mode === 'browser' ? 'selected' : ''}>browser only (Chromium)</option>
            </select>
          </label>
          <label class="field"><span>Max Pages / Collection</span><input type="number" min="1" max="10" data-path="scrape.maxPagesPerCollection" value="${esc(c.scrape.maxPagesPerCollection)}" /></label>
          <label class="field"><span>Delay Min (ms)</span><input type="number" min="200" max="30000" data-path="scrape.collectionDelayMinMs" value="${esc(c.scrape.collectionDelayMinMs)}" /></label>
          <label class="field"><span>Delay Max (ms)</span><input type="number" min="200" max="60000" data-path="scrape.collectionDelayMaxMs" value="${esc(c.scrape.collectionDelayMaxMs)}" /></label>
          <label class="field"><span>Rotate Profile After WAF Fails</span><input type="number" min="1" max="20" data-path="scrape.profileRotateFailures" value="${esc(c.scrape.profileRotateFailures)}" /></label>
          <label class="field"><span>SWIGGY_BUILD_VERSION</span><input data-path="scrape.buildVersion" value="${esc(c.scrape.buildVersion)}" /></label>
          <label class="field" style="grid-column:1 / -1"><span>SWIGGY_BASE_URLS (comma-separated)</span><input data-path="scrape.baseUrls" value="${esc(c.scrape.baseUrls)}" /></label>
          <label class="field"><span>SWIGGY_DEVICE_ID</span><input data-path="scrape.deviceId" value="${esc(c.scrape.deviceId)}" placeholder="Auto-generated if blank" /></label>
          <div class="field" style="display:flex;justify-content:center;gap:6px">
            <label class="check-row"><input type="checkbox" data-path="scrape.stealthEnabled" ${c.scrape.stealthEnabled ? 'checked' : ''} /> Enable stealth patches</label>
            <label class="check-row"><input type="checkbox" data-path="scrape.blockHeavyResources" ${c.scrape.blockHeavyResources ? 'checked' : ''} /> Block images/fonts/CSS</label>
          </div>
          <div class="field">
            <span>SWIGGY_COOKIE ${c.scrape.hasCookie ? '<span class="badge badge-ok">Configured</span>' : '<span class="badge badge-muted">Not set</span>'}</span>
            <div class="secret-row">
              <input id="sec-cookie" type="password" autocomplete="new-password" placeholder="Leave blank to keep current" value="${esc(state.secretInputs.cookie)}" />
              <label class="check-row small"><input id="sec-cookie-clear" type="checkbox" ${state.secretInputs.clearCookie ? 'checked' : ''} /> Clear</label>
            </div>
          </div>
          <div class="field">
            <span>PROXY_URL ${c.scrape.hasProxy ? `<span class="badge badge-ok">${esc(c.scrape.proxyPreview)}</span>` : '<span class="badge badge-muted">None</span>'}</span>
            <div class="secret-row">
              <input id="sec-proxy" type="password" autocomplete="new-password" placeholder="http://user:pass@host:port" value="${esc(state.secretInputs.proxyUrl)}" />
              <label class="check-row small"><input id="sec-proxy-clear" type="checkbox" ${state.secretInputs.clearProxy ? 'checked' : ''} /> Clear</label>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Brand Filters &amp; Failure Alerts</h3>
          <button id="toggle-builtin" class="btn btn-ghost btn-xs">${state.showBuiltInBrands ? 'Hide' : 'Show'} ${c.filters.builtInBrandCount} Built-in Brand Rules</button>
        </div>
        <div class="form-grid" style="margin-bottom:14px">
          <div class="field">
            <label class="check-row"><input type="checkbox" data-path="filters.enableBrandFilters" ${c.filters.enableBrandFilters ? 'checked' : ''} /> Enable brand min-% &amp; price caps</label>
            <label class="check-row"><input type="checkbox" data-path="filters.enableStaticCooldown" ${c.filters.enableStaticCooldown ? 'checked' : ''} /> Enable 30-day static-price cooldown</label>
          </div>
          <label class="field"><span>Failure Alert Threshold</span><input type="number" min="1" max="50" data-path="alerts.failureThreshold" value="${esc(c.alerts.failureThreshold)}" /></label>
          <label class="field"><span>Failure Alert Cooldown (min)</span><input type="number" min="15" max="10080" data-path="alerts.failureCooldownMinutes" value="${esc(c.alerts.failureCooldownMinutes)}" /></label>
        </div>

        <div style="margin-bottom:8px;display:flex;align-items:center;justify-content:space-between">
          <strong class="small">Custom Brand Min-Discount Overrides (<code>BRAND_MIN_DISCOUNTS</code>)</strong>
          <button id="add-brand-btn" class="btn btn-secondary btn-xs" type="button">+ Add Brand Rule</button>
        </div>
        <div id="custom-brand-list">${customBrandRows || '<div class="small muted">No custom brand overrides added.</div>'}</div>
        ${builtInList}
      </div>
    `;

    // Bind scalar fields
    document.querySelectorAll('[data-path]').forEach((el) => {
      const ev = el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input';
      el.addEventListener(ev, () => {
        const parts = el.getAttribute('data-path').split('.');
        let obj = state.draft;
        for (let i = 0; i < parts.length - 1; i++) obj = obj[parts[i]];
        const key = parts[parts.length - 1];
        if (el.type === 'checkbox') obj[key] = el.checked;
        else if (el.type === 'number') obj[key] = el.value === '' ? '' : Number(el.value);
        else obj[key] = el.value;
        setDirty(true);
      });
    });

    // Bind group table
    document.querySelectorAll('[data-g-idx]').forEach((el) => {
      const ev = el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input';
      el.addEventListener(ev, () => {
        const idx = Number(el.getAttribute('data-g-idx'));
        const key = el.getAttribute('data-g-key');
        const g = state.draft.groups[idx];
        if (key === 'enabled') g.enabled = el.checked;
        else if (key === 'intervalMinutes' || key === 'minDiscount') g[key] = Number(el.value);
        else g[key] = el.value;
        setDirty(true);
      });
    });

    // Bind secrets
    $('sec-token').addEventListener('input', (e) => { state.secretInputs.token = e.target.value; setDirty(true); });
    $('sec-token-clear').addEventListener('change', (e) => { state.secretInputs.clearToken = e.target.checked; setDirty(true); });
    $('sec-cookie').addEventListener('input', (e) => { state.secretInputs.cookie = e.target.value; setDirty(true); });
    $('sec-cookie-clear').addEventListener('change', (e) => { state.secretInputs.clearCookie = e.target.checked; setDirty(true); });
    $('sec-proxy').addEventListener('input', (e) => { state.secretInputs.proxyUrl = e.target.value; setDirty(true); });
    $('sec-proxy-clear').addEventListener('change', (e) => { state.secretInputs.clearProxy = e.target.checked; setDirty(true); });

    // Bind custom brands
    const brandEntriesMut = customBrandEntries;
    const syncBrandMap = () => {
      const map = {};
      for (const [k, v] of brandEntriesMut) { if (k) map[k] = Number(v) || 70; }
      state.draft.filters.customBrandThresholds = map;
      setDirty(true);
    };
    document.querySelectorAll('[data-brand-name]').forEach((el) => {
      el.addEventListener('input', () => { brandEntriesMut[Number(el.getAttribute('data-brand-name'))][0] = el.value; syncBrandMap(); });
    });
    document.querySelectorAll('[data-brand-pct]').forEach((el) => {
      el.addEventListener('input', () => { brandEntriesMut[Number(el.getAttribute('data-brand-pct'))][1] = Number(el.value); syncBrandMap(); });
    });
    document.querySelectorAll('[data-brand-del]').forEach((el) => {
      el.addEventListener('click', () => {
        brandEntriesMut.splice(Number(el.getAttribute('data-brand-del')), 1);
        syncBrandMap();
        renderConfig();
      });
    });
    $('add-brand-btn').addEventListener('click', () => {
      state.draft.filters.customBrandThresholds = { ...(state.draft.filters.customBrandThresholds || {}), ['Brand' + (brandEntriesMut.length + 1)]: 70 };
      setDirty(true);
      renderConfig();
    });
    $('toggle-builtin').addEventListener('click', () => { state.showBuiltInBrands = !state.showBuiltInBrands; renderConfig(); });
    $('cfg-test-tg').addEventListener('click', testTelegramAction);
    $('cfg-reset').addEventListener('click', async () => {
      if (!confirm('Reset ALL runtime overrides and revert to container environment variables?')) return;
      try {
        const res = await api('/api/config/overrides', { method: 'DELETE' });
        state.config = res.config;
        state.draft = structuredClone(res.config);
        state.secretInputs = { token: '', clearToken: false, cookie: '', clearCookie: false, proxyUrl: '', clearProxy: false };
        setDirty(false);
        await loadStatus();
        renderConfig();
        toast('Reset to environment defaults', 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
    });
  }

  async function saveConfigChanges() {
    const d = state.draft;
    const s = state.secretInputs;
    const patch = {
      store: d.store,
      telegram: { chatId: d.telegram.chatId, token: s.token, clearToken: s.clearToken },
      schedule: d.schedule,
      thresholds: { electronicsTopDealMinDiscount: d.thresholds.electronicsTopDealMinDiscount },
      scrape: {
        mode: d.scrape.mode,
        stealthEnabled: d.scrape.stealthEnabled,
        blockHeavyResources: d.scrape.blockHeavyResources,
        maxPagesPerCollection: d.scrape.maxPagesPerCollection,
        collectionDelayMinMs: d.scrape.collectionDelayMinMs,
        collectionDelayMaxMs: d.scrape.collectionDelayMaxMs,
        profileRotateFailures: d.scrape.profileRotateFailures,
        baseUrls: d.scrape.baseUrls,
        buildVersion: d.scrape.buildVersion,
        deviceId: d.scrape.deviceId,
        cookie: s.cookie,
        clearCookie: s.clearCookie,
        proxyUrl: s.proxyUrl,
        clearProxy: s.clearProxy
      },
      filters: {
        enableBrandFilters: d.filters.enableBrandFilters,
        enableStaticCooldown: d.filters.enableStaticCooldown,
        customBrandThresholds: d.filters.customBrandThresholds
      },
      alerts: d.alerts,
      groups: d.groups.map((g) => ({
        id: g.id,
        enabled: g.enabled,
        intervalMinutes: g.intervalMinutes,
        refreshCycle: g.refreshCycle,
        minDiscount: g.id === 'topDeals' ? undefined : g.minDiscount
      }))
    };

    try {
      const res = await api('/api/config', { method: 'PATCH', body: patch });
      state.config = res.config;
      state.draft = structuredClone(res.config);
      state.secretInputs = { token: '', clearToken: false, cookie: '', clearCookie: false, proxyUrl: '', clearProxy: false };
      setDirty(false);
      await loadStatus();
      renderConfig();
      toast('Configuration saved & hot-reloaded!', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  // ---------- Routing ----------
  async function navigate(view) {
    if (!PAGE_META[view]) view = 'overview';
    state.view = view;
    if (location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);

    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-view') === view);
    });
    $('sidebar').classList.remove('open');
    $('page-title').textContent = PAGE_META[view].title;
    $('page-subtitle').textContent = PAGE_META[view].sub;
    $('save-bar').classList.toggle('hidden', !(state.dirty && view === 'config'));

    try {
      if (view === 'overview') { await loadStatus(); renderOverview(); }
      else if (view === 'deals') { await loadDeals(); renderDeals(); }
      else if (view === 'groups') { if (!state.catalog) await loadCatalog(); await loadStatus(); renderGroupsCatalog(); }
      else if (view === 'history') { await loadHistory(); renderHistory(); }
      else if (view === 'logs') { if (state.logs.entries.length === 0) await loadLogs(); renderLogs(); connectSse(); }
      else if (view === 'config') { if (!state.config) await loadConfig(); renderConfig(); }
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  // Global delegated click actions (CSP-safe, zero inline onclick)
  function bindEvents() {
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => navigate(btn.getAttribute('data-view')));
    });
    $('menu-btn').addEventListener('click', () => $('sidebar').classList.toggle('open'));
    $('theme-toggle').addEventListener('click', () => {
      applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
    });
    $('btn-pause').addEventListener('click', togglePause);
    $('btn-run-now').addEventListener('click', () => triggerRun(null, false));
    $('btn-dry-run').addEventListener('click', () => triggerRun(null, true));
    $('save-bar-submit').addEventListener('click', saveConfigChanges);
    $('save-bar-discard').addEventListener('click', () => {
      state.draft = structuredClone(state.config);
      state.secretInputs = { token: '', clearToken: false, cookie: '', clearCookie: false, proxyUrl: '', clearProxy: false };
      setDirty(false);
      renderConfig();
    });

    $('logout-btn').addEventListener('click', async () => {
      await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
      state.authenticated = false;
      showLogin();
    });

    $('login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('login-error').classList.add('hidden');
      try {
        await api('/api/login', { method: 'POST', body: { password: $('login-password').value } });
        $('login-password').value = '';
        state.authenticated = true;
        await bootAuthenticated();
      } catch (err) {
        $('login-error').textContent = err.message;
        $('login-error').classList.remove('hidden');
      }
    });

    $('content').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.getAttribute('data-act');
      const grp = btn.getAttribute('data-group');
      if (act === 'run-all') triggerRun(null, false);
      else if (act === 'dry-all') triggerRun(null, true);
      else if (act === 'run-group' && grp) triggerRun([grp], false);
      else if (act === 'dry-group' && grp) triggerRun([grp], true);
      else if (act === 'clear-cache' && grp) clearCacheAction(grp);
      else if (act === 'probe') runProbeAction();
      else if (act === 'test-tg') testTelegramAction();
      else if (act === 'rotate') rotateProfileAction();
      else if (act === 'nav-logs') navigate('logs');
      else if (act === 'nav-history') navigate('history');
      else if (act === 'nav-config') navigate('config');
    });

    window.addEventListener('hashchange', () => {
      const v = location.hash.replace(/^#/, '');
      if (PAGE_META[v] && v !== state.view) navigate(v);
    });
  }

  async function bootAuthenticated() {
    showApp();
    connectSse();
    const initial = location.hash.replace(/^#/, '');
    await navigate(PAGE_META[initial] ? initial : 'overview');

    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(async () => {
      if (!state.authenticated || document.hidden) return;
      await loadStatus();
      if (state.view === 'overview') renderOverview();
      if (state.view === 'history') { await loadHistory(); renderHistory(); }
    }, 8000);
  }

  async function init() {
    const savedTheme = localStorage.getItem('nw_theme');
    if (savedTheme === 'light' || savedTheme === 'dark') applyTheme(savedTheme);
    bindEvents();

    try {
      const auth = await api('/api/auth/status');
      state.authEnabled = auth.authEnabled;
      state.authenticated = auth.authenticated;
      if (auth.authenticated) await bootAuthenticated();
      else showLogin();
    } catch {
      showLogin();
    }
  }

  init();
})();
