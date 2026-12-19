# Implementation Plan — MeowDeploy

This plan breaks [masterprompt.md](./masterprompt.md) (Phases 0–9) into **14 small, independently verifiable parts**.

## Parts Overview

| Part | Master Phase | Scope | Status |
| --- | --- | --- | --- |
| **Part 1** | Phase 0 + 1A | Environment inspection, Phase 0 docs, TS monorepo, `@meowdeploy/shared` (config, Zod schemas, deployment state machine, RBAC, path guards, redaction, typed events), `@meowdeploy/logging` (structured logger, redaction, bounded ring buffer, `0600` file sink), unit tests | **TESTED** |
| **Part 2** | Phase 1B | `@meowdeploy/security` (key file management, AES-256-GCM, scrypt hashing, TOTP, SSRF validator) + `@meowdeploy/database` (`node:sqlite`, WAL, backup-before-migrate runner, full 23-table schema, repositories) | **TESTED** |
| **Part 3** | Phase 1C | `apps/server` (Fastify + Zod + OpenAPI, first-run owner setup, sessions, RBAC middleware, CSRF/CORS/headers/rate-limit, audit log, core REST routes, authenticated WebSocket foundation) | **TESTED** |
| **Part 4** | Phase 2 | `@meowdeploy/process-manager` (process supervisor daemon over Unix socket, PID+starttime identity checks, SIGTERM→SIGKILL, crash recovery, exponential backoff, dynamic loopback port allocator, HTTP/TCP/cmd health checks, startup persistence detector) | **TESTED** |
| **Part 5** | Phase 3A | `@meowdeploy/git-provider` (Git fetch via temp askpass, safe archive extraction), `@meowdeploy/runtime-manager` (official binary download, checksum check, glibc check, pinning), `@meowdeploy/build-engine` (app/lockfile detection, arg-array exec, timeouts, cache, secret scope separation) | **TESTED** |
| **Part 6** | Phase 3B | `@meowdeploy/deployment-engine` (full state machine executor, candidate release on private port, health-gated atomic `current` symlink promotion, preserve previous release, rollback without rebuild, cancellation, crash recovery, live log streaming) | **TESTED** |
| **Part 7** | Phase 4 | `@meowdeploy/ingress-manager` (user-space HTTP/WS/optional-TLS reverse proxy, static server, rate limits, failover, graceful reload, writable external proxy detection), `@meowdeploy/domain-manager`, `@meowdeploy/certificate-manager` (RFC 8555 ACME DNS-01 + pure-Node DER CSR + expiry monitoring) | **TESTED** |
| **Part 8** | Phase 1D / 7B | `apps/cli` (`meowdeploy` CLI: login/logout, whoami, tokens, init, projects, apps, start/stop/restart, deploy, deployments, rollback, logs, domains, env, ingress, certs, status, doctor, SQLite backup/verify/restore; `--json` and non-interactive modes) | **TESTED** |
| **Part 9** | Phase 5A | `apps/dashboard` (design system tokens light/dark, setup/login, overview, projects, apps, deployment detail with live streaming logs) — built with `design-taste-frontend`, `taste-copywriting`, `designeer` | **TESTED** |
| **Part 10** | Phase 5B | `apps/dashboard` full controls (env vars build/runtime scopes & masking, domains/TLS, ingress & proxy config generator, runtimes/build cache, activity/audit & platform logs, settings/startup/users/2FA/tokens, honest Part 12 boundaries) | **TESTED** |
| **Part 11** | Phase 6 | GitHub/GitLab/Bitbucket automation (repo connection & picker, HMAC webhooks with replay protection, push-to-deploy, PR preview deployments & cleanup, commit status reporting) | **TESTED** |
| **Part 12** | Phase 7 | `@meowdeploy/scheduler` (cron with timezone, overlap prevention, retries), background workers, persistent `shared/` volumes, `@meowdeploy/monitoring` (`/proc` metrics, disk stats, notifications), optional user-space DB service adapters | **TESTED** |
| **Part 13** | Phase 8 | `@meowdeploy/backup` (SQLite online + volume + full backups, integrity checks, retention, restore, metadata export), `scripts/install.sh` & `scripts/uninstall.sh` (no-sudo), safe signed updater, full security test suite | **TESTED** |
| **Part 14** | Phase 9 | End-to-end & no-sudo acceptance testing covering Workflows A–L on an unprivileged Linux user, regression fixes, release docs | **VERIFIED** |

