# Test Report — MeowDeploy

Updated after each part is built and verified.

## Part 12 — Scheduler, Storage, Metrics, Notifications & Services

- **Date:** 2026-12-20
- **Commands executed:**
  - `npm run typecheck` (`tsc -b tsconfig.json` + dashboard `tsc --noEmit`): **PASS** (0 errors)
  - `npm run build` (`tsc -b tsconfig.json` + `vite build`): **PASS** (`1745` modules transformed)
  - `npm test`: **PASS** (`117/117` tests, `47` suites, `0` failures, `5.12s`)
  - `node apps/cli/dist/bin.js --help`: **PASS** (lists `jobs`, `storage`, `metrics`, `services`, `notifications`)
- **New suites covering Part 12:**
  - `packages/scheduler/src/__tests__/scheduler.test.ts` (cron parser, presets, IANA timezone/DST calculation, `shell: false` safe exec, secret redaction in output excerpts, overlap `skip`, exponential retries, failure hook, restart recovery)
  - `packages/monitoring/src/__tests__/monitoring.test.ts` (`/proc/stat` deltas, `/proc/<pid>/stat` PID-reuse guard, `fs.statfsSync`, symlink-safe bounded `measureDirectorySize`, ring buffer bound, `hardLimitsAvailable: false`, webhook HMAC-SHA256 signing, cooldown dedupe, payload redaction, honest email error)
  - `apps/server/src/__tests__/part12-ops.test.ts` (end-to-end REST tests for traversal-blocked `shared/` volumes, job create/run/history, host metrics honest limits, service adapter probe, native SQLite create + backup, encrypted external DB URL non-leakage, notification secret non-leakage)

## Part 11 — Git Automation, Webhooks & Isolated PR Previews

- **Date:** 2026-12-20
- **Commands executed:**
  - `npm run typecheck` (`tsc -b tsconfig.json` + dashboard `tsc --noEmit`): **PASS** (0 errors)
  - `npm run build` (`tsc -b tsconfig.json` + `vite build`): **PASS** (`index-DOOHwtA7.css` 34.24 kB, `index-asDDUSSu.js` 432.61 kB)
  - `npm test`: **PASS** (`108/108` tests, `41` suites, `0` failures, `4.73s`)
  - `node --test packages/database/dist/__tests__/migration-v2.test.js`: **PASS** (`1/1`)
  - `node apps/cli/dist/bin.js --help`: **PASS** (lists `git`, `webhooks`, `previews`)
- **New suites covering Part 11:**
  - `packages/git-provider/src/__tests__/providers.test.ts` (HMAC-SHA256 & constant-time verify, repo identity cross-check, SSRF blocking on custom API URLs, GitHub/GitLab/Bitbucket adapters, fork detection, status state mapping)
  - `packages/deployment-engine/src/__tests__/previews.test.ts` (static PR preview isolation without modifying production `current` symlink, independent domain routing, cleanup safety)
  - `apps/server/src/__tests__/git-automation.test.ts` (raw-body HMAC on whitespace-preserved JSON, 401 invalid signature, 403 repo identity mismatch, replay protection by delivery ID, commit deduplication, fork PR blocking, PR open/close preview lifecycle, RBAC & secret non-leakage on credentials)
  - `packages/database/src/__tests__/migration-v2.test.ts` (populated v1→v2 upgrade with backup-before-migrate, webhook token backfill, FK integrity check, `'preview'` port allocation isolation, protected release IDs)
- **Existing test updated:**
  - `packages/domain-manager/src/__tests__/domain-manager.test.ts`: updated to assert that orphaned preview domains without an active `preview_deployments` row do NOT route to production and stay `inactive` until an isolated preview deployment is running.
- **Browser verification note:** Headless Chrome visual inspection via the `browser` subagent could not run because `/home/dks/.config/google-chrome/DevToolsActivePort` was not present (`ENOENT`).

## Part 1 — Foundation, Docs, Shared Core & Structured Logging

- **Date:** 2026-12-19
- **Environment:** Linux `7.3.6-17-omarchy` `x86_64`, Node `v26.15.0`, npm `11.21.3`, user `uid=1000(dks)` (no sudo, no Docker)
- **Commands executed:**
  - `npm run build` (`tsc -b tsconfig.json`): **PASS** (0 errors)
  - `npm test` (`node --test packages/*/dist/**/*.test.js`): **PASS** (`21/21` tests, `7/7` suites, `144ms`)
  - `npm audit`: **PASS** (`0 vulnerabilities`)

### Bugs Found & Fixed During Part 1

