'use strict';

const fs = require('fs');
const path = require('path');

const MAX_MEMORY_ENTRIES = 500;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const KEEP_FILE_LINES = 1200;

function createLogger({ dataDir, getSecrets = () => [] } = {}) {
  const logFile = path.join(dataDir, 'logs.jsonl');
  const ring = [];
  const listeners = new Set();
  let nextId = 1;
  let installed = false;
  const origConsole = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console)
  };

  function redact(input) {
    let out = typeof input === 'string' ? input : formatArg(input);
    const secrets = getSecrets().filter((s) => typeof s === 'string' && s.length >= 4);
    for (const secret of secrets) {
      if (out.includes(secret)) out = out.split(secret).join('[REDACTED]');
    }
    return out;
  }

  function formatArg(arg) {
    if (typeof arg === 'string') return arg;
    if (arg instanceof Error) return arg.stack || arg.message;
    try {
      return JSON.stringify(arg);
    } catch {
      return String(arg);
    }
  }

  function loadExisting() {
    try {
      if (!fs.existsSync(logFile)) return;
      const raw = fs.readFileSync(logFile, 'utf8');
      const lines = raw.split(/\r?\n/).filter(Boolean);
      const tail = lines.slice(-MAX_MEMORY_ENTRIES);
      for (const line of tail) {
        try {
          const parsed = JSON.parse(line);
          if (parsed && parsed.msg !== undefined) {
            parsed.id = nextId++;
            ring.push(parsed);
          }
        } catch {}
      }
    } catch {}
  }

  function trimFileIfNeeded() {
    try {
      const st = fs.statSync(logFile);
      if (st.size <= MAX_FILE_BYTES) return;
      const lines = fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean);
      const trimmed = lines.slice(-KEEP_FILE_LINES).join('\n') + '\n';
      fs.writeFileSync(logFile, trimmed, 'utf8');
    } catch {}
  }

  function push(level, args) {
    const rawMsg = args.map(formatArg).join(' ');
    const msg = redact(rawMsg);
    const scopeMatch = msg.match(/^\[([^\]]+)\]\s*/);
    const entry = {
      id: nextId++,
      ts: Date.now(),
      iso: new Date().toISOString(),
      level,
      scope: scopeMatch ? scopeMatch[1] : 'app',
      msg
    };

    ring.push(entry);
    if (ring.length > MAX_MEMORY_ENTRIES) {
      ring.splice(0, ring.length - MAX_MEMORY_ENTRIES);
    }

    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.appendFileSync(logFile, JSON.stringify(entry) + '\n', 'utf8');
      if (entry.id % 50 === 0) trimFileIfNeeded();
    } catch {}

    for (const cb of listeners) {
      try { cb(entry); } catch {}
    }

    return entry;
  }

  function installConsoleCapture() {
    if (installed) return;
    installed = true;
    loadExisting();

    console.log = (...args) => {
      const entry = push('info', args);
      origConsole.log(entry.msg);
    };
    console.warn = (...args) => {
      const entry = push('warn', args);
      origConsole.warn(entry.msg);
    };
    console.error = (...args) => {
      const entry = push('error', args);
      origConsole.error(entry.msg);
    };
  }

  function getEntries({ level = '', search = '', limit = 200 } = {}) {
    const lvl = String(level || '').toLowerCase();
    const q = String(search || '').trim().toLowerCase();
    const max = Math.min(500, Math.max(1, parseInt(limit, 10) || 200));

    let items = ring;
    if (lvl && lvl !== 'all') {
      items = items.filter((e) => e.level === lvl);
    }
    if (q) {
      items = items.filter(
        (e) =>
          e.msg.toLowerCase().includes(q) ||
          e.scope.toLowerCase().includes(q)
      );
    }
    return items.slice(-max);
  }

  function clear() {
    ring.length = 0;
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, '', 'utf8');
    } catch {}
    push('info', ['[Dashboard] Logs cleared by operator.']);
  }

  function subscribe(cb) {
    listeners.add(cb);
    return () => listeners.delete(cb);
  }

  function getRawLogPath() {
    return logFile;
  }

  return {
    installConsoleCapture,
    getEntries,
    clear,
    subscribe,
    getRawLogPath,
    redact
  };
}

module.exports = { createLogger };
