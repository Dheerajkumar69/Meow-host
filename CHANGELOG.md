# Changelog

## v0.1.0 — Part 14 (2026-12-20)

- Completed **Phase 9 — End-to-End Acceptance Suite (Workflows A–L), Regression Fixes & Release Docs**:
  - **Installer Agent Lifecycle** (`scripts/install.sh`, `scripts/uninstall.sh`): added `bin/meowdeploy-agent` wrapper (`0700`), optional `--link-bin` symlink, agent socket readiness check before server startup under `--start`, and graceful stop of both server and agent PIDs on failure/uninstall.
  - **Build Engine Fix** (`@meowdeploy/build-engine`, `@meowdeploy/deployment-engine`): passed explicit `appType: app.type` into `BuildRequest` and honored `request.appType ?? detected.appType` so static apps with custom build scripts properly stage `outputDirectory` (e.g. `dist/`) to release root.
  - **Acceptance Suite** (`apps/server/src/__tests__/acceptance-workflows.test.ts`, `npm run test:acceptance`): verified all 12 Workflows A–L under an unprivileged Linux user (`uid=1000`) with real SQLite file DB, real `ProcessSupervisor`, real `DeploymentEngine`, real `IngressProxyServer`, real signed push webhook, real crash recovery & restart adoption, real custom domain routing, secret isolation, real DB/volume/full backup & restore, and real no-sudo install/uninstall.
  - **Release Docs**: added root `README.md`, updated `IMPLEMENTATION_PLAN.md` Feature Matrix to remove all stale notes, and finalized `KNOWN_LIMITATIONS.md` and `TEST_REPORT.md`.
- Verified with `npm run build` (`1746` modules), `npm run typecheck`, `npm run test:acceptance` (`3/3` pass), `npm test` (`132/132` tests across `51` suites, `0` failures), and live isolated `install.sh --from-source . --start` + `meowdeploy doctor` + `uninstall.sh --keep-data` smoke test.

## Unreleased — Part 13 (2026-12-20)

- Implemented **Phase 8 — Backups, No-Sudo Installer, Safe Signed Updater & Security QA Suite**:
  - **Shared Config & Events** (`@meowdeploy/shared`): added `backup` (retention counts, archive bounds, opt-in auto-backup interval) and `updates` (manifest URL, public key, `requireSignature: true`) config sections plus env vars and `backup.status_changed` event.
  - **Database Layer** (`@meowdeploy/database`): added `BackupsRepository` for the `backups` table; upgraded `backup.ts` to fixed 64 KiB chunked hashing (`sha256File`) + async streaming (`sha256FileStream`) and `lstatSync` symlink rejection in verify, restore, and prune operations.
  - **`@meowdeploy/backup`**: added pure-Node streaming USTAR/PAX `tar.gz` writer/verifier (`tar-archive.ts`), `BackupService` (online SQLite, volume, and full bundle backups with **encryption keyring excluded by design**, manifest per-file SHA-256 verification, atomic volume restore with safety backup, offline full restore, retention pruning protecting the last verified backup per group, redacted JSON metadata export, stale temp cleanup), and `UpdateManager` (semver compare, SSRF-protected manifest checks, constant-time SHA-256 + Ed25519 signature verification, mandatory pre-update backup, compatibility checks, atomic symlink swap & rollback).
  - **No-Sudo Installer & Uninstaller** (`scripts/install.sh`, `scripts/uninstall.sh`): all 16 Section 23 checks with zero `sudo`/`docker`, non-root & system-prefix guards, `--tarball --sha256` verification, `--dry-run`, `--from-source`, `--link-bin` opt-in, `--start` health check, `0700`/`0600` permissions, and safe `--keep-data` default uninstall.
  - **Server API, WS & Health** (`apps/server`): added `/api/v1/backups*` (`GET`, `GET /export`, `GET /:id`, `POST`, `POST /:id/verify`, `POST /:id/restore` with `409` offline guard for DB/full, `POST /prune`, `DELETE /:id`) and `/api/v1/updates*` (`GET /status`, `POST /check`, `POST /rollback`), `backup.status_changed` WS channel (`backups:read`), `backups`/`updater` health capabilities, and optional periodic auto-backup timer in `main.ts`.
  - **CLI & Dashboard** (`apps/cli`, `apps/dashboard`): upgraded `meowdeploy backup` (`create --kind`, `list`, `verify`, `restore`, `prune`, `export`), added `meowdeploy update` (`status`, `check`, `apply`, `rollback`), added `BackupsPanel.tsx` in **Settings → Backups & Updates**, and removed the stale Parts 11–13 unimplemented banner.