1. **`@meowdeploy/shared` redaction camelCase gap:** `isSensitiveKey` missed camelCase names like `sessionToken` and `apiKey`. Fixed by normalizing camelCase to snake_case before matching.
2. **`@meowdeploy/shared` redaction skipped last pattern rule:** Manual array indexing omitted the inline `key=value` pattern (`[8]`). Refactored to typed `[RegExp, string]` tuples iterated via `for...of`.
3. **High-severity `zod <4.6.6` advisory (`GHSA-mrhx-c7xc-m3w5`):** Caught by `npm audit`; upgraded to `zod@^4.6.7` and migrated nested `.default({})` calls to `.prefault({})` and `z.ZodIssueCode.custom` to `'custom'`.
4. **TypeScript ESM Node built-in default imports:** Enabled `esModuleInterop: true` in `tsconfig.base.json`.

### Covered Suites

- `@meowdeploy/shared` config (5 tests)
- `@meowdeploy/shared` paths & symlink guards (4 tests)
- `@meowdeploy/shared` deployment state machine (3 tests)
- `@meowdeploy/shared` RBAC hierarchy (1 test)
- `@meowdeploy/shared` redaction (2 tests)
- `@meowdeploy/shared` typed event bus & safe errors (2 tests)
- `@meowdeploy/logging` ring buffer, filtering, redaction, `0600` file sink rotation (4 tests)

## Part 2 — Security & Database Layer

- **Date:** 2026-12-19
- **Environment:** Linux `7.3.6-17-omarchy` `x86_64`, Node `v26.15.0` (`node:sqlite` / SQLite `3.54.1`), npm `11.21.3`, user `uid=1000(dks)` (no sudo, no Docker)
- **Commands executed:**
  - `npm run build` (`tsc -b tsconfig.json`): **PASS** (0 errors across 4 packages)
  - `npm test` (`node --test packages/*/dist/**/*.test.js`): **PASS** (`37/37` tests, `14/14` suites, `407ms`)
  - `npm audit`: **PASS** (`0 vulnerabilities`)

### Covered Suites Added in Part 2

- `@meowdeploy/security` key management (3 tests: `0600` keyring creation, reload, rotation, fail-closed on corrupt/permissive file, `EnvKeyManager`)
- `@meowdeploy/security` encryption (2 tests: AES-256-GCM random IVs, tamper/AAD-swap rejection, key rotation re-encryption)
- `@meowdeploy/security` passwords & tokens (2 tests: scrypt hash/verify, min/max DoS bounds, malformed hash safety, SHA-256 tokens, HMAC-SHA256 verification)
- `@meowdeploy/security` TOTP (1 test: RFC 6238 Appendix B test vector, replay prevention via `lastUsedStep`, `otpauth://` URI, recovery codes)
- `@meowdeploy/security` SSRF (3 tests: IPv4/IPv6/mapped/NAT64/6to4/metadata blocking, mixed DNS rebinding blocking, redirect hop re-validation, cross-origin `Authorization`/`Cookie` header stripping, streaming byte cap abort)
- `@meowdeploy/database` core, schema, migrations & backup (4 tests: WAL, `0600`, FK enforcement, all 23 tables, savepoints & sync-only guard, checksum drift detection, backup-before-migrate, rollback, online backup, corrupted restore refusal, restore roundtrip, prune retention, traversal guard)
- `@meowdeploy/database` repositories (1 comprehensive integration suite verifying users, hashed sessions, projects/apps + auto environments, AAD-bound env encryption, build/runtime scope isolation, key rotation, transactional deployment state transitions + events, redacted build logs, unique active port allocations, domains/certificates, redacted audit logs, encrypted settings, webhook replay protection)

## Part 3 — HTTP & WebSocket Server (`apps/server`)

- **Date:** 2026-12-19
- **Environment:** Linux `7.3.6-17-omarchy` `x86_64`, Node `v26.15.0` (`node:sqlite` / SQLite `3.54.1`), npm `11.21.3`, user `uid=1000(dks)` (no sudo, no Docker)
- **Commands executed:**
  - `npm run build` (`tsc -b tsconfig.json`): **PASS** (0 errors across 5 packages/apps)
  - `npm test` (`node --test packages/*/dist/**/*.test.js apps/*/dist/**/*.test.js`): **PASS** (`45/45` tests, `15/15` suites, `2.3s`, 0 warnings)
  - `npm audit`: **PASS** (`0 vulnerabilities`)
  - Live `apps/server/dist/main.js` smoke test (temp `MEOWDEPLOY_HOME`, unprivileged port `4197`): **PASS** (`/api/v1/health`, `/api/v1/auth/setup-status`, `700`/`600` file modes, clean `SIGTERM` exit `0`)

