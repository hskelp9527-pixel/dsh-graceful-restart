# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-08-16

### Added

- Initial release.
- `/restart` slash command (drain-aware; `/restart now` for immediate).
- `gracefulRestart` RPC surface: `restart`, `status`, `getSettings`, `setSettings`.
- Persistent auto-restart authorization (`$DSH_HOME/graceful-restart.json`).
- Drain logic: waits for all `running` agents to finish before exit; bounded by a configurable timeout (default 10 minutes).
- Host-side `autoRestartIfAuthorized()` for plugin-market-style unattended flows.
- Companion desktop shell watchdog documentation (`docs/desktop-watchdog.md`).
