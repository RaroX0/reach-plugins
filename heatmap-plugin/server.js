'use strict';
// Lock Streaks: a Reach Restraints dashboard plugin. A GitHub-style calendar of how long the user was locked each
// day, with streaks, the longest lock and total locked time. Zero-dependency backend (Node 20.6+).
// Run: npm start   (reads .env)   or   PLUGIN_TOKEN=rrplug_... SESSION_SECRET=... node server.js
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const cfg = {
  port: +process.env.PORT || 3001,
  apiBase: (process.env.REACH_API_BASE || 'https://plugins.rayoflight.dev').replace(/\/$/, ''),
  botToken: process.env.PLUGIN_TOKEN,
  secret: process.env.SESSION_SECRET,
  // How far back to show; the widget offers each year with data. Older days are not asked for or kept.
  historySince: Date.parse(process.env.HISTORY_SINCE || '2024-01-01'),
  pollMinutes: process.env.POLL_MINUTES === undefined ? 5 : +process.env.POLL_MINUTES, // tracking mode only; 0 turns it off
  includeTestLocks: /^(1|true|yes)$/i.test(process.env.INCLUDE_TEST_LOCKS || ''),
  stateFile: process.env.STATE_FILE || path.join(__dirname, 'state.json'),
};
if (Number.isNaN(cfg.historySince)) { console.error('HISTORY_SINCE must be a date, e.g. 2024-01-01'); process.exit(1); }
if (!cfg.botToken) { console.error('PLUGIN_TOKEN is required'); process.exit(1); }
if (!cfg.secret) {
  // Without a fixed secret every restart signs everyone out (the widget then reconnects by itself).
  console.warn('SESSION_SECRET is not set; using a random one for this run');
  cfg.secret = crypto.randomBytes(32).toString('hex');
}

// ---- Reach plugin API ------------------------------------------------------------------------------------------