## Feature Matrix

Status values: `NOT STARTED`, `IN PROGRESS`, `IMPLEMENTED`, `TESTED`, `VERIFIED`, `BLOCKED`.

| Feature | Implementation | API | UI | Automated Tests | Manual Verification | Known Limitations |
| --- | --- | --- | --- | --- | --- | --- |
| Environment compatibility report | VERIFIED | N/A | N/A | N/A | VERIFIED | Single host inspected (`Omarchy`, `uid=1000`) |
| Configuration & Zod validation | VERIFIED | TESTED | TESTED | TESTED | VERIFIED | — |
| Deployment state machine contract | VERIFIED | TESTED | TESTED | TESTED | VERIFIED | — |
| RBAC role/permission matrix | VERIFIED | TESTED | TESTED | TESTED | VERIFIED | — |
| Filesystem path/symlink guards | VERIFIED | TESTED | N/A | TESTED | VERIFIED | — |
| Secret redaction helpers | VERIFIED | TESTED | TESTED | TESTED | VERIFIED | Same-UID build scripts are not kernel-sandboxed |
| Structured logging & ring buffer | VERIFIED | TESTED | TESTED | TESTED | VERIFIED | — |
| Database, migrations & encryption | VERIFIED | TESTED | N/A | TESTED | VERIFIED | Back up `keyring.json` separately offline |
| Auth, sessions, setup & core API | VERIFIED | TESTED | TESTED | TESTED | VERIFIED | — |
| Process supervisor, agent & ports | VERIFIED | TESTED | TESTED | TESTED | VERIFIED | Reboot persistence requires `Linger=yes` or `crontab` |
| Git, runtimes & build engine | VERIFIED | TESTED | TESTED | TESTED | VERIFIED | Python/Java require pinned URL; `.tar.xz` requires host `xz`; Git libcurl DNS TOCTOU window |
| Atomic deployment & rollback | VERIFIED | TESTED | TESTED | TESTED | VERIFIED | — |
| User-space ingress, domains & TLS | VERIFIED | TESTED | TESTED | TESTED | VERIFIED | Ports 80/443 blocked without admin; HTTP-01/TLS-ALPN-01 blocked; DNS-01 supported |
| CLI & `meowdeploy doctor` | VERIFIED | TESTED | N/A | TESTED | VERIFIED | — |
| Web dashboard | VERIFIED | TESTED | TESTED | TESTED | PENDING | Live Chrome screenshot audit of Parts 11–13 panels optional (remote debugging unavailable) |
| Git webhooks & PR previews | VERIFIED | TESTED | TESTED | TESTED | PENDING | Token-based auth (no built-in OAuth app); fork PR auto-build blocked in shared-user mode |
| Scheduler, workers, storage & metrics | VERIFIED | TESTED | TESTED | TESTED | PENDING | Hard CPU/mem cgroup limits unavailable; native Postgres/Redis require host binaries; email SMTP deferred |
| Backups, installer, updater & security QA | VERIFIED | TESTED | TESTED | TESTED | VERIFIED | Keyring excluded from full bundles by design; live DB restore requires offline CLI; updater requires `versioned_release` layout; no off-site S3 target yet |
| End-to-end & no-sudo acceptance suite | VERIFIED | TESTED | N/A | TESTED | VERIFIED | Workflows A–L verified on unprivileged Linux user (`uid=1000`) |