### Bugs Found & Fixed During Part 3

1. **`@fastify/rate-limit` `errorResponseBuilder` returned `500` instead of `429`:** Returning a plain object without `statusCode` caused our error handler to classify rate-limit rejections as `500 INTERNAL_ERROR`. Fixed by returning `new RateLimitError(...)` (`PlatformError`, `429 RATE_LIMITED`).
2. **Concurrent TOTP replay race condition:** `updateTotpLastStep` ran outside an atomic conditional update. Added `UsersRepository.claimTotpStep()` (`WHERE totp_last_step IS NULL OR totp_last_step < ?`) and verified with a concurrent `Promise.all` login race test (`[200, 401]`).
3. **Fastify deprecation warning (`FSTDEP023`):** Removed deprecated top-level `disableRequestLogging` option while keeping `logger: false`.

### Covered Suites Added in Part 3

- `apps/server — Part 3 foundation` (8 integration/security tests):
  - First-run setup race (`[201, 409]`), `0600` setup token file creation & cleanup, bad `Origin` rejection
  - Non-loopback setup rejection without token
  - Login cookies (`HttpOnly`, `SameSite=Lax`), timing-safe unknown-user uniform `401`, lockout (`429`) & unlock, logout revocation
  - TOTP 2FA enrollment, `totpRequired: true`, concurrent replay race (`[200, 401]`), one-time recovery codes, disable
  - CSRF enforcement, CORS allowlist, Helmet headers, HSTS omission on HTTP, secret-free validation errors, Bearer CSRF bypass, `@fastify/rate-limit` `429`
  - RBAC hierarchy, owner-only escalation protection, last-owner demote/disable protection, cross-user session isolation, immediate session revocation on disable
  - Projects/Apps CRUD + traversal rejection, env var bulk upsert + build/runtime scope isolation + secret redaction, domain validation + transactional `setPrimary`, honest `501 CAPABILITY_UNAVAILABLE` on unimplemented deploy/rollback, redacted build logs & cancel, encrypted settings redaction + reserved keys, audit log non-disclosure, OpenAPI 3.1 auth gate & schema validity
  - Real TCP + WebSocket upgrade auth (`401`), query-string token rejection (`401`), CSWSH `Origin` rejection (`403`), channel RBAC (`AUTHORIZATION_DENIED`), redacted filtered live `deployment.log` event, ping/pong, live session revocation close (`4401`)

## Part 4 — Process Manager & Supervisor Agent (`@meowdeploy/process-manager`)

- **Date:** 2026-12-19
- **Environment:** Linux `7.3.6-17-omarchy` `x86_64`, Node `v26.15.0`, npm `11.21.3`, user `uid=1000(dks)` (no sudo, no Docker)
- **Commands executed:**
  - `npm run build` (`tsc -b tsconfig.json`): **PASS** (0 errors across 6 packages/apps)
  - `npm test` (`node --test packages/*/dist/**/*.test.js apps/*/dist/**/*.test.js`): **PASS** (`54/54` tests, `19/19` suites, `2.5s`, 0 warnings)
  - `npm audit`: **PASS** (`0 vulnerabilities`)
  - Live `agent-main.js` daemon restart & adoption smoke test (temp `MEOWDEPLOY_HOME`, ports `31400-31420`): **PASS** (`0700`/`0600` socket & token modes, real HTTP app started on `127.0.0.1:31400`, survived `agent-main.js` `SIGTERM`, adopted on exact same PID by second daemon with zero duplicate, cleanly stopped with zero leaked child processes)

### Bugs Found & Fixed During Part 4

1. **Empty `POST /api/v1/apps/:id/stop` & `/restart` body returned `400`:** Fastify passed `body: null` for bodiless `POST` requests while Zod `.optional()` only accepted `undefined`. Fixed by marking body `.nullable().optional()` on both routes.
2. **IPC log test timing assumption:** `waitFor(logs.length > 0)` matched the earlier health-check transition log before the child's stdout `ipc-hello` line flushed. Tightened assertion to wait specifically for `ipc-hello`.

### Covered Suites Added in Part 4

