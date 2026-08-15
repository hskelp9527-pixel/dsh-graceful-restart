# Contributing

Thanks for your interest in `dsh-graceful-restart`!

## Development setup

- This is a host-only DSH plugin; there is no build step.
- Edit `lib/index.js`, then run `node --check lib/index.js`.
- To try it locally, keep the repo inside your DSH `local-plugins` directory (or
  install it with `dsh plugin --profile web add <path-or-github>`), add the loader
  row to `cordis.patch.yml`, and restart `dsh web` once.

## Pull requests

1. Keep changes focused and explain the motivation in the PR description.
2. Update `README.md` / `README.en.md` if user-facing behavior changes.
3. Add a `CHANGELOG.md` entry under `[Unreleased]` (or a new version heading).
4. Run `node --check` on changed files.
5. Mention tested DSH version(s) if relevant.

## Remote method contract

`gracefulRestart/*` methods go through DSH's Typert SRC gateway. Keep every
remote method as **flat named parameters** — no destructuring, no default
values, no rest parameters — because the gateway maps the RPC `args` object's
fields to method parameters by name.

## Security

Please do not include credentials, tokens, or personal paths in issues or PRs.
See [SECURITY.md](./SECURITY.md) for reporting vulnerabilities.
