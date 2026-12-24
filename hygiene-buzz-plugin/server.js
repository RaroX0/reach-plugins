'use strict';
// Hygiene Buzz: a Reach Restraints plugin. The widget on a lock picks a vibration pattern and starts a hygiene
// unlock; while a hygiene unlock runs on that lock, this server drives the wearer's Intiface vibrators with it.
// Zero-dependency backend (Node 20+).
// Run: npm start   (reads .env)   or   PLUGIN_TOKEN=rrplug_... SESSION_SECRET=... node server.js
//
// The plugin is added to the lock only. Through that one installation it reads the lock, starts the hygiene unlock
// and drives the devices of the lock's wearer (device:read, device:control reach the wearer on a lock installation).
// A Reach server from before that change answers RR-PLUGIN-015 for devices on a lock; then this server falls back
// to an installation on the wearer's own dashboard, if there is one.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const cfg = {
  port: +process.env.PORT || 3000,
  apiBase: (process.env.REACH_API_BASE || 'https://plugins.rayoflight.dev').replace(/\/$/, ''),
  botToken: process.env.PLUGIN_TOKEN,
  secret: process.env.SESSION_SECRET,
  watchSeconds: +process.env.WATCH_SECONDS || 20, // how often idle locks are checked for a hygiene unlock started in the app
  stateFile: process.env.STATE_FILE || path.join(__dirname, 'state.json'),
};
if (!cfg.botToken) { console.error('PLUGIN_TOKEN is required'); process.exit(1); }
if (!cfg.secret) {
  console.warn('SESSION_SECRET is not set; using a random one for this run');
  cfg.secret = crypto.randomBytes(32).toString('hex');
}

// ---- Patterns --------------------------------------------------------------------------------------------------

const TYPES = ['constant', 'pulse', 'wave', 'ramp', 'random'];
const PERIOD = { slow: 12, medium: 6, fast: 3 }; // seconds for one cycle
const DEFAULT_PATTERN = { type: 'pulse', intensity: 60, speed: 'medium' };

/** Cleans a pattern sent by the widget; null when it is not one. */
function parsePattern(p) {
  if (!p || typeof p !== 'object' || !TYPES.includes(p.type) || !(p.speed in PERIOD)) return null;
  const intensity = Math.round(+p.intensity);
  if (!(intensity >= 1 && intensity <= 100)) return null;
  return { type: p.type, intensity, speed: p.speed };
}

/** Intensity (0 to 100) of a pattern `t` seconds after it started. The widget draws the same curves. */
function levelAt(p, t) {
  const period = PERIOD[p.speed], x = (t % period) / period, max = p.intensity;
  switch (p.type) {
    case 'constant': return max;
    case 'pulse': return x < 0.5 ? max : 0;
    case 'wave': return Math.round(max * (0.5 - 0.5 * Math.cos(2 * Math.PI * x)));
    case 'ramp': return Math.max(1, Math.round(max * x));
    case 'random': { // a new level every third of a cycle, the same for everyone watching
      const step = Math.floor(t / (period / 3));
      const r = Math.abs(Math.sin(step * 12.9898) * 43758.5453) % 1;
      return Math.round(max * (0.2 + 0.8 * r));
    }
  }
  return 0;
}

// ---- State -----------------------------------------------------------------------------------------------------

// Pattern chosen per lock installation. Survives restarts where the disk does (not on Render's free tier, where a
// lock simply falls back to the default pattern until someone picks one again).
let state = {}; // lock installationId -> { pattern }
try { state = JSON.parse(fs.readFileSync(cfg.stateFile, 'utf8')); } catch {}
const save = () => fs.writeFile(cfg.stateFile, JSON.stringify(state), () => {});
const patternOf = i => parsePattern(state[i]?.pattern) || DEFAULT_PATTERN;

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
    case 'RR-PLUGIN-017': return [400, 'This lock is controlled by Chaster, so the plugin can’t start a hygiene unlock on it.'];
    case 'RR-SESSION-003': return [400, 'The lock has no running session.'];
    case 'RR-HYGIENE-001': return [400, 'Hygiene unlocks are not enabled on this lock.'];
    case 'RR-HYGIENE-002': return [409, 'It is not time for the next hygiene unlock yet.'];
    case 'RR-HYGIENE-003': return [409, 'A hygiene unlock is already running.'];
    case 'RR-PLUGIN-014': return [403, 'Whoever added this plugin no longer has access to the lock.'];
    case 'RR-PLUGIN-005': return [404, 'This plugin is no longer on this lock.'];
    case 'RR-PLUGIN-013': return [403, 'Accept the plugin’s permissions in Reach to keep using it.'];
    case 'RR-PLUGIN-023': return [409, 'Your toys can’t be reached. Keep Reach open with Intiface Central connected and plugin control switched on.'];
    case 'RR-PLUGIN-024': return [409, 'A remote session is driving the toys right now.'];
    case 'RR-PLUGIN-035': return [403, 'This plugin is suspended by the Reach Restraints team.'];
    case 'RR-PLUGIN-038': return [403, 'This plugin is paused while it’s off the catalog.'];
  }
  if (e.status === 401 && !e.code) return [502, 'The plugin server can’t sign in to Reach. Its bot token needs replacing.'];
  if (e.status === 429) return [429, 'Reach is busy. Try again in a moment.'];
  return [502, 'Reach didn’t accept that. Try again.'];
}