- `@meowdeploy/process-manager — identity & ports` (3 tests: `/proc/<pid>/stat` parsing with spaces/parens/zombies, PID reuse refusal without signaling, unprivileged loopback port allocation skipping busy OS port + concurrent race safety + orphan reconciliation)
- `@meowdeploy/process-manager — health checks & backoff` (2 tests: real HTTP `200`/`503`, TCP, process identity, command arg-array exit/timeout, `HealthMonitor` grace period & thresholds; deterministic `RestartTracker` exponential backoff, `maxRestarts`, policies, stable uptime reset)
- `@meowdeploy/process-manager — supervisor, recovery & Unix IPC` (3 tests: real app lifecycle, env isolation, redacted `0600` logs, duplicate start rejection, `SIGTERM`→`SIGKILL` escalation, crash auto-restart cap; supervisor restart adoption without duplicate spawning + stale/reused PID marking + orphan port release; `AgentServer`/`AgentClient` over `0600` Unix socket, duplicate-daemon refusal, stale socket cleanup, token auth rejection, live start/list/logs/stop)
- `@meowdeploy/process-manager — startup persistence detector` (1 test: real read-only host probe + synthetic `Linger=yes`/`Linger=no`/`crontab` scenarios + safe systemd unit escaping)
- `apps/server` additions: `/api/v1/system/startup` live read-only probe and honest `501` on `/api/v1/processes` and `/api/v1/apps/:id/stop` without a connected supervisor

## Part 5 — Git Provider, Runtime Manager & Build Engine

- **Date:** 2026-12-19
- **Environment:** Linux `7.3.6-17-omarchy` `x86_64`, Node `v26.15.0` (`glibc 2.44`), npm `11.21.3`, user `uid=1000(dks)` (no sudo, no Docker)
- **Commands executed:**
  - `npm run build` (`tsc -b tsconfig.json`): **PASS** (0 errors across 9 packages/apps)
  - `npm test` (`node --test packages/*/dist/**/*.test.js apps/*/dist/**/*.test.js`): **PASS** (`70/70` tests, `28/28` suites, `3.09s`, 0 warnings)
  - `npm audit`: **PASS** (`0 vulnerabilities`)
  - Live `apps/server/dist/main.js` smoke test (temp `MEOWDEPLOY_HOME`, unprivileged port `4198`): **PASS** (`/api/v1/health/details` reports `runtimeManager: 'AVAILABLE'` & `buildCache: 'AVAILABLE'`, `/api/v1/runtimes/system` returns `glibc 2.44` & `node 26.15.0`, `runtimes/` and `build-cache/` at `0700`, clean `SIGTERM` exit `0`)

### Bugs & Security Gaps Caught & Fixed During Part 5

1. **CSRF guard missing on new Part 5 mutating routes:** Added `guards.requireCsrf` to `POST /api/v1/runtimes/install`, `DELETE /api/v1/runtimes/:id`, and `POST /api/v1/build-cache/prune`.
2. **Build-cache test confirmed `installCommand` sensitivity:** Changing `installCommand` between builds properly produced distinct cache keys; updated test to verify identical config triggers a cache hit and skips re-running `installCommand` via sentinel file check.
3. **Strict TypeScript refinements:** Narrowed `HostPlatformInfo.arch`, mutable `startCommand` copy in `BuildEngine`, `StaticKeyManager` argument order in tests, and `Record<string, unknown>` spread for audit metadata.

### Covered Suites Added in Part 5

- `@meowdeploy/shared subprocess runner` (4 tests: env allowlist & `LD_PRELOAD`/master-key blocking, arg-array exec without shell expansion + redacted streaming, cwd containment + timeout + `AbortSignal` + output overflow kill, bounded newline-free line splitting)
- `@meowdeploy/database` additions (`git_credentials` metadata-only & AAD encryption, `repositories` webhook AAD re-bind on provider change, `runtime_versions` uniqueness & referencing application count)
- `@meowdeploy/git-provider` (4 tests: URL/SSRF/ref/SHA validation & provider parsing, `0700` askpass env-only cleanup on error, real local smart-HTTP authenticated Git fetch with exact commit SHA & zero token leaks, pure-Node `.tar`/`.tar.gz`/`.tar.xz`/`.zip` extraction + rejection of traversal/absolute/backslash/hardlink/FIFO/symlink-escape/symlink-parent-write/duplicate/CRC-corruption/bomb/maxEntries)
- `@meowdeploy/runtime-manager` (3 tests: real host + synthetic `glibc`/`musl` parsing, pinned version & `SHASUMS256` validation, full install lifecycle with checksum mismatch rejection before extraction, `glibcMin` rejection, failing smoke test marking `broken`, concurrent install serialization, and `409 ConflictError` blocking removal of referenced runtime)
- `@meowdeploy/build-engine` (3 tests: full framework/lockfile/availability detection matrix + `rootDirectory` traversal rejection, cache key sensitivity + concurrent writers lock safety + symlink-escape skip + stats/prune/clear, real build secret scope isolation + redacted echoed secret + cache hit skipping install + live `current` refusal + `.meowdeploy-release.json` spoof protection + timeout + explicit trusted shell script flag)
- `apps/server` additions (`GET /api/v1/runtimes/system`, `GET /api/v1/runtimes`, `POST /api/v1/runtimes/install`, `DELETE /api/v1/runtimes/:id`, `GET /api/v1/build-cache`, `POST /api/v1/build-cache/prune`, `POST /api/v1/apps/:id/detect` RBAC, `404` missing source, real Vite/npm detect, `409` referenced runtime deletion refusal)

