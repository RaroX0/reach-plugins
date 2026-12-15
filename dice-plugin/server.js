'use strict';
// D20 Time Roll: the first official Reach Restraints plugin. Zero-dependency backend (Node 20+).
// Run: npm start   (reads .env)   or   PLUGIN_TOKEN=rrplug_... SESSION_SECRET=... node server.js
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const cfg = {
  port: +process.env.PORT || 3000,
  apiBase: (process.env.REACH_API_BASE || 'https://plugins.rayoflight.dev').replace(/\/$/, ''),
  botToken: process.env.PLUGIN_TOKEN,
  secret: process.env.SESSION_SECRET,
  secondsPerPoint: +process.env.SECONDS_PER_POINT || 600, // each point away from 10
  cooldown: process.env.COOLDOWN_SECONDS === undefined ? 3600 : +process.env.COOLDOWN_SECONDS,
  stateFile: process.env.STATE_FILE || path.join(__dirname, 'state.json'),
};
if (!cfg.botToken) { console.error('PLUGIN_TOKEN is required'); process.exit(1); }
if (!cfg.secret) {
  // Without a fixed secret every restart signs everyone out (the widget then reconnects by itself).
  console.warn('SESSION_SECRET is not set; using a random one for this run');
  cfg.secret = crypto.randomBytes(32).toString('hex');
}

// Cooldown and last roll per installation (one installation = this plugin on one lock), shared by everyone at the lock.
let state = {}; // installationId -> { at, roll, seconds, role }
try { state = JSON.parse(fs.readFileSync(cfg.stateFile, 'utf8')); } catch {}
const save = () => fs.writeFile(cfg.stateFile, JSON.stringify(state), () => {});
const busy = new Set();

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
    case 'RR-PLUGIN-016': return [403, 'Time can only come off when whoever added this plugin wears the lock or holds its keys.'];
    case 'RR-PLUGIN-017': return [400, 'This lock is controlled by Chaster, so the plugin can’t change its time.'];
    case 'RR-PLUGIN-020': return [400, 'The lock has no running session with an end date.'];
    case 'RR-PLUGIN-014': return [403, 'Whoever added this plugin no longer has access to the lock.'];
    case 'RR-PLUGIN-005': return [404, 'This plugin is no longer on this lock.'];
    case 'RR-PLUGIN-013': return [403, 'Accept the plugin’s permissions in Reach to keep rolling.'];
    case 'RR-PLUGIN-035': return [403, 'This plugin is suspended by the Reach Restraints team.'];
    case 'RR-PLUGIN-038': return [403, 'This plugin is paused while it’s off the catalog.'];
  }
  if (e.status === 429) return [429, 'Reach is busy. Try again in a moment.'];
  return [502, 'Reach didn’t accept the change. Try again.'];
}

// ---- Our session with the widget -------------------------------------------------------------------------------
// The widget gets an encrypted token (AES-256-GCM) holding what the widget-token exchange told us, including the
// Reach session token. It never sees the Reach session itself, and nothing has to be kept in memory.

const key = crypto.createHash('sha256').update(`d20-session:${cfg.secret}`).digest();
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

// ---- Rolls -----------------------------------------------------------------------------------------------------

