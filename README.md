# Reach Restraints plugins

Plugins for Reach Restraints, each a zero-dependency Node server:

- `dice-plugin/`: D20 Time Roll (lock plugin)
- `heatmap-plugin/`: Lock Streaks (dashboard plugin)
- `hygiene-buzz-plugin/`: Hygiene Buzz (lock plugin that also goes on the wearer's account, for their toys)

`render.yaml` deploys them to Render's free tier, one web service each.

## Deploy on Render

1. Sign up at https://render.com with GitHub and let Render see this repository.
2. In Render: **New > Blueprint**, pick this repository, and apply `render.yaml`.
3. When asked, paste each plugin's `PLUGIN_TOKEN` (the `rrplug_...` bot token from Reach > Settings > My Plugins).
   `SESSION_SECRET` is generated for you.
4. When the deploys finish, copy each service's address (for example `https://reach-dice-plugin.onrender.com`).
   Check it works: `https://<address>/healthz` answers `{"ok":true}` and `https://<address>/widget?demo` shows the widget.
5. In Reach, set each plugin's widget URL to `https://<address>/widget` and its icon URL to `https://<address>/icon.svg`.
   If Render gave a different address than the one in `plugin.json`, update `plugin.json` too.

Every push to `main` redeploys.

## Free tier limits

- A service sleeps after 15 minutes without requests. The first request after that takes up to about a minute,
  so the first widget load can be slow.
- The disk is wiped on every restart, redeploy and sleep. `state.json` goes with it:
  - Dice: roll cooldowns reset, so a lock can roll again early.
  - Lock Streaks: nothing is lost while Reach serves lock history to plugins (history mode). Only in the
    tracking-mode fallback would its self-recorded sessions be lost, and its 5-minute check stops while it sleeps.

## Run locally

```
cd dice-plugin   # or heatmap-plugin
cp .env.example .env   # fill in PLUGIN_TOKEN and SESSION_SECRET
npm start
```