## Part 6 — Atomic Deployment Engine & Rollback (`@meowdeploy/deployment-engine`)

- **Date:** 2026-12-19
- **Environment:** Linux `7.3.6-17-omarchy` `x86_64`, Node `v26.15.0` (`glibc 2.44`), npm `11.21.3`, user `uid=1000(dks)` (no sudo, no Docker)
- **Commands executed:**
  - `npm run build` (`tsc -b tsconfig.json`): **PASS** (0 errors across 10 packages/apps)
  - `npm test` (`node --test packages/*/dist/**/*.test.js apps/*/dist/**/*.test.js`): **PASS** (`75/75` tests, `29/29` suites, `3.93s`, 0 warnings)
  - `npm audit`: **PASS** (`0 vulnerabilities`)
  - Live `agent-main.js` + `apps/server/dist/main.js` multi-process smoke test (temp `MEOWDEPLOY_HOME`, port `4196`, ports `31600-31620`): **PASS** (`/api/v1/health/details` reports `apiServer`, `database`, `authentication`, `processSupervisor`, `runtimeManager`, `buildCache`, `deploymentEngine` all `AVAILABLE`; both exited `0` on `SIGTERM`)

### Bugs Caught & Fixed During Part 6

1. **Candidate process slot FK collision caught during planning:** Solved by adding optional `processKey` slot on `ProcessSupervisor` (defaulting to `appId`) and keeping `runtime_processes.application_id` set to the real app ID, plus deterministic-lock `promoteCandidate`.
2. **Candidate auto-restart lock key:** Switched backoff restart callback in `ProcessSupervisor` from `entry.appId` to `entry.slotKey` so candidate retries/stops stay isolated from the live production slot.
3. **Health check result field & test helper mismatches:** Fixed `check.durationMs` in `DeploymentEngine` and `FileKeyManager.load({ filePath })` in `server.test.ts`.

### Covered Suites Added in Part 6

- `@meowdeploy/shared`: `PREPARING_ENVIRONMENT → PREPARING_RELEASE` zero-build static transition
- `@meowdeploy/process-manager`: candidate slot coexistence alongside live app + zero-PID-restart `promoteCandidate` + old port release
- `@meowdeploy/deployment-engine` (3 end-to-end suites):
  - Static site deploy + atomic `current` symlink promotion
  - Full Node.js v1 deploy (secret isolation + log redaction + `shared/` data) → zero-downtime v2 upgrade (old v1 port released) → failed v3 build preserving v2 → failed v4 HTTP `503` health check stopping candidate/releasing port/preserving v2 → rollback to v1 without rebuild preserving `shared/` data → `listReleases()` verification
  - Concurrent deployment conflict (`409`), cancellation aborting slow build, and startup crash recovery for both interrupted `BUILDING` (marked `FAILED` + dead candidate port released) and interrupted `PROMOTING` (finalized `READY` when `current` already points to target)
- `apps/server`: live `DeploymentEngine` wiring verifying `deploymentEngine: 'AVAILABLE'`, `400` on missing repo (not `501`), `GET /api/v1/apps/:appId/releases`, and HTTP rollback returning `202` and completing `READY`


## Parts 7 & 8 — Ingress, Domains, TLS & `meowdeploy` CLI

- **Date:** 2026-12-19
- **Environment:** Linux `7.3.6-17-omarchy` `x86_64`, Node `v26.15.0`, npm `11.21.3`, user `uid=1000(dks)` (no sudo, no Docker)
- **Commands executed:**
  - `npm run build` (`tsc -b tsconfig.json`): **PASS** (0 errors across 14 workspace packages/apps)
  - `npm test` (`node --test packages/*/dist/**/*.test.js apps/*/dist/**/*.test.js`): **PASS** (`91/91` tests, `33/33` suites, `2.93s`)
  - `npm audit --omit=dev`: **PASS** (`0 vulnerabilities`)
  - Live multi-process smoke test (`agent-main.js` + `apps/server/dist/main.js` + `apps/cli/dist/bin.js` + live user-space ingress HTTP serving & `.meowdeploy-release.json` `404` block + `backup create/verify` + `SIGTERM` exit `0`/`0`): **PASS**