/** Calls the Reach plugin API with the bot token and, for calls made for the person at the widget, their Reach session. */
async function reach(method, p, { body, session } = {}) {
  const res = await fetch(cfg.apiBase + p, {
    method,
    headers: {
      Authorization: `Bearer ${cfg.botToken}`,
      ...(session && { 'X-Reach-Session': session }),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    throw Object.assign(new Error(data?.message || res.statusText), {
      status: res.status, code: data?.code, retryAfter: +res.headers.get('retry-after') || undefined,
    });
  }
  return data;
}

/** What to tell the widget when Reach refuses a call. `reauth` makes the widget fetch a new widget token. */
function explain(e) {
  switch (e.code) {
    case 'RR-PLUGIN-028': return [401, 'Your session ended. Reconnecting…', { reauth: true }];
    case 'RR-PLUGIN-012': return [401, 'This link has expired. Reopen the widget from Reach.'];
    case 'RR-PLUGIN-015': return [400, 'Lock Streaks only works as a dashboard widget.'];
    case 'RR-PLUGIN-005': return [404, 'This plugin is no longer on your dashboard.'];
    case 'RR-PLUGIN-013': return [403, 'Accept the plugin’s permissions in Reach to see your lock history.'];
    case 'RR-PLUGIN-022': return [403, 'Open Reach once so your account is set up, then try again.'];
    case 'RR-PLUGIN-035': return [403, 'This plugin is suspended by the Reach Restraints team.'];
    case 'RR-PLUGIN-038': return [403, 'This plugin is paused while it’s off the catalog.'];
  }
  if (e.status === 429) return [429, 'Reach is busy. Try again in a moment.'];
  return [502, 'Reach didn’t answer. Try again in a moment.'];
}

// ---- Lock history ----------------------------------------------------------------------------------------------
// Reach keeps every session of a lock (start and actual end), but the plugin API only shows dashboard plugins the
// sessions that are running now. With the proposed GET /v1/installations/{id}/user/lock-sessions (BACKEND.md)
// the calendar is filled from the start. Until Reach has it, the plugin keeps its own record: it looks at the
// user's locks whenever the widget is open and every POLL_MINUTES in the background, and remembers each session
// it saw. A session that is gone is taken to have ended when it was last seen.

let historyApi = { available: null, checkedAt: 0 }; // null: not tried yet
const RECHECK_MS = 10 * 60e3;

let state = {}; // installationId -> { since, sessions: { sessionId -> { lock, start, end, seen } } }
try { state = JSON.parse(fs.readFileSync(cfg.stateFile, 'utf8')); } catch {}
let saveTimer = null;
const save = () => { saveTimer ||= setTimeout(() => { saveTimer = null; fs.writeFile(cfg.stateFile, JSON.stringify(state), () => {}); }, 1000); };

const windowStart = () => cfg.historySince;

/** Session history from Reach, or null when Reach doesn't offer it yet (404 without an RR-PLUGIN code). */
async function fromHistoryApi(s) {
  if (historyApi.available === false && Date.now() - historyApi.checkedAt < RECHECK_MS) return null;
  const since = new Date(windowStart()).toISOString();
  try {
    const rows = await reach('GET', `/v1/installations/${s.i}/user/lock-sessions?since=${encodeURIComponent(since)}&limit=10000`, { session: s.rs });
    historyApi = { available: true, checkedAt: Date.now() };
    return rows
      .filter(r => cfg.includeTestLocks || !r.isTestLock)
      .map(r => ({ lock: r.lockName, start: r.start, end: r.end ?? null }));
  } catch (e) {
    if (e.status === 404 && !e.code) { historyApi = { available: false, checkedAt: Date.now() }; return null; }
    throw e;
  }
}

/** Records what the user's locks look like right now in the installation's own history. */
function observe(i, locks) {
  const now = Date.now();
  const rec = state[i] ||= { since: new Date(now).toISOString(), sessions: {} };
  const running = new Set();
  for (const l of locks || []) {
    if (!l.session || (l.isTestLock && !cfg.includeTestLocks)) continue;
    running.add(l.session.id);
    const r = rec.sessions[l.session.id] ||= { start: l.session.start, end: null };
    Object.assign(r, { lock: l.name, start: l.session.start, end: null, seen: now });
  }
  const cutoff = windowStart();
  for (const [id, r] of Object.entries(rec.sessions)) {
    if (r.end === null && !running.has(id)) r.end = new Date(r.seen).toISOString();
    if (r.end && Date.parse(r.end) < cutoff) delete rec.sessions[id];
  }
  save();
  return rec;
}

async function fromTracking(s) {
  const locks = await reach('GET', `/v1/installations/${s.i}/user/locks`, { session: s.rs });
  const rec = observe(s.i, locks);
  return { since: rec.since, sessions: Object.values(rec.sessions).map(({ lock, start, end }) => ({ lock, start, end })) };
}

async function history(s) {
  const sessions = await fromHistoryApi(s);
  if (sessions) return { mode: 'history', trackingSince: null, sessions, now: new Date().toISOString() };
  const t = await fromTracking(s);
  return { mode: 'tracking', trackingSince: t.since, sessions: t.sessions, now: new Date().toISOString() };
}

// Background tracking, so a lock that starts and ends while nobody has the dashboard open is still recorded.
async function poll() {
  if (historyApi.available) return;
  try {
    for (let page = 1; ; page++) {
      const res = await reach('GET', `/v1/installations?page=${page}&pageSize=500`);
      const items = res?.items || [];
      for (const inst of items) {
        // Dashboard installations that run and have user:read accepted
        if (inst.lockId || inst.routineId || inst.disabledReason || (inst.category && inst.category !== 'DASHBOARD')) continue;
        if (inst.scopes && !inst.scopes.includes('user:read')) continue;
        try { observe(inst.id, await reach('GET', `/v1/installations/${inst.id}/user/locks`)); }
        catch (e) { if (e.code === 'RR-PLUGIN-005') delete state[inst.id]; }
      }
      if (!items.length || page * 500 >= (res?.total || 0)) break;
    }
  } catch (e) { console.warn('Background tracking failed:', e.message); }
}
if (cfg.pollMinutes > 0) { setInterval(poll, cfg.pollMinutes * 60e3).unref(); setTimeout(poll, 5e3).unref(); }

// ---- Our session with the widget -------------------------------------------------------------------------------
// The widget gets an encrypted token (AES-256-GCM) holding what the widget-token exchange told us, including the
// Reach session token. It never sees the Reach session itself, and nothing has to be kept in memory.

const key = crypto.createHash('sha256').update(`lock-streaks-session:${cfg.secret}`).digest();
const MAX_SESSION_MS = 12 * 3600e3; // Reach's absolute session limit; idle expiry is enforced by Reach (RR-PLUGIN-028)

function seal(payload) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(payload)), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
}