- Verified with `npm run build` (`1746` modules), `npm run typecheck`, `bash -n`, `--dry-run` + isolated unprivileged install/uninstall, and `npm test` (`129/129` tests across `50` suites, `0` failures).

## Unreleased — Part 12 (2026-12-20)

- Implemented **Phase 7 — Scheduler, Persistent Storage, `/proc` Metrics, Notifications & User-Space Services**:
  - **Shared & Config** (`@meowdeploy/shared`): added `job.execution_changed`, `metrics.updated`, `service.status_changed`, and `alert.triggered` typed events, plus bounded `monitoring` and `scheduler` config defaults.
  - **Database Migration v3 & Repos** (`@meowdeploy/database`): added `003_runtime_infrastructure` extending `scheduled_jobs` & `job_executions`, creating `notification_providers` and `managed_services`, and adding `JobsRepository`, `VolumesRepository`, `NotificationsRepository`, and `ServicesRepository` (AES-256-GCM encrypted configs/URLs).
  - **`@meowdeploy/scheduler`**: zero-dependency 5-field cron parser with presets and IANA timezone/DST support, one-off `runAt` jobs, overlap prevention (`skip` / bounded `queue`), exponential backoff retries, safe arg-array execution (`shell: false`, `runSafeCommand`), redacted output excerpts, timeout enforcement, restart recovery, and failure hooks.
  - **`@meowdeploy/monitoring`**: Linux `/proc/stat`, `/proc/meminfo`, `fs.statfsSync`, and PID+starttime-verified `/proc/<pid>` metrics collector with bounded ring buffers (`120` samples), symlink-safe `measureDirectorySize`, honest `hardLimitsAvailable: false` disclosure, disk threshold alerts, and SSRF-safe `NotificationDispatcher` (HMAC-SHA256 Webhook, Discord, Telegram; Email honestly deferred) with cooldown deduplication and payload redaction.
  - **Service Manager & Server Routes** (`apps/server`): added `ServiceManager` (real host binary probing; working native user-space SQLite with `PRAGMA quick_check` and verified online backup; encrypted external connections with TCP reachability probe), plus `/api/v1/jobs*`, `/api/v1/apps/:id/storage*`, `/api/v1/metrics*`, `/api/v1/notifications*`, `/api/v1/services*`, WebSocket channels, and automatic alert wiring in `main.ts`.
  - **Dashboard & CLI** (`apps/dashboard`, `apps/cli`): added `/jobs`, `/metrics`, `/services`, `AppStoragePanel`, `AppMetricsPanel`, `NotificationsPanel` (`Settings → Notifications`), worker app notice, `Sparkline` component, updated sidebar/footer, and `meowdeploy jobs`, `storage`, `metrics`, `services`, and `notifications` CLI commands.
- Verified with `npm run typecheck`, `npm run build` (`1745` modules), and `npm test` (`117/117` tests across `47` suites, `0` failures).

## Unreleased — Part 11 (2026-12-20)