### Bugs Found & Fixed During Verification

1. **`ingress-manager` failover retry on already-ended `GET` requests:** When retrying an idempotent request against a backup target after the first target refused connection, `forwardSingleAttempt` waited on `req.on('end')` instead of calling `proxyReq.end()` immediately, causing a `504`. Fixed listener detachment and immediate `end()` for bodyless/ended requests.
2. **`ingress-manager` timeout precedence during failover:** Preserved `504` on upstream request timeout and `413` on payload overflow instead of failing over to a dead target and returning `502`.
3. **`ingress-manager` half-open WebSocket teardown:** Added `end` event teardown listeners alongside `close`/`error`/`timeout` on both sockets so `activeWebSockets` drops cleanly to `0` on disconnect.
4. **`certificate-manager` early ACME failure recording:** Moved `getOrCreateAcmeAccount`, `createOrder`, and `fetchAuthorization` inside the renewal-failure `try/catch` block so early ACME `5xx` errors preserve existing cert files, record `last_error`, and emit status-changed events.
5. **`domain-manager` test expectation:** Updated non-wildcard `baseDomain` test assertion to reflect intentional `_meowdeploy.<hostname>` verification scoping.
6. **`cli` test config port:** Switched test config override from `0` to unprivileged port `4199`/`8199` to satisfy `PlatformConfigSchema` validation.

### Covered Suites Added in Parts 7 & 8

- `@meowdeploy/ingress-manager` (8 tests: exact/wildcard routing & atomic swap, Host validation & CIDR/forwarded header stripping, bounded rate limiter eviction, HTTP streaming/`413`/`504`/failover/loopback SSRF guard, WebSocket bidirectional proxy & teardown, static serving/SPA/ETag/`304`/Range/`206`/gzip/secret+traversal+symlink blocking, optional TLS/SNI live reload, external proxy detection & config injection blocking)
- `@meowdeploy/domain-manager` (3 tests: hostname/wildcard/preview validation, multi-chunk DNS TXT verification & honest routing guidance, authoritative route building & honest routing-status reconciliation)
- `@meowdeploy/certificate-manager` (3 tests: pure-Node RFC 2986 DER CSR verified by `openssl req -verify` & X.509 bundle validation, atomic `0600` storage & previous backup, full mock RFC 8555 ACME DNS-01 issuance + `badNonce` retry + encrypted creds + renewal failure preservation + honest capabilities)
- `@meowdeploy/cli` (2 tests: usage/help/version/unknown commands/insecure HTTP rejection, full real API + `0600` credentials enforcement + `init`/projects/apps/env/honest `501`/domains/ingress/status/12-check `doctor`/SQLite backup create+verify+restore guard/logout + real `bin.js` subprocess execution)


## Part 9 — Web Dashboard Foundation (`apps/dashboard`, Phase 5A)

- **Date:** 2026-12-19
- **Environment:** Linux `7.3.6-17-omarchy` `x86_64`, Node `v26.15.0`, npm `11.21.3`, Chromium headless shell (Playwright)
- **Commands executed:**
  - `npm run build` (`tsc -b tsconfig.json` + Vite 7 production build): **PASS** (0 errors across all 15 workspace packages/apps; CSS `6.21 kB` gzip, React chunk `17.89 kB` gzip, app chunk `91.06 kB` gzip)
  - `npm --workspace @meowdeploy/dashboard run typecheck`: **PASS** (0 errors)
  - `npm test`: **PASS** (`96/96` tests, `35/35` suites, `4.15s`)
  - `npm audit --omit=dev`: **PASS** (`0 vulnerabilities`)
  - Live `agent-main.js` + `apps/server/dist/main.js` + built `apps/dashboard/dist` Playwright E2E + visual screenshot verification (`1440×900` & `390×844`, light & dark): **PASS** (`0` console errors, `0` CSP violations, `0` page errors, `0` unexpected 5xx)

### Bugs Found & Fixed During Part 9 Verification

