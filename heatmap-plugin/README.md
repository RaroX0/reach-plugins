# Lock Streaks

A Reach Restraints dashboard plugin: a GitHub-style calendar of how long you were locked each day over the past
year, with your current streak, longest streak, longest single lock and total locked time. Hover or tap a day
(or focus the calendar and use the arrow keys) to see how long you were locked that day.

Days follow the viewer's own time zone. Time on locks that overlap counts once. A day counts towards a streak from
one minute locked; the colour steps are under 4h, 4–12h, 12–20h and 20h or more. Test locks are left out unless
`INCLUDE_TEST_LOCKS=true`.

## Run it

Node 20.6 or newer, no dependencies.

```sh
cp .env.example .env   # fill in PLUGIN_TOKEN and SESSION_SECRET
npm start
```

Open `http://localhost:3001/widget?demo` to preview the widget with made-up locks since 2024, without Reach. (Port 3001, so
it runs next to the D20 plugin on 3000.)

## Where the history comes from

Reach keeps every lock session, but the plugin API only shows dashboard plugins the sessions running **now**
(`GET /v1/installations/{id}/user/locks`). [BACKEND.md](BACKEND.md) proposes the one endpoint that closes the gap,
`GET /v1/installations/{id}/user/lock-sessions`, with the code for it.

- **History mode** (Reach has the endpoint): the calendar is filled from Reach's own records back to `HISTORY_SINCE`
  (default `2024-01-01`), including locks that were deleted since. Chips above the calendar switch between the past
  year and each calendar year with data; streaks, the longest lock and the "All time" total count everything.
- **Tracking mode** (fallback, when Reach doesn't answer the endpoint): the plugin records each session it sees through `/user/locks`, whenever the widget is
  open and every `POLL_MINUTES` in the background for every dashboard it's on, and keeps them in `state.json`.
  A session that disappears is taken to have ended when it was last seen. The lock that's running when the plugin
  is added counts from its real start; earlier days show as "not tracked yet".

The server tries history mode first and falls back to tracking by itself, so nothing changes in the plugin when the
endpoint ships.

## How it uses the Reach plugin API

Same pattern as the D20 plugin:

1. The widget loads the Reach widget SDK (`/reach-widget.js`, a copy of `public/plugin-sdk/reach-widget.js` from the
   frontend) and asks Reach for a single-use widget token.
2. `POST /api/session` exchanges it with `POST /v1/widget-tokens/exchange` (bot token) and checks that it's a
   dashboard installation. The answer carries the viewer's Reach session (`rrps_...`).
3. The backend hands the widget an encrypted session (AES-256-GCM, key from `SESSION_SECRET`) that holds the Reach
   session. The browser never sees the bot token or the Reach session.
4. Calls made for the viewer send `X-Reach-Session`. Background tracking calls go without it.
5. When Reach ends the session (`401 RR-PLUGIN-028`), the widget asks for a new widget token and retries once.

Errors from Reach are shown in plain words: not a dashboard installation (`RR-PLUGIN-015`), removed (`005`),
permissions not accepted (`013`), account not set up (`022`), suspended (`035`), unlisted (`038`).

## Registering and publishing

`plugin.json` has the values to register with (Settings > My Plugins, or `POST /v1/Plugins`): category
`DASHBOARD`, scope `user:read`. For the catalog the widget URL must be an https URL, and the icon can point at
`https://<your host>/icon.svg`. Then submit a version for review.

## Endpoints

| Route | Auth | |
|---|---|---|
| `GET /widget` | none | The widget page |
| `GET /icon.svg` | none | Plugin icon for the catalog |
| `POST /api/session` | widget token in the body | Starts a session, answers with the history |
| `GET /api/history` | session | Sessions for the calendar: `{ mode, trackingSince, sessions: [{ lock, start, end }] }` |
| `POST /api/logout` | session | Ends the Reach session early |
| `GET /healthz` | none | Health check |