- Implemented **Phase 6 — GitHub, GitLab, and Bitbucket automation, hardened webhooks, push-to-deploy, isolated PR previews, and commit status reporting**:
  - **Shared & Config** (`@meowdeploy/shared`): added `webhook.received` and `preview.updated` typed WebSocket events and bounded `git` config defaults (`webhookMaxBodyBytes`, `webhookRateLimitMaxPerMinute`, `webhookTimestampSkewSeconds`, `defaultMaxActivePreviewsPerApp: 5`, `closedPreviewRetentionHours: 24`).
  - **Database Migration v2 & Repos** (`@meowdeploy/database`): added `002_git_automation` (backup-before-migrate + FK integrity check), extending `repositories` with unique opaque `webhook_token`, `preview_base_domain`, `max_active_previews`, `report_commit_status`, and `api_base_url`; rebuilt `port_allocations` to support dedicated `'preview'` ports; created `preview_deployments` table + `PreviewDeploymentsRepository`; added webhook delivery listing/pruning and deployment commit metadata/deduplication helpers.
  - **Process Supervisor** (`@meowdeploy/process-manager`): added `'preview'` port purpose support and `resolveSlotKey` recovery hook so restarted agents keep preview process slots and ports separate from production.
  - **Git Provider Adapters** (`@meowdeploy/git-provider`): added separate `GitHubProviderAdapter`, `GitLabProviderAdapter`, and `BitbucketProviderAdapter` classes supporting token verification, SSRF-checked custom HTTPS API base URLs, paginated repository browsing, branch listing, raw-body HMAC-SHA256 / constant-time token webhook signature verification, push/PR/MR event parsing with fork detection, and commit status reporting.
  - **Isolated PR Previews & Routing** (`@meowdeploy/domain-manager`, `@meowdeploy/deployment-engine`): isolated preview target locks, `source-previews/pr-<n>` checkout dirs, `environment='preview'` env separation, dedicated preview ports/slots, release pruning protection, production-safe cleanup on PR close, and strict preview domain routing (never falling back to production `current`).
  - **Server API & Webhooks** (`apps/server`): added `GitAutomationService`, `/api/v1/git/*` credentials/repo-picker/branch endpoints (RBAC: creator or admin deletes credentials; secrets never returned), `/api/v1/apps/:id/previews*`, `/api/v1/apps/:id/webhooks/events`, secret/URL rotation, and encapsulated raw-body `POST /api/v1/webhooks/:provider/:webhookToken` with constant-time signature checks, repo identity cross-checks, replay protection, push deduplication, fork PR blocking, and rate limiting.
  - **Dashboard & CLI** (`apps/dashboard`, `apps/cli`): added `GitCredentialsPanel` (`Settings → Git Providers`), `RepoPickerModal`, `AppGitAutomationPanel` (`App Detail → Git & Previews`), upgraded repository connection form with live branch picker and preview/status toggles, `PR #<n>` badges, and `meowdeploy git`, `webhooks`, and `previews` CLI commands.
- Verified with `npm run typecheck`, `npm run build`, `108/108` passing tests across `41` suites, plus `migration-v2.test.js` (`1/1` pass). Live Chrome DevTools screenshot check was skipped because Chrome remote debugging was unavailable on this machine.

## Unreleased — Part 10 (2026-12-20)

