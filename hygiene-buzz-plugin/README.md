# Hygiene Buzz

A Reach Restraints plugin. Its widget on a lock picks a vibration pattern and starts a hygiene unlock. While a
hygiene unlock runs on that lock, the wearer's Intiface toys buzz with the pattern, and they stop when it ends.

## How it is added

Reach does not let a plugin on a lock reach devices, because a lock has a wearer and a keyholder. So the plugin
is added in two places, and this server pairs them:

1. **On the lock** (`lock:read`, `lock:hygiene`): shows the widget with the pattern picker and the start button.
2. **On the wearer's own account** (`device:read`, `device:control`): lets the server reach the wearer's toys.

The toys are found through the account installation of the lock's wearer, or else an account installation the
lock installation is attached to. Toys can only be driven while the wearer has Reach open, Intiface Central
connected there, and plugin control switched on (Settings > Device control).

## Patterns

Steady, Pulse, Wave, Climb and Random, each with a strength (5 to 100%) and a speed (one cycle in 12, 6 or 3
seconds). The pattern is chosen in the widget before starting; changing it during a hygiene unlock takes effect
at once. **Preview** plays it for six seconds.

## What the server does

- `POST /api/start` calls `POST /v1/installations/{id}/lock/hygiene` and starts a runner for the lock.
- A runner sends `vibrate` once a second per toy (slower with more toys, to stay inside Reach's 120 calls a
  minute), checks the lock every 6 seconds and stops the toys when `hygieneUnlockActive` turns false. Every
  command carries a short duration, so a toy stops by itself if the server goes away.
- A watcher checks the plugin's locks every `WATCH_SECONDS`, so a hygiene unlock started in the Reach app buzzes
  too. On Render's free tier the server sleeps after 15 minutes without requests, so this only works while a
  widget was open recently; a hygiene unlock started from the widget always works.

## Register in Reach

Settings > Developer > My Plugins > Create Plugin, with the values in `plugin.json`: tick **Lock** and
**Widget**, and the permissions `lock:read`, `lock:hygiene`, `device:read`, `device:control`.

## Run locally

```
cp .env.example .env   # fill in PLUGIN_TOKEN and SESSION_SECRET
npm start
```

`http://localhost:3000/widget?demo` shows the widget without Reach.
