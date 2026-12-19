# Test Report — MeowDeploy

Updated after each part is built and verified.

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