- Extended `apps/dashboard` (Phase 5B) with full operational controls backed 100% by existing `apps/server` APIs (zero backend changes required, zero stub tabs):
  - **Environment variables** (`AppEnvPanel.tsx` on App Detail `Environment` tab): build vs. runtime scope separation, write-only encrypted value masking, single upsert, delete confirmation, and bulk `.env` paste importer with pure validated parser (`src/lib/dotenv.ts`).
  - **Domains & TLS** (`AppDomainsPanel.tsx` on App Detail `Domains` tab, `/domains` `DomainsPage.tsx`, `CertificateModal.tsx`): attach/verify/set-primary/delete domains, copyable DNS TXT ownership instructions, honest TLS challenge capability table (`dns-01`, `upstream_tls`, blocked `http-01`/`tls-alpn-01`), certificate modal supporting `upstream`, `manual` PEM, and `acme_dns01` (`manual`/`cloudflare`/`webhook` + finalize/renew/delete), and expiry check trigger.
  - **Ingress & External Proxies** (`/ingress` `IngressPage.tsx`): live HTTP/WS/traffic metrics strip, graceful reload, active routes table, read-only Caddy/Nginx/Traefik detection, and copyable server-rendered upstream proxy config snippet generator.
  - **Runtimes & Build Cache** (`/runtimes` `RuntimesPage.tsx`): host platform (`glibc`) summary, detected tools probe table, managed runtimes list with reference-count removal guard, pinned official runtime installer, framework `Detect framework` button on App Detail, and build cache inspection + prune modal.
  - **Activity & Logs** (`/activity` `ActivityPage.tsx`): filterable/paginated redacted Audit Log with expandable metadata JSON + live bounded Platform Logs ring-buffer viewer.
  - **Settings, Startup, Users & Account Security** (`/settings` `SettingsPage.tsx`): password change, full TOTP 2FA enrollment/verification/disable (with one-time recovery codes), session & opaque API token management (shown once), read-only startup persistence probe, platform settings with encrypted redaction, user management with RBAC & last-owner safeguards, and honest Part 11/12 roadmap note.
- **Bugs caught & fixed:**
  - Removed invalid `unless_stopped` restart policy option from `CreateAppModal.tsx` and `AppDetailPage.tsx` (matching `RestartPolicySchema`).
  - Debounced WebSocket-triggered refetches (`250–300ms`) in `DomainsPage`, `IngressPage`, and `ActivityPage`, and isolated `IngressPage` fetches via `Promise.allSettled` so bursts never exhaust the `120 req/min` API rate limit.
  - Skipped `/process/logs` fetch for never-started apps so fresh app pages produce zero `404`s.
  - Styled dark `.code-block-bar .btn`, kept `.panel-header .select` inline, and capped simultaneous toast notifications to 3.
- Verified with `tsc -b tsconfig.json` + Vite build (`6.51 kB` gzip CSS, `110.81 kB` gzip app), `97/97` passing tests across `35` suites, `0` `npm audit --omit=dev` vulnerabilities, and headless Chromium Playwright E2E + visual checks (`0` console errors, `0` CSP violations, `0` page errors, `0` unexpected 5xx, `0` 4xx).

## Unreleased — Part 9 (2026-12-19)

- Added `GET/PUT/DELETE /api/v1/apps/:id/repository` routes in `apps/server` (using existing `RepositoriesRepository` + `@meowdeploy/git-provider` strict HTTPS/SSRF/ref validation, CSRF, RBAC, and audit logging; preserves existing webhook secrets on update).
- Added hardened same-origin SPA static serving in `apps/server` (`apps/server/src/plugins/dashboard.ts`) integrated into Fastify's single `notFoundHandler`, keeping `/api/*` 404s JSON, serving immutable `/assets/*` and `no-cache` `index.html`, blocking traversal/dotfiles/symlink escapes, and exempting static assets from API rate limiting.
- Tightened Helmet CSP directives explicitly for the SPA (`script-src 'self'`, `style-src 'self'`, `font-src 'self'`, `connect-src 'self'`, `form-action 'self'`, `object-src 'none'`, `frame-ancestors 'none'`) with zero `'unsafe-inline'` or `'unsafe-eval'`.
- Implemented `apps/dashboard` (`@meowdeploy/dashboard`) with React 19, TypeScript, Vite 7 (`assetsInlineLimit: 0`), React Router, `lucide-react`, and self-hosted `@fontsource/inter` + `@fontsource/jetbrains-mono`:
  - Complete light ("Paper & Ink") and dark ("Slate Console") CSS design token system with external `/theme-init.js` bootstrap (zero flash, zero inline script) and `prefers-reduced-motion` support.
  - First-run owner setup (with conditional setup token), login + conditional TOTP/recovery code step, lockout message, and zero-`localStorage`-token auth (`HttpOnly` cookie + `X-CSRF-Token`).
  - Shared multiplexed authenticated WebSocket client (`/api/v1/ws`) with bounded exponential backoff reconnect, `4401` expiry handling, and polling fallback.
  - Working Part 9 views: **Overview** (live metrics strip, honest host capability table, recent deployments), **Projects** (list/search/create/edit/delete + detail), **Applications** (list/filter/create/detail with Git repository linking, config editing, live process status/controls, runtime logs, releases & rollback), and **Deployments** (filterable list + detail with live streaming bounded deduplicated log viewer, stream filter, search, auto-scroll pause, copy, state timeline, cancel/retry/rollback).
