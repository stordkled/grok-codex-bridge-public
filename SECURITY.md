# Security Policy

## Scope & Threat Model

`grok-codex-bridge` is a **single-user local Windows automation bridge**. It is not a multi-tenant server and does not expose public HTTP endpoints.

Key security invariants:

- **Owner-only execution configuration**: `checks`, `checkProfiles`, `prepare`, `deploy`, `publish`, and `runtimeAccess` are configured exclusively by the machine owner in `bridge.config.json`. Submitted plan JSON cannot inject arbitrary check commands or widen `runtimeAccess`.
- **Credential isolation**: Provider API keys and DSH owner credentials are read only inside the Bridge daemon or its private per-attempt `MeteredGateway`. Worker processes receive only an allowlisted environment and short-lived per-attempt gateway tokens, and temporary runtime directories are removed when sessions close.
- **Secret redaction & publish guards**: `.env*` (excluding `.example`/`.sample`/`.template`), `.ssh/`, `.aws/`, private keys (`*.pem`, `*.key`, `id_*`), and credential files are blocked from commits, worktree sealing, and runtime access.
- **Local IPC & Webhook transport**: Daemon IPC uses a per-home named pipe/socket with timing-safe bearer token authentication. Remote webhook URLs must use `https://` (`http://` is permitted only for loopback hosts) with redirects disabled.

## Reporting a Vulnerability

If you discover a security vulnerability, please avoid opening a public issue with exploit details. Instead, report it privately via GitHub Security Advisories on this repository.