// ---- Installations: which one reaches the toys --------------------------------------------------------------------

let installs = { at: 0, items: [] };

async function listInstallations(maxAgeMs = 30e3) {
  if (Date.now() - installs.at < maxAgeMs) return installs.items;
  const items = [];
  for (let page = 1; page <= 20; page++) {
    const r = await reach('GET', `/v1/installations?page=${page}&pageSize=500`);
    items.push(...(r.items || []));
    if (items.length >= (r.total || 0) || !(r.items || []).length) break;
  }
  installs = { at: Date.now(), items };
  return items;
}

const usable = i => !i.disabledReason && !i.pluginSuspended;
const isAccount = i => !i.lockId && !i.routineId;

/** Only for a Reach server that refuses devices on a lock: the wearer's dashboard installation, or null. */
async function dashboardInstallation(lockInstallationId, wearerId) {
  const accounts = (await listInstallations()).filter(i => isAccount(i) && usable(i) && (i.scopes || []).includes('device:control'));
  return accounts.find(i => wearerId && i.installedBy === wearerId)
    || accounts.find(i => (i.linkedInstallationIds || []).includes(lockInstallationId))
    || null;
}

let lockDevicesRefused = false; // set once Reach answers RR-PLUGIN-015 for devices on a lock

/** The wearer's vibrators for a lock installation, as { via, connected, busy, devices }; via is the installation to command. */
async function lockVibrators(lockInstallationId, wearerId) {
  if (!lockDevicesRefused) {
    try { return { via: lockInstallationId, ...await vibrators(lockInstallationId) }; }
    catch (e) { if (e.code !== 'RR-PLUGIN-015') throw e; lockDevicesRefused = true; }
  }
  const dash = await dashboardInstallation(lockInstallationId, wearerId);
  if (!dash) return { via: null, connected: false, busy: false, devices: [] };
  return { via: dash.id, ...await vibrators(dash.id) };
}

/** Vibrators an installation reaches, as { connected, busy, devices: [{ index, name }] }. */
async function vibrators(installationId) {
  const d = await reach('GET', `/v1/installations/${installationId}/devices`);
  return {
    connected: !!d.connected,
    busy: !!d.busy,
    devices: (d.devices || []).filter(x => (x.features || []).some(f => f.kind === 'vibrate')).map(x => ({ index: x.index, name: x.name })),
  };
}

// ---- Runners: one per lock with a hygiene unlock running ---------------------------------------------------------
// Reach allows 120 calls a minute per plugin, so vibrate commands are spread over that budget: one command per
// device per tick, and ticks slow down as more devices are driven at once. Every command carries a duration a
// little longer than a tick, so a toy stops by itself if this server or the hygiene unlock goes away.

const runners = new Map(); // lock installationId -> runner
const LOCK_POLL_MS = 6e3, DEVICE_POLL_MS = 15e3;
let drivenDevices = 0;

const tickMs = () => Math.max(1000, drivenDevices * 1000);