1. **Duplicate Fastify `notFoundHandler` registration:** Refactored `dashboard.ts` to export `createDashboardNotFoundHandler(ctx)` passed into `registerRequestContextAndErrors`, keeping a single Fastify `notFoundHandler`.
2. **Vite base64 font inlining violated `font-src 'self'` (12 CSP blocks caught by Playwright):** Set `build.assetsInlineLimit: 0` in `apps/dashboard/vite.config.ts` so every `@fontsource/*` subset emits as a real immutable `/assets/*.woff2` file (`0` CSP violations, CSS gzip shrunk from `19.54 kB` to `6.21 kB`).
3. **Desktop hamburger & drawer close button leaked on `>= 821px`:** `.btn` overrode `.mobile-menu-btn { display: none }`. Increased specificity (`.btn.mobile-menu-btn`) so mobile controls appear strictly on `<= 820px`.
4. **Mobile Host Capabilities table clipped horizontally:** Converted Host Capabilities rows into a responsive CSS grid (`.cap-list`/`.cap-row`) that stacks detail text cleanly at `<= 640px` with zero clipping.
5. **Polished minor layout details:** Fixed `2×2` hairline borders on mobile metrics strip, aligned `Enable auto-deploy flag` checkbox vertically with input midline, removed trailing divider on last release item, and truncated long release IDs on mobile.

### Covered Suites Added in Part 9

- `@meowdeploy/dashboard — pure logic` (3 tests: bounded deduplicating log buffer & filters, cookie/CSRF/API error envelope parsing, deterministic formatting helpers)
- `apps/server — Part 9 repository API & SPA serving` (2 tests: `GET/PUT/DELETE /api/v1/apps/:id/repository` with CSRF/SSRF/ref/audit/404 checks; hardened SPA serving, strict CSP without `unsafe-inline`/`unsafe-eval`, immutable `/assets/*`, JSON `/api/*` 404, dotfile/traversal/symlink-escape blocking)


## Part 10 — Full Dashboard Controls (`apps/dashboard`, Phase 5B)

- **Date:** 2026-12-20
- **Environment:** Linux `7.3.6-17-omarchy` `x86_64`, Node `v26.15.0`, npm `11.21.3`, Chromium headless shell (Playwright)
- **Commands executed:**
  - `npm run build` (`tsc -b tsconfig.json` + Vite 7 production build): **PASS** (`0` errors; CSS `6.51 kB` gzip, React chunk `18.23 kB` gzip, app chunk `110.81 kB` gzip)
  - `npm --workspace @meowdeploy/dashboard run typecheck`: **PASS** (`0` errors)
  - `npm test`: **PASS** (`97/97` tests, `35/35` suites, `4.75s`)
  - `npm audit --omit=dev`: **PASS** (`0 vulnerabilities`)
  - Live `agent-main.js` + `apps/server/dist/main.js` + built `apps/dashboard/dist` Playwright E2E + visual audit (`1440×900` & `390×844`, light & dark): **PASS** (`consoleErrors: 0`, `cspViolations: 0`, `pageErrors: 0`, `unexpected5xx: 0`, `expected4xx: []`)

### Bugs Found & Fixed During Part 10 Verification

1. **Invalid `unless_stopped` restart policy option:** Removed from `types.ts`, `CreateAppModal.tsx`, and `AppDetailPage.tsx` to match `RestartPolicySchema` (`always | on_failure | never`).
2. **Rapid WS-triggered API refetch burst hit `429` rate limit:** Debounced WS refreshes (`250–300ms`) in `DomainsPage`, `IngressPage`, and `ActivityPage`, removed redundant post-reload refetch in `IngressPage`, and switched `IngressPage.load()` to `Promise.allSettled` so independent calls never mask each other.
3. **Spurious `404` on `/process/logs` for brand-new apps:** Guarded the call on `procRes.live !== null || procRes.latestRecord !== null` in `AppDetailPage.tsx` (`expected4xx: []`).
4. **UI polish from screenshot review:** Kept `.panel-header .select` inline, styled `.code-block-bar .btn` for dark console contrast, and capped simultaneous toasts at 3.

### Covered Suites Added in Part 10

- `@meowdeploy/dashboard — pure logic`: added `parseDotenvText` unit test covering comments, blank lines, `export ` prefix, single/double quoting, `=` inside values, duplicate key override, invalid line errors, and the 100-entry bulk limit.


## Part 13 — Backups, No-Sudo Installer, Safe Updater & Security QA

