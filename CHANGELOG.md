# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-08-16

### Added

- Restart continuation: a restart that cuts a turn short (`/restart now`, drain timeout) records those sessions before exiting and queues one "carry on" message into each when the session comes back live, so the user does not have to re-ask. A drained restart records nothing.
- Loop guards for the continuation: the mark is consumed before anything is injected (one shot per restart), marks older than 15 minutes are dropped, and a session is continued at most 3 times in a row.
- `scripts/continuation-test.mjs` covering mark/consume/chain-cap/staleness.

### Fixed

- `setSettings` merges into the store instead of overwriting it, so a settings write cannot drop a pending continuation mark.
- Desktop watchdog doc: count fast failures by process lifetime, not by the port probe — `dsh web` binds the port before loading the plugin tree, so an unbootable profile answered the probe and reset the crash-loop guard forever (seen live: a broken plugin respawned the server every 7 seconds).

## [0.1.0] - 2026-08-16

### Added

- Initial release.
- `/restart` slash command (drain-aware; `/restart now` for immediate).
- `gracefulRestart` RPC surface: `restart`, `status`, `getSettings`, `setSettings`.
- Persistent auto-restart authorization (`$DSH_HOME/graceful-restart.json`).
- Drain logic: waits for all `running` agents to finish before exit; bounded by a configurable timeout (default 10 minutes).
- Host-side `autoRestartIfAuthorized()` for plugin-market-style unattended flows.
- Companion desktop shell watchdog documentation (`docs/desktop-watchdog.md`).