function startRunner(i, { wearerId, until } = {}) {
  let r = runners.get(i);
  if (r) { if (until) r.until = until; return r; }
  r = {
    i, wearerId, until: until || null, // `until`: a preview ends by itself; null: runs while the hygiene unlock does
    started: Date.now(), lockAt: Date.now(), devAt: 0, account: null, devs: [], last: new Map(),
    status: 'starting', timer: null, stopped: false,
  };
  runners.set(i, r);
  console.log(`[${i}] vibration started${until ? ' (preview)' : ''}`);
  const loop = async () => {
    if (r.stopped) return;
    try { await tick(r); } catch (e) { console.error(`[${i}] tick failed:`, e.code || e.status || '', e.message); }
    if (!r.stopped) r.timer = setTimeout(loop, r.status === 'vibrating' ? tickMs() : 3000);
  };
  loop();
  return r;
}

async function stopRunner(r, why) {
  if (r.stopped) return;
  r.stopped = true;
  clearTimeout(r.timer);
  runners.delete(r.i);
  drivenDevices -= r.devs.length;
  console.log(`[${r.i}] vibration stopped: ${why}`);
  if (r.account) {
    await Promise.all(r.devs.map(d => reach('POST', `/v1/installations/${r.account}/devices/${d.index}/stop`).catch(() => {})));
  }
}

async function tick(r) {
  const now = Date.now();
  if (r.until) {
    if (now >= r.until) return stopRunner(r, 'preview over');
  } else if (now - r.lockAt >= LOCK_POLL_MS) {
    r.lockAt = now;
    let lock;
    try { lock = await reach('GET', `/v1/installations/${r.i}/lock`); }
    catch (e) { if (e.status === 403 || e.status === 404) return stopRunner(r, `lock unreachable (${e.code || e.status})`); throw e; }
    r.wearerId = lock.userId;
    if (!lock.hygieneUnlockActive) return stopRunner(r, 'hygiene unlock ended');
  }

  if (now - r.devAt >= DEVICE_POLL_MS || (!r.devs.length && now - r.devAt >= 5000)) {
    r.devAt = now;
    let v = { via: null, connected: false, busy: false, devices: [] };
    v = await lockVibrators(r.i, r.wearerId).catch(() => v);
    r.account = v.via;
    drivenDevices += v.devices.length - r.devs.length;
    r.devs = v.devices;
    r.status = !r.account ? 'no-account' : !v.connected ? 'unreachable' : v.busy ? 'busy' : !v.devices.length ? 'no-toy' : 'vibrating';
  }
  if (r.status !== 'vibrating') return;

  const level = levelAt(patternOf(r.i), (now - r.started) / 1000);
  const durationMs = Math.min(60000, Math.max(100, Math.round(tickMs() * 2.5)));
  await Promise.all(r.devs.map(async d => {
    // A level that stays the same is sent with a longer duration and only repeated before the toy's own timer runs out
    const last = r.last.get(d.index);
    const steady = last?.level === level;
    if (steady && (level === 0 || now - last.at < last.durationMs - tickMs() * 1.5)) return;
    const ms = steady ? 10000 : durationMs;
    try {
      if (level > 0) await reach('POST', `/v1/installations/${r.account}/devices/${d.index}/vibrate`, { body: { intensity: level, durationMs: ms } });
      else await reach('POST', `/v1/installations/${r.account}/devices/${d.index}/stop`);
      r.last.set(d.index, { level, at: now, durationMs: ms });
    } catch (e) {
      r.last.delete(d.index);
      if (['RR-PLUGIN-023', 'RR-PLUGIN-024', 'RR-PLUGIN-025'].includes(e.code) || e.status === 429) r.devAt = 0; // look again on the next tick
      else throw e;
    }
  }));
}

// A hygiene unlock started in the Reach app itself (not from the widget) is noticed here, while this server is awake.
async function watch() {
  try {
    const locks = (await listInstallations(60e3)).filter(i => i.lockId && usable(i) && (i.scopes || []).includes('lock:read'));
    // Stay well inside the rate limit: at most 30 lock checks a minute, in turns
    const max = Math.max(1, Math.floor(30 * cfg.watchSeconds / 60));
    watch.offset = (watch.offset || 0) % Math.max(1, locks.length);
    const turn = locks.slice(watch.offset, watch.offset + max);
    watch.offset += max;
    for (const inst of turn) {
      if (runners.has(inst.id)) continue;
      const lock = await reach('GET', `/v1/installations/${inst.id}/lock`).catch(() => null);
      if (lock?.hygieneUnlockActive) startRunner(inst.id, { wearerId: lock.userId });
    }
  } catch (e) { console.error('watch failed:', e.code || e.status || '', e.message); }
}
setInterval(watch, cfg.watchSeconds * 1000).unref();
setTimeout(watch, 2000).unref();