- Verified with strict TypeScript build + Vite production bundle, `96/96` passing tests across `35` suites, `0` `npm audit --omit=dev` vulnerabilities, and headless Chromium Playwright E2E + visual screenshot verification at desktop (`1440×900`) and mobile (`390×844`) across light and dark themes (`0` console errors, `0` CSP violations, `0` page errors, `0` 5xx errors).

## Unreleased — Part 8 (2026-12-19)

- Added real `POST /api/v1/apps/:id/start` endpoint in `apps/server` (rejects static sites, reports honest `501` without supervisor, launches stopped/crashed processes or restores current release without rebuild, syncs ingress routes, and records audit log).
- Implemented `apps/cli` (`@meowdeploy/cli`, binary `meowdeploy`) with zero new external dependencies:
  - Strict global/subcommand flag parsing, clear exit codes (`0` OK, `1` error, `2` usage, `3` auth, `4` capability unavailable), machine-readable `--json` output, and `--non-interactive` mode.
  - Secure `0700`/`0600` credential storage (`credentials.json`) rejecting group/world-readable files, HTTPS enforcement for non-loopback hosts (`--allow-insecure-http` override), `--password-stdin` / `--token-stdin`, `MEOWDEPLOY_URL` / `MEOWDEPLOY_TOKEN`, and zero token echoing.
  - Commands: `login`, `logout`, `whoami`, `tokens`, `init` (`.meowdeploy.json`), `projects`, `apps` (`list`/`get`/`create`/`delete`/`start`/`stop`/`restart`/`detect`), `deploy` (waits for `READY` streaming logs), `deployments`, `rollback`, `logs` (deployment/runtime/platform + `--follow`), `domains`, `env` (masked secrets + `--value-stdin`), `ingress`, `certs`, `status`, `doctor` (12 real host/API/security/capability probes), and `backup` (real SQLite online backup/list/verify/restore via `@meowdeploy/database`).
- Verified with strict TypeScript build (0 errors across 14 packages/apps), 91/91 passing tests across 33 suites, 0 npm audit vulnerabilities, and a live `agent-main.js` + `apps/server/dist/main.js` + `apps/cli/dist/bin.js` smoke test (clean `SIGTERM` exit `0`).

## Unreleased — Part 7 (2026-12-19)

