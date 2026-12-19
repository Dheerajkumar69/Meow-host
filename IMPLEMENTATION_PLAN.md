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
| **Part 7** | Phase 4 | `@meowdeploy/ingress-manager` (user-space HTTP/WS reverse proxy, host/wildcard routing, streaming, forwarded headers, rate limits, graceful reload, writable external proxy detection), `@meowdeploy/domain-manager`, `@meowdeploy/certificate-manager` (DNS-01 ACME + expiry monitoring) | NOT STARTED |
| **Part 8** | Phase 1D / 7B | `cli/` (`meowdeploy` CLI: login, init, projects, apps, deploy, deployments, rollback, start/stop/restart, logs, domains, env, status, doctor, backup; `--json` and non-interactive modes) | NOT STARTED |
| **Part 9** | Phase 5A | `apps/dashboard` (design system tokens light/dark, setup/login, overview, projects, apps, deployment detail with live streaming logs) — built with `design-taste-frontend`, `taste-copywriting`, `designeer` | NOT STARTED |
| **Part 10** | Phase 5B | `apps/dashboard` full controls (env vars build/runtime scopes & masking, domains/TLS, storage, metrics, runtimes, scheduled jobs, activity/audit logs, settings, honest security/capability banners) | NOT STARTED |
| **Part 11** | Phase 6 | GitHub/GitLab/Bitbucket automation (repo connection & picker, HMAC webhooks with replay protection, push-to-deploy, PR preview deployments & cleanup, commit status reporting) | NOT STARTED |
| **Part 12** | Phase 7 | `@meowdeploy/scheduler` (cron with timezone, overlap prevention, retries), background workers, persistent `shared/` volumes, `@meowdeploy/monitoring` (`/proc` metrics, disk stats, notifications), optional user-space DB service adapters | NOT STARTED |
| **Part 13** | Phase 8 | `@meowdeploy/backup` (SQLite online + volume backups, integrity checks, retention, restore), `scripts/install.sh` (no-sudo), safe updater, full security test suite | NOT STARTED |
| **Part 14** | Phase 9 | End-to-end & no-sudo acceptance testing covering Workflows A–L on an unprivileged Linux user, regression fixes, release docs | NOT STARTED |

## Feature Matrix

Status values: `NOT STARTED`, `IN PROGRESS`, `IMPLEMENTED`, `TESTED`, `VERIFIED`, `BLOCKED`.

| Feature | Implementation | API | UI | Automated Tests | Manual Verification | Known Limitations |
| --- | --- | --- | --- | --- | --- | --- |
| Environment compatibility report | TESTED | N/A | N/A | N/A | VERIFIED | Single host inspected so far |
| Configuration & Zod validation | TESTED | NOT STARTED | NOT STARTED | TESTED | VERIFIED | — |
| Deployment state machine contract | TESTED | NOT STARTED | NOT STARTED | TESTED | VERIFIED | Execution engine in Part 6 |
| RBAC role/permission matrix | TESTED | NOT STARTED | NOT STARTED | TESTED | VERIFIED | Middleware wiring in Part 3 |
| Filesystem path/symlink guards | TESTED | NOT STARTED | NOT STARTED | TESTED | VERIFIED | — |
| Secret redaction helpers | TESTED | NOT STARTED | NOT STARTED | TESTED | VERIFIED | — |
| Structured logging & ring buffer | TESTED | NOT STARTED | NOT STARTED | TESTED | VERIFIED | — |
| Database, migrations & encryption | TESTED | NOT STARTED | NOT STARTED | TESTED | VERIFIED | API wiring in Part 3 |
| Auth, sessions, setup & core API | TESTED | TESTED | NOT STARTED | TESTED | VERIFIED | Deployment/ingress execution engines in Parts 6–7 (`501`) |
| Process supervisor, agent & ports | TESTED | TESTED | NOT STARTED | TESTED | VERIFIED | Reboot persistence blocked where `Linger=no` and no `crontab`; adopted pipes cannot be re-attached |
| Git, runtimes & build engine | TESTED | TESTED | NOT STARTED | TESTED | VERIFIED | Python/Java require pinned URL; `.tar.xz` requires host `xz`; Git libcurl DNS TOCTOU window |
| Atomic deployment & rollback | TESTED | TESTED | NOT STARTED | TESTED | VERIFIED | Ingress proxy routing in Part 7 |
| User-space ingress, domains & TLS | NOT STARTED | NOT STARTED | NOT STARTED | NOT STARTED | NOT STARTED | Ports 80/443 blocked without admin; Part 7 |
| CLI & `meowdeploy doctor` | NOT STARTED | NOT STARTED | NOT STARTED | NOT STARTED | NOT STARTED | Scheduled Part 8 |
| Web dashboard | NOT STARTED | NOT STARTED | NOT STARTED | NOT STARTED | NOT STARTED | Scheduled Parts 9–10 |
| Git webhooks & PR previews | NOT STARTED | NOT STARTED | NOT STARTED | NOT STARTED | NOT STARTED | Scheduled Part 11 |
| Scheduler, workers, storage & metrics | NOT STARTED | NOT STARTED | NOT STARTED | NOT STARTED | NOT STARTED | Scheduled Part 12 |
| Backups, installer, updater & security QA | NOT STARTED | NOT STARTED | NOT STARTED | NOT STARTED | NOT STARTED | Scheduled Part 13 |
| End-to-end & no-sudo acceptance suite | NOT STARTED | NOT STARTED | NOT STARTED | NOT STARTED | NOT STARTED | Scheduled Part 14 |