// ---- Our session with the widget -------------------------------------------------------------------------------
// The widget gets an encrypted token (AES-256-GCM) holding what the widget-token exchange told us, including the
// Reach session token. It never sees the Reach session itself, and nothing has to be kept in memory.

const key = crypto.createHash('sha256').update(`hygiene-buzz-session:${cfg.secret}`).digest();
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

// ---- Widget API ------------------------------------------------------------------------------------------------

const lockInfo = l => l && {
  name: l.name,
  hasSession: !!l.session,
  isChaster: !!l.isChasterLock,
  hygieneEnabled: !!l.hygieneUnlockEnabled,
  hygieneActive: !!l.hygieneUnlockActive,
  nextHygieneAt: l.nextHygieneUnlockAt ?? null,
  hygieneSeconds: l.hygieneUnlockDurationSeconds ?? null,
};

/** Where the toys stand for a lock installation: what the widget shows under the pattern. */
async function toyStatus(lockInstallationId, wearerId, fresh) {
  try {
    const v = await lockVibrators(lockInstallationId, wearerId);
    if (!v.via) return { status: 'no-account', devices: [] };
    return { status: !v.connected ? 'unreachable' : v.busy ? 'busy' : !v.devices.length ? 'no-toy' : 'ready', devices: v.devices.map(d => d.name) };
  } catch (e) { return { status: e.code === 'RR-PLUGIN-013' ? 'no-consent' : 'unknown', devices: [] }; }
}

/** Everything the lock widget shows. */
async function lockState(s, { fresh } = {}) {
  const lock = await reach('GET', `/v1/installations/${s.i}/lock`, { session: s.rs });
  // Someone may have started the hygiene unlock in the app: begin right away instead of waiting for the watcher
  if (lock.hygieneUnlockActive && !runners.has(s.i)) startRunner(s.i, { wearerId: lock.userId });
  const r = runners.get(s.i);
  return {
    role: s.role,
    lock: lockInfo(lock),
    pattern: patternOf(s.i),
    // While vibrating, the runner already knows the toys; no need to ask Reach again
    toys: r?.status === 'vibrating' ? { status: 'ready', devices: r.devs.map(d => d.name) } : await toyStatus(s.i, lock.userId, fresh),
    vibrating: !!r && r.status === 'vibrating',
    preview: !!r?.until,
  };
}

/** What an account (dashboard) tile shows: only whether the toys can be reached. */
async function accountState(s) {
  try {
    const v = await vibrators(s.i);
    return { role: s.role, account: true, toys: { status: !v.connected ? 'unreachable' : v.busy ? 'busy' : !v.devices.length ? 'no-toy' : 'ready', devices: v.devices.map(d => d.name) } };
  } catch (e) {
    if (e.code === 'RR-PLUGIN-028') throw e;
    return { role: s.role, account: true, toys: { status: e.code === 'RR-PLUGIN-013' ? 'no-consent' : 'unknown', devices: [] } };
  }
}

// The dashboard tile's "Test buzz": six seconds of a pattern on the viewer's own toys, no lock involved
const accountPreviews = new Set();
async function previewAccount(res, s, pattern) {
  if (accountPreviews.has(s.i)) return send(res, 200, { preview: true });
  let v;
  try { v = await vibrators(s.i); } catch (e) { return fail(res, e); }
  const status = !v.connected ? 'unreachable' : v.busy ? 'busy' : !v.devices.length ? 'no-toy' : 'ready';
  const toys = { status, devices: v.devices.map(d => d.name) };
  if (status !== 'ready') return send(res, 409, { error: 'No toy to test on.', toys });
  accountPreviews.add(s.i);
  send(res, 200, { preview: true, toys });
  const started = Date.now();
  try {
    while (Date.now() - started < 6000) {
      const level = levelAt(pattern, (Date.now() - started) / 1000);
      await Promise.all(v.devices.map(d => level > 0
        ? reach('POST', `/v1/installations/${s.i}/devices/${d.index}/vibrate`, { body: { intensity: level, durationMs: 2500 } })
        : reach('POST', `/v1/installations/${s.i}/devices/${d.index}/stop`)));
      await new Promise(r => setTimeout(r, 1000));
    }
  } catch (e) { console.error(`[${s.i}] test buzz failed:`, e.code || e.status || '', e.message); }
  finally {
    accountPreviews.delete(s.i);
    await Promise.all(v.devices.map(d => reach('POST', `/v1/installations/${s.i}/devices/${d.index}/stop`).catch(() => {})));
  }
}