function open(token = '') {
  try {
    const raw = Buffer.from(token, 'base64url');
    if (raw.length < 29) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    const p = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]));
    return p.exp > Date.now() ? p : null;
  } catch { return null; }
}

// ---- HTTP ------------------------------------------------------------------------------------------------------

const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const fail = (res, e) => { const [code, error, more] = explain(e); send(res, code, { error, ...more }); };
const readBody = req => new Promise((ok, no) => {
  let d = '';
  req.on('data', c => { d += c; if (d.length > 1e5) { no(new Error('too large')); req.destroy(); } });
  req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch { no(new Error('bad json')); } });
});

const routes = {
  // Exchange the widget's single-use widget token for the viewer's Reach session, and hand the widget our own session
  'POST /api/session': async (req, res) => {
    const { token } = await readBody(req);
    if (!token || typeof token !== 'string') return send(res, 400, { error: 'Missing token.' });
    let ctx;
    try { ctx = await reach('POST', '/v1/widget-tokens/exchange', { body: { token } }); }
    catch (e) { return e.code === 'RR-PLUGIN-038' ? fail(res, e) : send(res, 401, { error: 'This link has expired. Reopen the widget from Reach.' }); }
    if (ctx.lockId || ctx.routineId) return send(res, 400, { error: 'Lock Streaks only works as a dashboard widget.' });

    const s = { i: ctx.installationId, rs: ctx.session.token, role: ctx.viewer?.role || null, exp: Date.now() + MAX_SESSION_MS };
    let h;
    try { h = await history(s); } catch (e) { return fail(res, e); }
    send(res, 200, { session: seal(s), ...h });
  },

  'GET /api/history': async (req, res, s) => {
    try { send(res, 200, await history(s)); } catch (e) { fail(res, e); }
  },

  // The widget closes: end the Reach session early
  'POST /api/logout': async (req, res, s) => {
    await reach('DELETE', '/v1/sessions/current', { session: s.rs }).catch(() => {});
    send(res, 200, {});
  },
};

const files = {
  '/': ['widget.html', 'text/html; charset=utf-8'],
  '/widget': ['widget.html', 'text/html; charset=utf-8'],
  // Reach's widget SDK (protocol version 1), a copy of public/plugin-sdk/reach-widget.js from the Reach frontend
  '/reach-widget.js': ['reach-widget.js', 'text/javascript; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  // Widget runs in a sandboxed iframe, so CORS is open. Auth is a bearer token, not cookies.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const file = req.method === 'GET' && files[url.pathname];
  if (file) {
    res.writeHead(200, { 'Content-Type': file[1], 'Cache-Control': 'no-cache' });
    return res.end(fs.readFileSync(path.join(__dirname, file[0])));
  }
  if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true });
  const h = routes[`${req.method} ${url.pathname}`];
  if (!h) return send(res, 404, { error: 'Not found.' });
  try {
    let s = null;
    if (url.pathname !== '/api/session') {
      s = open((req.headers.authorization || '').replace(/^Bearer /, ''));
      if (!s) return send(res, 401, { error: 'Your session ended. Reconnecting…', reauth: true });
    }
    await h(req, res, s);
  } catch (e) { console.error(e); send(res, 500, { error: 'Something went wrong.' }); }
}).listen(cfg.port, () => console.log(`Lock Streaks plugin on :${cfg.port}, Reach API ${cfg.apiBase}`));
