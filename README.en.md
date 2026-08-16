# dsh-graceful-restart

A **graceful restart** plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH): after installing/updating/toggling plugins, you no longer need to manually close the desktop app and reopen it. The service flushes sessions, waits for parallel conversations to finish their in-flight turns, exits cleanly, and is revived automatically by the desktop shell watchdog with an auto-refreshing page.

[中文](./README.md)

## Problem

DSH Web is a single-process, multi-session architecture. Updating plugins (especially `dsh plugin add/update`, which rewrites the profile's `node_modules`) requires a full process restart **by design** for framework-level changes. This causes:

- The web page suddenly disconnects and you must reopen the desktop app manually;
- In-flight turns in other parallel conversations are killed;
- After reopening you land in a fresh conversation and have to find the old session.

This plugin turns restart from a manual, destructive operation into an **automatic, drain-aware, authorizable** flow.

## Features

- **`/restart` command**: by default waits until every conversation finishes its in-flight turn (drain), then exits gracefully; `/restart now` restarts immediately.
- **`gracefulRestart` RPC**: `restart` / `status` / `getSettings` / `setSettings`, callable from any client or host plugin.
- **Auto-restart authorization**: grant once (persisted to `$DSH_HOME/graceful-restart.json`); subsequent install/uninstall/toggle operations queue an automatic restart with zero clicks — even if the settings tab is already closed (host-side direct service call).
- **Drain protection**: polls `ctx.agents` until no session is `running`; sessions waiting for user approval/questions count as idle and are never delayed. Default budget is 10 minutes, with a bounded fallback.
- **Restart continuation**: a restart that really does cut a turn short (`/restart now`, drain timeout) records those sessions before exiting; once they come back live, each is handed one "carry on from where you stopped" message, so nobody has to re-ask. A drained restart records nothing — it interrupted nothing.
- **Desktop watchdog companion**: DSH desktop shell (`desktop/main.js`) auto-revives dead servers, 3-second heartbeat, page auto-reload, and crash-loop protection (see [docs/desktop-watchdog.md](./docs/desktop-watchdog.md)).

## Install

```bash
# 1. Install from GitHub into the current web profile
dsh plugin --profile web add github:hskelp9527-pixel/dsh-graceful-restart

# 2. Add the loader row to cordis.patch.yml if the installer did not write it
#    Append to ~/.dsh/profiles/web/cordis.patch.yml:
#
#     - insert:
#         - id: graceful-restart
#           name: 'dsh-graceful-restart'

# 3. Restart dsh web once so the plugin takes effect
```

> It is recommended to also enable the desktop shell watchdog (`desktop/main.js` patch); otherwise the process still exits without being revived automatically. See [docs/desktop-watchdog.md](./docs/desktop-watchdog.md).

## Usage

### Commands

| Command | Behavior |
| --- | --- |
| `/restart` | Queue: wait for other conversations to finish their in-flight turns, then restart gracefully (default 10-minute budget) |
| `/restart now` | Restart immediately (still flushes sessions and tears down the plugin tree) |

### Auto-restart authorization

Open the toggle **"Auto-restart after install / uninstall / toggle"** in Settings → Plugins → Plugin Market:

- When on, plugin-market operations automatically queue a draining restart; no clicks needed;
- The authorization persists in `~/.dsh/graceful-restart.json`;
- Hover the toggle for full details.

### RPC

| Method | Args | Description |
| --- | --- | --- |
| `gracefulRestart/restart` | `{ drain?, drainTimeoutMs?, delayMs? }` | Queue or immediate restart |
| `gracefulRestart/status` | - | Pending restart state, running-session count, remaining budget |
| `gracefulRestart/getSettings` | - | Read authorization and drain budget |
| `gracefulRestart/setSettings` | `{ autoRestart, drainTimeoutMs }` | Write authorization and drain budget |

RPC uses the standard DSH channel: `POST /api/gracefulRestart/<method>`, with `args` object fields mapped by name to the method parameters.

## How it works

1. Triggers: `/restart` command, client RPC, or a host plugin (e.g. plugin-market) calling `autoRestartIfAuthorized()`.
2. **Drain**: while any agent in `ctx.agents.list()` has `status === "running"`, poll every second; a turn ending is a durable checkpoint, so the exit point never cuts an in-flight step.
3. **Graceful exit**: call the launcher's `ctx.appExit(code)` (bounded shutdown: flush sessions, tear down the plugin tree, reclaim MCP children), then the process exits.
4. **Supervisor revives**: the desktop watchdog detects the death, restarts the server, and reloads the page; sessions remain fully persisted in `~/.dsh/sessions/<workspace>/<id>/session.jsonl.zstd` and can be resumed from the sidebar.
5. **Continuation**: sessions still `running` at exit are written to `graceful-restart.json`; the new process reads them and **clears the file first** (one continuation per restart — a crash midway can never replay it), then watches `agent/created` and calls `agent.followup()` as each session comes back live. Three guards keep it from looping: one-shot consumption, a 15-minute freshness window, and at most 3 consecutive continuations per session.

## Development

```bash
# Syntax check
node --check lib/index.js

# Continuation self-check (mark, one-shot consume, chain cap, staleness)
node scripts/continuation-test.mjs

# Local iteration
# Edit the source and restart dsh web to apply (host-only plugin, no build step)
```

Host-only implementation, no build step. Layout:

```
dsh-graceful-restart/
├── package.json
├── lib/
│   └── index.js        # Host side: command + RPC + drain + auth store + continuation
├── scripts/
│   └── continuation-test.mjs # Continuation self-check
├── docs/
│   └── desktop-watchdog.md   # Desktop shell watchdog patch notes
├── README.md / README.en.md
├── CHANGELOG.md
├── LICENSE
└── CONTRIBUTING.md / SECURITY.md
```

## License

[MIT](./LICENSE)