- Extended `@meowdeploy/shared` with `IngressError`, `DomainError`, `CertificateError`, typed ingress/domain/certificate events, and optional `ingress` config fields (`tlsPort`, `trustUpstreamProxy`, `trustedProxyCidrs`, `requestTimeoutMs`, `rateLimitMaxPerMinute`, `externalProxyConfigPaths`, `upstreamTlsTerminated`).
- Extended `@meowdeploy/database` `DomainsRepository` with non-breaking certificate and wildcard-lookup helpers (zero schema migrations required).
- Implemented `@meowdeploy/ingress-manager`: pure-Node user-space HTTP/1.1 + WebSocket + optional TLS/SNI reverse proxy, immutable atomic route table (exact + deepest wildcard), bounded rate limiter with oldest-entry eviction, trusted-proxy CIDR & forwarded header sanitization, upstream failover with cooldown (fixing idempotent failover retry & timeout precedence), loopback-only upstream SSRF guard, hardened static website server (SPA fallback, ETag/304, Range/206, gzip/brotli, custom headers, custom 404/500, blocks `.meowdeploy-release.json`/dotfiles/traversal/symlink escapes), and read-only Mode A/C external proxy detection (Caddy/Nginx/Traefik) with injection-safe config rendering.
- Implemented `@meowdeploy/domain-manager`: strict hostname/wildcard validation, preview domain lifecycle, multi-chunk DNS TXT ownership verification + A/AAAA/CNAME checks with honest port-forwarding guidance, authoritative route building, and honest routing-status reconciliation.
- Implemented `@meowdeploy/certificate-manager`: pure-Node RFC 2986 DER PKCS#10 CSR builder (ECDSA P-256 + SAN, verified via `openssl req -verify`), X.509 bundle validator (key match, wildcard RFC 6125, expiry), atomic `0600` storage with `previous/` backup, RFC 8555 ACME v2 ES256 client with DNS-01 challenges (Cloudflare, SSRF-safe Webhook, two-step Manual), encrypted DNS credentials & ACME account keys (`KeyManager`), renewal failure preservation + `last_error` recording, expiry scheduler, and honest TLS capability reporting (`http-01`/`tls-alpn-01` blocked without privileges).
- Wired `IngressProxyServer`, `DomainManager`, `CertificateManager`, `DeploymentEngine.onReleasePromoted`, live `ingressProxy`/`tlsListener` health flags, authenticated WS channels, and `/api/v1/ingress/*` + `/api/v1/certificates*` + upgraded `/api/v1/domains/*` routes into `apps/server`.

## Unreleased — Part 6 (2026-12-19)

- Extended `@meowdeploy/shared` state machine to allow `PREPARING_ENVIRONMENT → PREPARING_RELEASE` for zero-build static sites.
- Extended `@meowdeploy/database` `PortsRepository` with `promoteCandidatePort()` and `releaseCandidatePorts()`.
- Extended `@meowdeploy/process-manager` with FK-safe `processKey` candidate slots, deadlock-free `promoteCandidate()` (zero-PID-restart swap + graceful old process teardown + port promotion), and matching `'promote_candidate'` Unix IPC command.
- Implemented `@meowdeploy/deployment-engine`: full state-machine lifecycle executor (`REQUESTED → QUEUED → ... → PROMOTING → READY`), per-app conflict rejection (`409`), bounded global concurrency queue, redacted live `build_logs` + WebSocket event streaming, health-gated candidate verification, relative temp-symlink + atomic POSIX `rename(2)` promotion, rollback without rebuild preserving `shared/` data, cancellation (`AbortSignal`), startup crash recovery (`recoverAbandonedDeployments`), and protected release retention pruning.
- Wired `DeploymentEngine` (and startup crash recovery + graceful shutdown) into `apps/server` `main.ts`, added `GET /api/v1/apps/:appId/releases` and `POST /api/v1/deployments/:id/retry`, and verified `deploymentEngine: 'AVAILABLE'` alongside `processSupervisor`, `runtimeManager`, and `buildCache`.
- Verified with strict TypeScript build (0 errors across 10 packages/apps), 75/75 passing tests across 29 suites, 0 npm audit vulnerabilities, and a live `agent-main.js` + `apps/server/dist/main.js` multi-process smoke test (clean `SIGTERM` exit `0`).

## Unreleased — Part 5 (2026-12-19)

