# Security Policy

## Reporting a vulnerability

Please **do not open a public issue** for security vulnerabilities.

Instead, report privately to the repository maintainer by email or by opening a
private vulnerability advisory on GitHub (Security → Report a vulnerability),
or by contacting `hskelp9527-pixel` through GitHub.

Include:

- A short description of the issue and its impact;
- Affected versions;
- Steps to reproduce, if possible;
- Suggested mitigation, if any.

## Scope

This plugin runs with the privileges of the DSH host process. It stores only
the auto-restart preference (`$DSH_HOME/graceful-restart.json`) and never
handles credentials. Still, any remote-method input should be treated as
untrusted: validate lengths and bounds (drain budgets are clamped server-side).