- **Date:** 2026-12-20
- **Environment:** Linux `x86_64`, Node `v26.15.0`, npm `11.21.3`, unprivileged `uid=1000(dks)`
- **Commands executed:**
  - `npm run build`: **PASS** (`tsc -b tsconfig.json` + Vite 7 production build `1746` modules, `0` errors)
  - `npm run typecheck`: **PASS** (`0` errors across all packages, server, CLI, and dashboard)
  - `npm test`: **PASS** (`129/129` tests, `50/50` suites, `0` failures, `0` skipped, `3.68s`)
  - `bash -n scripts/install.sh scripts/uninstall.sh` & `--dry-run` + isolated unprivileged tarball install/uninstall test: **PASS**

### Bugs Found & Fixed During Part 13 Verification

1. **Unhandled rejection on temp-stream cleanup in `createSafeTarGzArchive`:** When `walk()` threw synchronously (e.g., rejecting an escaping symlink), `output.destroy()` triggered an async `ENOENT` error after the test had already cleaned up the temp directory. Fixed by catching `pipeDone` in the cleanup handler and awaiting stream `close` before unlinking the temp archive.
2. **`restoreFullBackupOffline` cross-directory containment:** Copying `stagedDb` into `targetPaths.databaseBackups/.restore-incoming-*.db` before invoking `restoreDatabaseFromBackup` ensures `allowedBaseDir` stays strictly scoped to `targetPaths.root` when restoring to a separate target home directory.
3. **`exportMetadataJson` repository method & field alignment:** Fixed to call `domains.listAll()` and export `runtimeId`.

### Covered Suites Added in Part 13

- `@meowdeploy/backup` (`4` tests: streaming tar.gz + PAX long paths + symlink rejection; DB/volume/full backups + keyring exclusion + offline restore + tamper detection + redacted export; retention pruning protecting last verified backup + symlink guard; `UpdateManager` semver, Ed25519 signature verification, SSRF block, atomic symlink swap, compatibility failure safety, rollback)
- `Part 13 Server APIs — Backups & Updates` (`1` comprehensive test: RBAC, CSRF, backup CRUD/verify, `409` offline DB restore guard, last-backup delete protection, online volume restore with safety backup, full backup + manifest warning, redacted export `no-store`, update status/check/rollback honesty, prune, audit trail without secrets)
- `Part 13 Security & No-Sudo QA Suite` (`7` tests covering auth bypass, setup replay, disabled user, lockout, RBAC/CSRF/Origin, Helmet headers, SSRF matrix + DNS rebinding + redirect, path traversal/symlink/tar-slip/setuid/cmd-injection, webhook forgery, secret leakage, WS authz, multi-tenancy honesty, and static + live unprivileged installer/uninstaller verification)


## Part 14 — End-to-End Acceptance Suite (Workflows A–L) & Release Verification (`v0.1.0`)

- **Date:** 2026-12-20
- **Environment:** Linux `x86_64`, Node `v26.15.0`, npm `11.21.3`, unprivileged `uid=1000(dks)`
- **Commands executed:**
  - `npm run build`: **PASS** (`tsc -b tsconfig.json` + Vite 7 production build `1746` modules, `0` errors)
  - `npm run typecheck`: **PASS** (`0` errors across all packages, server, CLI, and dashboard)
  - `npm run test:acceptance`: **PASS** (`3/3` tests covering all 12 Workflows A–L, `4.18s`)
  - `npm test`: **PASS** (`132/132` tests, `51/51` suites, `0` failures, `0` skipped, `5.84s`)
  - Live isolated unprivileged install smoke test (`scripts/install.sh --from-source . --start` → `/api/v1/health` `200` → `/` dashboard `200` with strict CSP → `supervisor.sock` `srw-------` + `0600` config/keyring/setup-token → `meowdeploy doctor` → `scripts/uninstall.sh --keep-data`): **PASS**

### Bugs Found & Fixed During Part 14 Acceptance Testing

1. **`scripts/install.sh` missing `bin/meowdeploy-agent` wrapper & startup:** Previously `--start` only launched `meowdeploy-server`, leaving the process supervisor daemon unstarted. Added `bin/meowdeploy-agent` (`0700`), opt-in `~/.local/bin` symlink, agent socket wait before server launch, and clean agent+server shutdown in `scripts/uninstall.sh`.
2. **Static site `outputDirectory` ignored when heuristic detector disagreed with explicit `app.type`:** In `packages/build-engine/src/builder.ts`, `detected.appType === 'static' && outputRel` failed to stage `dist/` when a static app used a custom build script without `vite` in `dependencies`. Added optional `appType` to `BuildRequest`, honored `request.appType ?? detected.appType`, and passed `appType: app.type` from `DeploymentEngine`. Verified by Workflow B serving `dist/index.html` and SPA fallback through real `IngressProxyServer`.
