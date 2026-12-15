# D20 Time Roll

The first official Reach Restraints plugin. A lock plugin with a widget: anyone at the lock (the wearer or a
keyholder) rolls a d20. Under 10 adds time, over 10 takes time off, a 10 changes nothing. Each point away from 10
is worth `SECONDS_PER_POINT` (10 minutes by default), and a lock can be rolled once per `COOLDOWN_SECONDS`
(1 hour by default), shared by everyone at that lock.

## Run it

Node 20.6 or newer, no dependencies.

```sh
cp .env.example .env   # fill in PLUGIN_TOKEN and SESSION_SECRET
npm start
```

Open `http://localhost:3000/widget?demo` to preview the widget without Reach.

## How it uses the Reach plugin API

1. The widget loads the Reach widget SDK (`/reach-widget.js`, a copy of `public/plugin-sdk/reach-widget.js` from the
   frontend) and asks Reach for a single-use widget token.
2. `POST /api/session` exchanges it with `POST /v1/widget-tokens/exchange` (bot token). The answer says which
   installation and lock the widget is for, who is looking (`viewer.role`: `WEARER`, `KEYHOLDER` or `INSTALLER`) and
   carries the viewer's Reach session (`rrps_...`).
3. The backend hands the widget an encrypted session (AES-256-GCM, key from `SESSION_SECRET`) that holds the Reach
   session. The browser never sees the bot token or the Reach session.
4. Every call made for the viewer (read the lock, change its time, write the log) sends `X-Reach-Session`, so Reach
   checks that the viewer can still see the lock and the lock's log shows whether the wearer or a keyholder rolled.
5. When Reach ends the session (`401 RR-PLUGIN-028`, after 30 minutes idle or 12 hours), the widget asks for a new
   widget token and retries once, without the person noticing.

Errors from Reach are shown in plain words: removing time when whoever added the plugin neither wears the lock nor holds its keys
(`RR-PLUGIN-016`), Chaster locks (`017`), no end date (`020`), suspended (`035`), unlisted (`038`), permissions not
accepted (`013`). A roll that Reach refuses doesn't count towards the cooldown.

## Registering and publishing

`plugin.json` has the values to register with (Settings > My Plugins, or `POST /v1/Plugins`): category `LOCK`,
scopes `lock:read`, `lock:time`, `lock:log`. For the catalog the widget URL must be an https URL, and the icon can
point at `https://<your host>/icon.svg`. Then submit a version for review.

## Endpoints

| Route | Auth | |
|---|---|---|
| `GET /widget` | none | The widget page |
| `GET /icon.svg` | none | Plugin icon for the catalog |
| `POST /api/session` | widget token in the body | Starts a session |
| `GET /api/state` | session | Lock, cooldown and last roll |
| `POST /api/roll` | session | Rolls and changes the lock's time |
| `POST /api/logout` | session | Ends the Reach session early |
| `GET /healthz` | none | Health check |