const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const fail = (res, e, extra) => { const [code, error, more] = explain(e); send(res, code, { error, ...more, ...extra }); };
const readBody = req => new Promise((ok, no) => {
  let d = '';
  req.on('data', c => { d += c; if (d.length > 1e5) { no(new Error('too large')); req.destroy(); } });
  req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch { no(new Error('bad json')); } });
});
const lockOnly = (res, s) => s.lock || (send(res, 400, { error: 'Open Hygiene Buzz on a lock to do that.' }), false);

const routes = {
  // Exchange the widget's single-use widget token for the viewer's Reach session, and hand the widget our own session
  'POST /api/session': async (req, res) => {
    const { token } = await readBody(req);
    if (!token || typeof token !== 'string') return send(res, 400, { error: 'Missing token.' });
    let ctx;
    try { ctx = await reach('POST', '/v1/widget-tokens/exchange', { body: { token } }); }
    catch (e) {
      if (e.code === 'RR-PLUGIN-012') return send(res, 401, { error: 'This link has expired. Reopen the widget from Reach.' });
      return fail(res, e);
    }
    if (ctx.routineId) return send(res, 400, { error: 'Hygiene Buzz works on a lock, not on a routine.' });
    const s = {
      i: ctx.installationId,
      lock: !!ctx.lockId,
      rs: ctx.session.token,
      role: ctx.viewer?.role || null, // WEARER, KEYHOLDER or INSTALLER
      exp: Date.now() + MAX_SESSION_MS,
    };
    installs.at = 0; // a widget that just opened may belong to an installation added a moment ago
    try { send(res, 200, { session: seal(s), ...(s.lock ? await lockState(s, { fresh: true }) : await accountState(s)) }); }
    catch (e) { fail(res, e); }
  },

  'GET /api/state': async (req, res, s) => {
    try { send(res, 200, s.lock ? await lockState(s) : await accountState(s)); } catch (e) { fail(res, e); }
  },

  // Choose the pattern. Takes effect at once, also on a hygiene unlock that is already running.
  'POST /api/pattern': async (req, res, s) => {
    if (!lockOnly(res, s)) return;
    const pattern = parsePattern((await readBody(req)).pattern);
    if (!pattern) return send(res, 400, { error: 'That is not a pattern.' });
    state[s.i] = { ...state[s.i], pattern };
    save();
    send(res, 200, { pattern });
  },

  // Feel the chosen pattern for a few seconds before starting
  'POST /api/preview': async (req, res, s) => {
    const pattern = parsePattern((await readBody(req)).pattern);
    if (!s.lock) return previewAccount(res, s, pattern || DEFAULT_PATTERN);
    if (pattern) { state[s.i] = { ...state[s.i], pattern }; save(); }
    try {
      const lock = await reach('GET', `/v1/installations/${s.i}/lock`, { session: s.rs });
      const toys = await toyStatus(s.i, lock.userId, true);
      if (toys.status !== 'ready') return send(res, 409, { error: 'No toy to preview on.', toys });
      if (!runners.has(s.i)) startRunner(s.i, { wearerId: lock.userId, until: Date.now() + 6000 });
      send(res, 200, { preview: true, toys });
    } catch (e) { fail(res, e); }
  },

  // Start the hygiene unlock with the chosen pattern
  'POST /api/start': async (req, res, s) => {
    if (!lockOnly(res, s)) return;
    const pattern = parsePattern((await readBody(req)).pattern);
    if (pattern) { state[s.i] = { ...state[s.i], pattern }; save(); }
    try {
      const lock = await reach('POST', `/v1/installations/${s.i}/lock/hygiene`, { session: s.rs });
      const preview = runners.get(s.i);
      if (preview?.until) await stopRunner(preview, 'hygiene unlock starts');
      startRunner(s.i, { wearerId: lock.userId });
      send(res, 200, { ...(await lockState(s)), lock: { ...lockInfo(lock), hygieneActive: true } });
    } catch (e) { fail(res, e); }
  },

  // The widget closes: end the Reach session early. Vibration carries on; it follows the lock, not the widget.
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
  if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true, running: runners.size });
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
}).listen(cfg.port, () => console.log(`Hygiene Buzz plugin on :${cfg.port}, Reach API ${cfg.apiBase}`));