- Extended `@meowdeploy/shared` with `GitError`, `ArchiveSecurityError`, `RuntimeError`, `BuildError` and unified zero-dependency `runSafeCommand` / `buildSanitizedEnv` (arg-array exec, `shell: false`, process-group `SIGTERM → SIGKILL`, timeouts, `AbortSignal`, output caps, bounded line decoder, secret redaction).
- Extended `@meowdeploy/database` with `GitCredentialsRepository`, `RepositoriesRepository` (AAD-bound encrypted webhook secrets with provider-change re-binding), and `RuntimesRepository` (`countReferencingApplications()` pinning guard).
- Implemented `@meowdeploy/git-provider`: SSRF-safe remote URL/ref/SHA validation, ephemeral `0700` env-only `GIT_ASKPASS` helper with guaranteed cleanup, hardened `git` fetch/verify client & provider adapters, and pure-Node safe archive extractor (`.tar`, `.tar.gz`/`.tgz`, `.tar.xz`/`.txz` via bounded `xz -dc`, `.zip` with CRC-32) blocking traversal, symlink/hardlink escapes, devices, FIFOs, setuid bits, duplicates, and decompression bombs.
- Implemented `@meowdeploy/runtime-manager`: real host `glibc`/tool probes, official adapters (`node`, `bun`, `deno`, `go`, honest `501` status for `python`/`java`), pinned version + `SHASUMS256` verification (`timingSafeEqual`), pre-download `glibc` check, real post-install smoke test, serialized installs, atomic swap, and reference-count protection.
- Implemented `@meowdeploy/build-engine`: ordered framework/lockfile detector with host tool compatibility checks, `O_EXCL`-locked atomic `BuildCacheManager` with stats/pruning, arg-array vs. explicit trusted-script command policy, and `BuildEngine` enforcing strict build/runtime secret isolation, redacted logging, live-release refusal, and authoritative `.meowdeploy-release.json`.
- Wired `RuntimeManager`, `BuildCacheManager`, and CSRF/RBAC-protected routes (`/api/v1/runtimes*`, `/api/v1/build-cache*`, `/api/v1/apps/:id/detect`) into `apps/server`, and updated `/api/v1/health/details` capability flags.
- Verified with strict TypeScript build (0 errors across 9 packages/apps), 70/70 passing tests across 28 suites, 0 npm audit vulnerabilities, and a live `apps/server/dist/main.js` smoke test (clean `SIGTERM` exit `0`).

## Unreleased — Part 4 (2026-12-19)

- Extended `@meowdeploy/database` with `ProcessesRepository` (`runtime_processes` CRUD, active lookup, health/restart tracking) and `PortsRepository` helpers (`releaseByApplication`, `findActiveByPort`, `findActiveByApplication`).
- Implemented `@meowdeploy/process-manager`: `/proc/<pid>/stat` PID+`starttime`+UID identity checks & zombie handling, verified `SIGTERM → SIGKILL` process-group termination, race-safe dynamic loopback `PortAllocator` with orphan reconciliation, real `http`/`tcp`/`process`/`command` health checks & `HealthMonitor`, exponential backoff `RestartTracker`, `ProcessSupervisor` (allowlisted env isolation, `0600` redacted logs, crash recovery & adoption without duplication), read-only `detectStartupPersistence()` + safe `renderSystemdUserUnit()`, and standalone `0600` Unix-socket `AgentServer`/`AgentClient`/`agent-main.ts`.
- Wired `SupervisorPort` and routes (`/api/v1/system/startup`, `/api/v1/processes`, `/api/v1/apps/:id/process`, `/api/v1/apps/:id/stop`, `/api/v1/apps/:id/restart`, `/api/v1/apps/:id/process/logs`) into `apps/server` with live `processSupervisor` status in `/api/v1/health/details` and honest `501` when disconnected.
- Fixed empty-body `POST /api/v1/apps/:id/stop` & `/restart` validation rejecting `null` from Fastify.
- Verified with strict TypeScript build, 54/54 passing tests across 19 suites, 0 npm audit vulnerabilities, and a live `agent-main.js` restart/adoption smoke test with zero leaked child processes.

## Unreleased — Part 3 (2026-12-19)

