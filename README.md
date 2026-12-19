# MeowDeploy

MeowDeploy is a self-hosted application deployment platform for Linux VPS hosts that runs without `sudo`, `root`, or Docker. It bundles an HTTP API, a web dashboard, a CLI, a user-space process supervisor, a build/deployment engine with atomic symlink promotion and rollback, a user-space reverse proxy, Git webhook automation, scheduled jobs, `/proc` monitoring, verified backups, and signed release updates.

## Requirements

- Linux (`x86_64` or `aarch64`)
- Node.js `>= 22` with built-in `node:sqlite`
- Standard tools: `tar`, `gzip`, `sha256sum` (`git` for Git deployments; `xz` if downloading `.tar.xz` Node runtimes)
- Writable user-owned directory (default: `~/.local/share/meowdeploy`)
- Unprivileged TCP ports (`>= 1024`; default API `4100`, ingress `8080`, apps `31000–31999`)

## Quickstart (No-Sudo Install)

Build the monorepo, then install into a user-owned directory and start both the supervisor agent and API/dashboard server:

```bash
npm install
npm run build
bash scripts/install.sh --from-source . --start
```

Useful installer flags:

- `--home <dir>` — custom install directory (default: `~/.local/share/meowdeploy`)
- `--tarball <path> --sha256 <hex>` — install from a SHA-256-verified release archive
- `--port <port>` / `--ingress-port <port>` — override unprivileged ports
- `--link-bin` — opt-in symlink of `meowdeploy`, `meowdeploy-agent`, and `meowdeploy-server` into `~/.local/bin`
- `--dry-run` — validate environment and print planned steps without writing files

After installation:

1. Read the one-time setup token from `~/.local/share/meowdeploy/config/setup-token` (`0600`).
2. Open `http://127.0.0.1:4100` (over SSH port forwarding or a TLS-terminating reverse proxy) and create the owner account.
3. Run diagnostics:

```bash
~/.local/share/meowdeploy/bin/meowdeploy doctor
```

To remove binaries while keeping apps, config, backups, and database data:

```bash
bash scripts/uninstall.sh --keep-data
```

## Architecture

- **`apps/server`** — Fastify 5 API (`Zod` + OpenAPI), session/token auth, RBAC, CSRF, SSRF checks, WebSocket event/log streaming, and same-origin dashboard serving.
- **`apps/dashboard`** — React/Vite control plane (light/dark tokens, overview, projects, apps, live deployment logs, env vars, domains/TLS, ingress, runtimes, Git automation & PR previews, jobs, storage, metrics, services, activity/audit, backups & updates).
- **`apps/cli`** — `meowdeploy` CLI with `--json` and non-interactive modes.
- **`packages/process-manager`** — Supervisor daemon over a `0600` Unix socket, PID + starttime checks, dynamic loopback port allocation, health checks, crash backoff, and restart adoption.
- **`packages/build-engine` & `packages/deployment-engine`** — App/lockfile detection, build-only vs. runtime secret separation, immutable releases, candidate health checks, atomic `current` symlink promotion, and zero-rebuild rollback.
- **`packages/ingress-manager`, `packages/domain-manager`, `packages/certificate-manager`** — User-space HTTP/WebSocket/optional-TLS reverse proxy, static site server with SPA fallback, DNS verification, and ACME DNS-01 certificate lifecycle.
- **`packages/git-provider`** — Safe archive extraction, credential askpass handling, and GitHub/GitLab/Bitbucket adapters with HMAC webhook verification and PR preview isolation.
- **`packages/scheduler` & `packages/monitoring`** — Internal cron scheduler (timezones, overlap prevention, retries), `/proc` & disk metrics, alert notifications, and service adapters.
- **`packages/backup`** — Online SQLite backups, `shared/` volume backups, full bundles (encryption keyring excluded by design), retention pruning, redacted metadata export, and Ed25519-signed release updates.
- **`packages/database`, `packages/security`, `packages/logging`, `packages/shared`** — `node:sqlite` WAL database with backup-before-migrate runner, AES-256-GCM keyring, scrypt/TOTP, SSRF guard, structured redacted logging, path/symlink guards, and RBAC matrix.

## Common CLI Commands

```bash
meowdeploy login
meowdeploy status
meowdeploy doctor
meowdeploy projects list
meowdeploy apps list
meowdeploy deploy --app <id>
meowdeploy rollback --app <id>
meowdeploy logs --app <id> --runtime
meowdeploy env list --app <id>
meowdeploy domains list --app <id>
meowdeploy backup create --kind database|volume|full
meowdeploy backup verify <id-or-path>
meowdeploy backup restore <id-or-path> --yes
meowdeploy backup export --out metadata.json
meowdeploy update status
meowdeploy update check
meowdeploy update rollback --yes
```

## Backups, Keyring Separation & Updates

- Full backup bundles (`--kind full`) contain a verified online SQLite snapshot, app `shared/` volumes, non-secret config, and certificates, with per-file SHA-256 checks in `manifest.json`.
- **Back up `data/encryption/keyring.json` separately offline.** It is excluded from full backup bundles and never exposed over HTTP.
- Live SQLite database and full-bundle restores are refused over HTTP (`409`) to prevent WAL corruption; stop the server and run `meowdeploy backup restore <id> --yes`.
- Updates require a `versioned_release` layout (installed by `scripts/install.sh`), verify SHA-256 and Ed25519 signatures (fail-closed by default), take a pre-update backup, validate compatibility, and flip the `current` symlink atomically.

## Security Modes & Honest Limits

- **Default (`trusted_single_user`)**: Process and directory organization under one Unix UID (`0700`/`0600`, loopback app ports, scoped env vars). This is **not** a kernel sandbox between untrusted tenants or untrusted build scripts.
- **Ports 80/443**: Blocked on unprivileged Linux accounts; use an upstream reverse proxy or admin-granted capabilities for public HTTP/HTTPS and HTTP-01/TLS-ALPN-01 challenges.
- **Boot persistence**: Depends on `loginctl enable-linger <user>` or `@reboot` crontab where available; otherwise manual/session-scoped startup is used.

## Development & Tests

```bash
npm run build            # TypeScript project refs + dashboard Vite build
npm run typecheck        # Monorepo + dashboard typecheck
npm run test:acceptance  # End-to-end Workflows A–L acceptance suite
npm test                 # Full test suite across all packages and apps
```

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md)
- [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md)
- [SECURITY.md](./SECURITY.md)
- [COMPATIBILITY.md](./COMPATIBILITY.md)
- [KNOWN_LIMITATIONS.md](./KNOWN_LIMITATIONS.md)
- [TEST_REPORT.md](./TEST_REPORT.md)
- [CHANGELOG.md](./CHANGELOG.md)