const dur = s => {
  s = Math.abs(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return [h && `${h}h`, m && `${m}m`].filter(Boolean).join(' ') || `${s}s`;
};

function status(i) {
  const l = state[i];
  const rem = l ? Math.max(0, Math.ceil((l.at + cfg.cooldown * 1000 - Date.now()) / 1000)) : 0;
  return {
    secondsPerPoint: cfg.secondsPerPoint,
    cooldownSeconds: cfg.cooldown,
    cooldownRemaining: rem,
    lastRoll: l ? { roll: l.roll, seconds: l.seconds, at: new Date(l.at).toISOString(), role: l.role || null } : null,
  };
}

const lockInfo = l => l && {
  name: l.name,
  hasSession: !!l.session,
  scheduledEnd: l.session?.scheduledEnd ?? null,
  endHidden: !!l.session && !l.endTimeVisible,
  isFrozen: !!l.session?.isFrozen,
  isTimeUp: !!l.session?.isTimeUp,
  isChaster: !!l.isChasterLock,
};

const getLock = s => reach('GET', `/v1/installations/${s.i}/lock`, { session: s.rs });

const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const fail = (res, e, extra) => { const [code, error, more] = explain(e); send(res, code, { error, ...more, ...extra }); };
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
    catch (e) {
      console.warn(`Widget token exchange failed: ${e.status} ${e.code || ''} ${e.message}`);
      if (e.code === 'RR-PLUGIN-038') return fail(res, e);
      // Reach refused our bot token itself (401 without a plugin error code): a server setup problem, not the viewer's
      if (e.status === 401 && !e.code) return send(res, 502, { error: 'The plugin server can’t sign in to Reach. Its bot token needs replacing.' });
      if (e.code === 'RR-PLUGIN-012') return send(res, 401, { error: 'This link has expired. Reopen the widget from Reach.', reauth: true });
      return send(res, 502, { error: 'Couldn’t reach Reach. Try again in a moment.' });
    }
    if (!ctx.lockId) return send(res, 400, { error: 'D20 Time Roll only works on a lock.' });

    const s = {
      i: ctx.installationId,
      rs: ctx.session.token,
      role: ctx.viewer?.role || null, // WEARER, KEYHOLDER or INSTALLER
      exp: Date.now() + MAX_SESSION_MS,
    };
    const lock = await getLock(s).catch(() => null);
    send(res, 200, { session: seal(s), role: s.role, surface: ctx.surface || null, ...status(s.i), lock: lockInfo(lock) });
  },

  'GET /api/state': async (req, res, s) => {
    let lock;
    try { lock = await getLock(s); } catch (e) { return fail(res, e, status(s.i)); }
    send(res, 200, { role: s.role, ...status(s.i), lock: lockInfo(lock) });
  },

  'POST /api/roll': async (req, res, s) => {
    const i = s.i;
    if (busy.has(i)) return send(res, 429, { error: 'Someone is already rolling.' });
    const st = status(i);
    if (st.cooldownRemaining > 0) return send(res, 429, { error: 'The die was already rolled. Wait for the cooldown.', ...st });
    busy.add(i);
    try {
      // Check first, so a roll of 10 on a lock without a timer doesn't use up the cooldown
      const before = lockInfo(await getLock(s));
      if (!before.hasSession) return send(res, 400, { error: 'The lock has no running session.', lock: before });
      if (before.isChaster) return send(res, 400, { error: 'This lock is controlled by Chaster, so the plugin can’t change its time.', lock: before });

      const roll = crypto.randomInt(1, 21);
      const seconds = (10 - roll) * cfg.secondsPerPoint; // under 10 adds, over 10 removes
      let lock = before;
      if (seconds) lock = lockInfo(await reach('POST', `/v1/installations/${i}/lock/time`, { session: s.rs, body: { seconds, reason: `d20 roll: ${roll}` } }));
      state[i] = { at: Date.now(), roll, seconds, role: s.role };
      save();
      const note = seconds === 0 ? 'no change' : `${seconds > 0 ? '+' : '-'}${dur(seconds)}`;
      reach('POST', `/v1/installations/${i}/lock/log`, { session: s.rs, body: { message: `Rolled ${roll} on a d20: ${note}` } }).catch(() => {});
      send(res, 200, { roll, seconds, role: s.role, ...status(i), lock });
    } catch (e) {
      fail(res, e); // the roll is not counted
    } finally { busy.delete(i); }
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
}).listen(cfg.port, () => {
  console.log(`D20 plugin on :${cfg.port}, Reach API ${cfg.apiBase}`);
  // Say right away in the logs whether the bot token works
  reach('GET', '/v1/plugin').then(
    p => console.log(`Bot token OK: ${p?.name ?? 'plugin'}`),
    e => console.error(`Bot token check failed: ${e.status} ${e.code || ''} ${e.message}. Check PLUGIN_TOKEN.`));
});
