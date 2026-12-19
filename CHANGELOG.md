# Changelog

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