- Extended `@meowdeploy/shared` with `RateLimitError` and optional `server` config fields (`corsOrigins`, `cookieSecure`, `maxBodySizeBytes`, `rateLimitMax`, `authRateLimitMax`) with env var support.
- Extended `@meowdeploy/database` repositories with `claimTotpStep`, `countByRole`, `updateProfile`, `setDisabled`, `updateRecoveryCodes`, `findById`, `revokeByIdForUser`, `revokeAllExcept`, `DeploymentsRepository.listAll`, and transactional `DomainsRepository.setPrimary`.
- Implemented `apps/server` (`@meowdeploy/server`) using Fastify 5, `fastify-type-provider-zod` v7 (Zod v4), `@fastify/swagger` (OpenAPI 3.1), `@fastify/helmet`, `@fastify/cors`, `@fastify/cookie`, `@fastify/rate-limit`, and `@fastify/websocket`.
- Added atomic first-run owner setup (with `0600` setup-token protection for non-loopback binds), dual cookie/Bearer authentication, TOTP 2FA with atomic replay protection & one-time recovery codes, login lockout, CSRF Origin+HMAC guards, RBAC middleware, redacted audit logging, core `/api/v1/*` REST routes (with honest `501` boundaries for Parts 6–7), and authenticated `/api/v1/ws` event streaming.
- Fixed a `@fastify/rate-limit` `500`-instead-of-`429` bug, tightened concurrent TOTP replay protection, and removed a Fastify deprecation warning.
- Verified with strict TypeScript build, 45/45 passing tests across 15 suites, 0 npm audit vulnerabilities, and a live `main.js` startup/`SIGTERM` smoke test.

## Unreleased — Part 2 (2026-12-19)

- Extended `@meowdeploy/shared` with `EncryptionKeyError` and `SsrfBlockedError`.
- Implemented `@meowdeploy/security`: atomic `0600` `FileKeyManager` (fail-closed, rotation), `EnvKeyManager`, `StaticKeyManager`, AES-256-GCM envelope encryption with AAD binding, scrypt password hashing with DoS length limits, CSPRNG IDs/tokens/HMAC-SHA256, RFC 6238 TOTP with replay protection & recovery codes, and SSRF protection (IPv4/IPv6/IPv4-mapped/NAT64/6to4/DNS/redirect hop/cross-origin auth header stripping/streaming size cap).
- Implemented `@meowdeploy/database`: native `node:sqlite` (`DatabaseSync`) WAL connection with `0600` file/sidecar permissions, `BEGIN IMMEDIATE` transactions with savepoints, online `backup()` with read-only integrity & FK checks, restore with safety backup & stale WAL/SHM cleanup, checksum-verified backup-before-migrate runner with rollback, full 23-table initial schema, and 12 typed repositories.
- Verified with strict TypeScript build, 37/37 passing tests across 14 suites, and 0 npm audit vulnerabilities.

## Unreleased — Part 1 (2026-12-19)

- Completed non-privileged environment inspection and wrote `COMPATIBILITY.md`.
- Added foundational documentation: `ARCHITECTURE.md`, `SECURITY.md`, `KNOWN_LIMITATIONS.md`, `IMPLEMENTATION_PLAN.md`, `TEST_REPORT.md`, and `CHANGELOG.md`.
- Divided the master plan (Phases 0–9) into 14 small, testable parts.
- Implemented TypeScript npm-workspaces monorepo (`package.json`, `tsconfig.base.json`, `tsconfig.json`, `.gitignore`).
- Implemented `@meowdeploy/shared` (Zod v4 config loader, deployment state machine, RBAC permissions, typed safe errors, path traversal/symlink guards, secret redaction, typed event bus, shared Zod schemas).
- Implemented `@meowdeploy/logging` (structured JSON logger, automatic secret redaction, bounded ring buffer, `0600` rotating file sink, stream sink).
- Verified Part 1 with strict TypeScript build, 21/21 passing unit tests, and 0 npm audit vulnerabilities.
- Fixed two redaction bugs caught by unit tests and upgraded `zod` to `4.6.7` to resolve `GHSA-mrhx-c7xc-m3w5`.
