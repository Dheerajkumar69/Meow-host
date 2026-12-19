# Security Model — MeowDeploy

## Core Operating Modes

### Mode 1: Trusted Single-User Deployment (Default)

When running without `sudo` or root, every platform component and deployed application executes under the **same Unix UID**.

- Directory separation (`0700` on platform root and sensitive dirs, `0600` on keys/logs/secrets) organizes files and prevents accidental cross-app mistakes or exposure to other local users.
- **Directory permissions do NOT isolate two applications running under the same UID.** Code executed during a build or at runtime by one app can potentially read files, inspect `/proc`, or connect to loopback sockets belonging to another app owned by the same user.
- Therefore, Mode 1 is strictly for applications controlled by the VPS owner or trusted developers.

### Mode 2: Pre-Provisioned Isolated Workers (Planned, Optional)

Future worker adapters will support separately provisioned Unix accounts or remote build/runtime workers created beforehand by a host administrator. MeowDeploy itself will never invoke `sudo` to create users and will fail closed if requested isolation is unavailable.

## Controls Implemented in Part 1

1. **Strict Configuration Validation (`@meowdeploy/shared`):**
   - Zod schemas reject privileged ports (`< 1024`), invalid port ranges, empty/relative home directories, path traversal segments, and unsafe identifiers (`app-id`, `release-id`).
   - Internal application ports default to `127.0.0.1` in range `31000-31999`.
2. **Filesystem Path Traversal & Symlink Guards (`@meowdeploy/shared`):**
   - `resolveSafePath(baseDir, ...segments)` rejects null bytes, absolute override attempts, and any resolved path escaping `baseDir`.
   - `assertPathWithinBase(baseDir, candidatePath)` verifies real paths via `fs.realpathSync` when present (and walks up to the nearest existing ancestor when creating new paths) to block symlink escapes outside the intended root.
   - `ensurePlatformDirectories(homeDir)` initializes directories with restrictive `0700` permissions (and enforces `0700` on sensitive dirs like `data/encryption`, `certificates`, `config`, `agent`).
3. **Structured Log Secret Redaction (`@meowdeploy/logging` & `@meowdeploy/shared`):**
   - Recursive redaction strips values for keys matching secret/password/token/authorization/apiKey/cookie/privateKey/credential/dsn patterns.
   - String redaction masks bearer tokens, URL basic-auth credentials (`scheme://user:pass@host`), PEM private key blocks, and common provider token prefixes (`ghp_`, `github_pat_`, `glpat-`, `sk-`, etc.).
   - File log sink writes with mode `0600` (owner read/write only).
4. **Role-Based Access Control (RBAC) Matrix (`@meowdeploy/shared`):**
   - Defined roles (`owner`, `admin`, `developer`, `read_only`) with explicit permission checks built in from day one before HTTP endpoints exist.
5. **Typed Safe Errors (`@meowdeploy/shared`):**
   - Distinguishes public error messages/codes from internal details so HTTP layers won't accidentally leak stack traces or secrets.

## Controls Implemented in Part 2

1. **Key Management Outside SQLite (`@meowdeploy/security`):** `keyring.json` (`0600`, dir `0700`) written atomically (`fsync` + `rename`), fails closed on missing/corrupt/permissive modes, supports rotation and `MEOWDEPLOY_MASTER_KEY` env override.
2. **Authenticated Encryption with AAD (`@meowdeploy/security`):** AES-256-GCM `v1:<keyId>:<iv>:<tag>:<ct>` with fresh 96-bit IVs and explicit AAD bound to entity context (`env:<appId>:<env>:<scope>:<key>`, `setting:<key>`) to block cross-row ciphertext transplant attacks.
3. **Password Hashing & Token Security (`@meowdeploy/security`):** `crypto.scrypt` (`N=16384, r=8, p=1, keyLen=64`) with timing-safe comparison and 1024-byte DoS guard; raw session/API tokens are never persisted (SHA-256 hashes only); constant-time HMAC-SHA256 verification.
4. **TOTP 2FA (`@meowdeploy/security`):** RFC 6238 compliant with replay protection (`lastUsedStep`) and hashed recovery codes.
5. **SSRF Protection (`@meowdeploy/security`):** Blocks private/loopback/link-local/metadata/CGNAT/reserved IPv4 & IPv6 including IPv4-mapped (`::ffff:...`), NAT64, and 6to4 addresses; re-validates DNS on every redirect hop; strips `Authorization`/`Cookie`/`Proxy-Authorization` on cross-origin redirects; enforces timeouts and streaming byte caps.
6. **Database & Repository Hardening (`@meowdeploy/database`):** SQLite `0600` file and sidecar chmod, `foreign_keys = ON`, `enableDoubleQuotedStringLiterals = false`, `allowExtension = false`, parameterized queries everywhere, checksum-verified migrations with verified backup-before-migrate, redacted `build_logs` and `audit_logs`, strict `build` vs `runtime` env scope queries, and atomic webhook replay rejection.

## Controls Implemented in Part 3

1. **First-Run Owner Setup (`apps/server`):** Atomic `BEGIN IMMEDIATE` transaction prevents concurrent double-claiming; no public registration; requires a `0600` generated or env-supplied setup token whenever `MEOWDEPLOY_SETUP_TOKEN` is set or requests come from non-loopback addresses; deletes the token file on completion.
2. **Dual Authentication & Session Hardening:** Supports `HttpOnly` `SameSite=Lax` cookies (`__Host-md_session` when HTTPS, `md_session` on plain loopback HTTP) and `Authorization: Bearer` opaque API tokens (SHA-256 hashed at rest, returned once). Query-string tokens are rejected everywhere. Includes timing-safe dummy scrypt verification for unknown users, DB-backed failed-login lockout, atomic `claimTotpStep` replay protection, one-time hashed recovery codes, and session revocation on logout, password change, role change, or disablement.
3. **CSRF, CORS, Headers & Rate Limiting:** Cookie-authenticated mutations validate both `Origin`/`Referer` and session-bound HMAC-SHA256 `X-CSRF-Token` (key-rotation safe). Strict CORS allowlist rejects wildcards (`*`). Helmet sets strict CSP (`default-src 'self'`, `frame-ancestors 'none'`), `nosniff`, `DENY`, `no-referrer`, and conditional HSTS (only when HTTPS is enforced). Global and auth-specific `@fastify/rate-limit` rules return `429 RATE_LIMITED`.
4. **RBAC & Secret Non-Disclosure:** Every route enforces `assertPermission` (`owner`, `admin`, `developer`, `read_only`). Non-owners cannot create or modify owners; the last active owner cannot be demoted or disabled. Env var GET endpoints return keys/metadata only (never values); encrypted settings are always redacted; Zod validation errors strip rejected input values; audit logs redact secrets and never persist passwords or tokens.
5. **Authenticated WebSocket Security (`/api/v1/ws`):** Authenticates on HTTP upgrade (rejecting unauthenticated with `401`), enforces CSWSH `Origin` validation for cookie upgrades (`403`), enforces per-channel RBAC, caps message size (`16 KB`), caps connections per user, redacts outgoing event payloads, enforces backpressure limits (`512 KB`), and forcibly closes sockets (`4401`) when sessions expire/revoke or users are disabled.

## Controls Implemented in Part 4

1. **PID Reuse & Signaling Safety (`@meowdeploy/process-manager`):** Parses `/proc/<pid>/stat` using the **last** `')'` (immune to spaces/parens in `comm`) and checks `/proc/<pid>/status` UID + `starttime` clock ticks + zombie state (`Z`). Refuses to adopt or signal any process whose identity does not match.
2. **Process Execution & Env Isolation:** Spawns applications with `shell: false`, explicit argument arrays, optional `cwd` containment checks (`assertPathWithinBase`), detached process groups (`PGID = PID`) for clean `SIGTERM → SIGKILL` teardown, and an explicit allowlisted base environment so platform secrets (`MEOWDEPLOY_MASTER_KEY`, `MEOWDEPLOY_SETUP_TOKEN`) are never inherited.
3. **Loopback-Only Unprivileged Port Allocation:** Strictly rejects ports `< 1024`, binds internal ports to `127.0.0.1` by default, probes live OS socket availability before transactional SQLite allocation, retries races, and reconciles orphaned allocations on recovery.
4. **Unix Domain Socket Agent IPC Security:** Socket directory `0700`, socket file and `agent.token` both `0600`, stale-socket detection with duplicate-daemon refusal, `256 KB` frame size cap, Zod request validation, and constant-time token verification (`constantTimeEqual`).
5. **Honest Startup Persistence Reporting:** Read-only probe checks `systemd --user`, `loginctl Linger`, `~/.config/systemd/user` writability, `crontab`, and `MEOWDEPLOY_PROVIDER_STARTUP` without modifying system files or falsely claiming boot persistence. Unit file rendering rejects newlines/null bytes and enables `NoNewPrivileges=true`.

## Controls Implemented in Part 5

1. **Unified Safe Subprocess Runner (`@meowdeploy/shared`):** `runSafeCommand` always executes with `shell: false`, explicit argument arrays, allowlisted base OS env (`LD_PRELOAD`/`LD_AUDIT`/`MEOWDEPLOY_MASTER_KEY*`/`MEOWDEPLOY_SETUP_TOKEN` stripped), `cwd` containment checks, detached process groups (`SIGTERM → SIGKILL`), timeouts, `AbortSignal` cancellation, dual byte caps (kill-on-overflow), bounded line decoding (`64 KB` max line), and automatic secret redaction on streamed callbacks and captured output.
2. **Git Security (`@meowdeploy/git-provider`):** Rejects `file://`, `ext::`, `fd::`, `ssh://`, leading `-` flags, embedded URL credentials, query/fragment strings, and private/SSRF targets (`validateOutboundUrl`). Hardens Git invocations with `protocol.file.allow=never`, `protocol.ext.allow=never`, `core.hooksPath=/dev/null`, `submodule.recurse=false`, and `http.followRedirects=initial`. Credentials are supplied strictly via ephemeral `0700` `GIT_ASKPASS` helper scripts reading from env vars (never written to URLs or `.git/config`) and deleted unconditionally in `finally`. **Honest note:** Git's internal `libcurl` resolves DNS after pre-flight validation, leaving a narrow TOCTOU DNS-rebinding window.
3. **Pure-Node Safe Archive Extraction (`@meowdeploy/git-provider`):** Validates every entry before writing across `.tar`, `.tar.gz`/`.tgz`, `.tar.xz`/`.txz` (via `xz -dc` with `shell: false`, timeout, and byte cap), and `.zip` (with CRC-32 verification). Blocks `..` traversal, absolute paths, drive letters, backslashes, null bytes, hardlinks, device nodes, FIFOs, duplicate overwrites, decompression bombs (`maxEntries`, `maxFileBytes`, `maxTotalBytes`, `maxCompressionRatio`), and strips `setuid`/`setgid`/`sticky`/world-write bits. Symlinks default to `'reject'` for uploaded archives; `'contained_only'` (for trusted runtime tarballs) enforces relative containment, rejects writes through symlinked ancestor directories, and re-verifies resolved symlink targets.
4. **Runtime Verification & Pinning (`@meowdeploy/runtime-manager`):** Requires exact pinned semver versions, checks host `glibc`/arch compatibility before downloading, verifies SHA-256 digests with `crypto.timingSafeEqual` before extraction, runs a real binary smoke test (`--version`/`version`) before atomic promotion, serializes concurrent installs, and blocks overwriting or deleting runtimes referenced by any application (`409`).
5. **Build Isolation & Atomic Cache (`@meowdeploy/build-engine`):** Strictly isolates `build` vs. `runtime` env vars (runtime secrets passed only for redaction, never injected), separates arg-array commands (`shell: false`) from explicitly flagged user shell scripts (`trustedProjectCode: true`), refuses to build directly into the live `current` symlink target, overwrites `.meowdeploy-release.json` with platform metadata, and uses `O_EXCL` lockfiles + atomic temp-dir swaps for concurrent build cache safety.
6. **API Containment (`apps/server`):** Mutating `/api/v1/runtimes*` and `/api/v1/build-cache/prune` endpoints enforce RBAC (`runtimes:write`) and CSRF checks. `POST /api/v1/apps/:id/detect` strictly inspects only that application's own `source` directory (never accepts arbitrary host paths).

## Controls Implemented in Part 6

1. **Candidate Process Slot & Atomic Promotion (`@meowdeploy/process-manager` & `@meowdeploy/deployment-engine`):** Candidate processes run on separate loopback ports under `processKey = candidate:<releaseId>` while keeping `runtime_processes.application_id` FK-valid. `promoteCandidate` acquires slot locks in deterministic sorted order to prevent deadlocks, verifies candidate liveness via PID+`starttime`, flips the `current` symlink atomically via relative temp symlink + POSIX `rename(2)`, promotes the port allocation `'candidate' → 'app'`, and restores the previous symlink if promotion or DB update fails.
2. **Health-Gated Promotion & Release Preservation:** Deployments never transition to `READY` on build exit code `0` alone. Failed builds, failed candidate health checks, or cancellations tear down the candidate process, release its candidate port, and preserve the live `current` symlink, running process, and `shared/` data directory. Retention pruning strictly protects `current`, the immediate previous healthy release, and any active deployment target.
3. **End-to-End Secret Scope Separation:** Build execution receives only `scope = 'build'` variables (passing `scope = 'runtime'` values exclusively for redaction); candidate/runtime execution receives `scope = 'runtime'` variables plus `MEOWDEPLOY_RELEASE_ID`, `MEOWDEPLOY_APP_ID`, and `MEOWDEPLOY_SHARED_DIR`. All persisted `build_logs` and streamed WebSocket `deployment.log` events redact both build and runtime secrets.
4. **Crash Recovery & Cancel Guard:** Startup recovery reconciles active DB rows cleanly (`PROMOTING` finalized to `READY` only if `current` already points to the target release; all other interrupted states transition to `FAILED` and release orphaned candidate ports). Cancellation is rejected once `PROMOTING` begins to preserve atomicity.

## Controls Planned for Subsequent Parts

- **Part 11:** Webhook HMAC signature verification, replay protection, repository identity validation.
- **Part 13:** Full automated security test suite covering auth bypass, authz bypass, CSRF, SSRF, path traversal, malicious archives, symlinks, command injection, webhook forgery, secret/log leakage, and unauthenticated WebSockets.


## Part 7 & Part 8 Security Controls

- **Reverse proxy forwarded-header spoofing:** `trustUpstreamProxy` defaults to `false`; untrusted client-supplied `X-Forwarded-*`, `Forwarded`, and `X-Real-IP` headers are stripped and regenerated from the peer socket.
- **Ingress upstream SSRF guard:** Proxy routes restrict upstream targets to loopback addresses (`127.0.0.1`/`::1`) and unprivileged ports (`1024–65535`) by default.
- **Static site containment:** Blocks `.meowdeploy-release.json`, dotfiles (except `/.well-known`), null bytes, backslashes, percent-encoded traversal, and symlinks escaping the real release root.
- **TLS/ACME credential security:** DNS-01 provider credentials and ACME account keys are encrypted with AES-256-GCM bound to domain-specific AAD and stored via `KeyManager`; private keys and cert files are written atomically with `0600` permissions inside `0700` directories.
- **External proxy safety:** Detection checks actual `W_OK` permissions without `sudo`; generated Caddy/Nginx/Traefik snippets validate hostnames/upstreams against config injection.
- **CLI credential & transport hygiene:** Plaintext `http://` to non-loopback hosts is rejected unless `--allow-insecure-http` is explicitly passed; credentials are stored atomically with `0600` permissions inside a `0700` dir and refused if group/world-readable; tokens and secret env values are never echoed to stdout/stderr.


## Part 9 — Dashboard & Same-Origin SPA Security Controls

- **Strict Content Security Policy (zero `'unsafe-inline'`, zero `'unsafe-eval'`):** `script-src 'self'`, `style-src 'self'`, `font-src 'self'`, `img-src 'self' data:`, `connect-src 'self'`, `form-action 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'self'`.
- **Self-hosted assets & external theme bootstrap:** `@fontsource/inter` and `@fontsource/jetbrains-mono` are emitted as separate `/assets/*.woff2` files (`assetsInlineLimit: 0`) so `font-src 'self'` never needs `data:`. Theme initialization runs via `/theme-init.js` (stores theme preference only, never secrets).
- **Session & CSRF hygiene:** No auth tokens or secrets are ever placed in `localStorage`/`sessionStorage` or WebSocket query strings. The browser authenticates via `HttpOnly`, `SameSite=Lax` cookies and sends `X-CSRF-Token` on all mutating API requests. WebSocket close code `4401` immediately clears session state without retry loops.
- **Hardened static SPA handler (`apps/server/src/plugins/dashboard.ts`):** Canonicalizes `dashboardDistDir` with `fs.realpathSync`, rejects null bytes/backslashes/`..`/dotfiles before path normalization, verifies symlink containment via `realpathSync`, sets `X-Content-Type-Options: nosniff`, immutable caching only on `/assets/*`, `no-cache` on `index.html`, and preserves JSON `404` for all `/api/*` routes.
- **Repository link SSRF & secret preservation:** `PUT /api/v1/apps/:id/repository` enforces CSRF + `apps:write`, validates URLs with `validateGitRemoteUrl({ allowInsecureHttp: false, allowPrivateHosts: false })` (blocking `http:`, `file:`, embedded credentials, and loopback/private/metadata targets), validates refs with `validateGitRef()`, records audit events, and preserves existing encrypted webhook secrets on update.


## Part 13 — Backups, No-Sudo Installer, Signed Updater & Security QA

- **Encryption keyring separation:** Full backup bundles (`kind: 'full'`) explicitly exclude `data/encryption/keyring.json` and record `includesEncryptionKey: false` in `manifest.json`. Verification fails if any key file is detected inside a bundle. There is no HTTP endpoint to export the keyring.
- **Bounded-memory integrity & symlink defense:** `packages/database/src/backup.ts` hashes files using fixed 64 KiB chunked reads (`sha256File`) and async streaming (`sha256FileStream`) and rejects symlinks via `lstatSync` in verify, restore, and prune operations.
- **Streaming tar.gz security (`@meowdeploy/backup`):** Pure-Node POSIX/USTAR writer with PAX long-path support, zero shell interpolation, `0600` atomic writes, setuid/setgid/sticky/world-write bit stripping, symlink containment enforcement, and full pre-restore manifest per-file SHA-256 verification.
- **Safe restore & retention:** Live SQLite DB/full backup restores return `409 Conflict` from the API with the exact offline CLI command (`meowdeploy backup restore <id> --yes`) to prevent WAL corruption. Volume restores run online with pre-restore safety backups and atomic directory swap + rollback. Retention pruning and `deleteBackup` unconditionally protect the last verified backup per group.
- **Redacted metadata export:** `GET /api/v1/backups/export` (`Cache-Control: no-store`) exports structural metadata only — never environment values, credentials, password hashes, tokens, or encryption keys.
- **Safe signed updater (`UpdateManager`):** Versioned-release layout (`releases/<version>` + atomic `current` symlink flip), SSRF-protected HTTPS manifest check (`safeFetch`), constant-time SHA-256 + Ed25519 signature verification (fails closed by default), mandatory pre-update verified backup, compatibility checks before swap, and atomic rollback without overwriting running binaries.
- **No-sudo installer (`scripts/install.sh` / `uninstall.sh`):** Rejects UID 0 by default, rejects system prefixes (`/etc`, `/usr`, `/opt`, `/var`, `/bin`, `/sbin`, `/lib`), requires SHA-256 for tarball installs, pre-validates archive entries against traversal, enforces `0700`/`0600` modes, and never invokes `sudo` or `docker`.
- **Section 26 Security QA Suite (`apps/server/src/__tests__/security-suite.test.ts`):** Automated tests covering auth bypass, setup replay, brute-force lockout, RBAC/CSRF/Origin enforcement, SSRF (loopback/RFC1918/metadata/IPv6-mapped/`file://`/DNS rebinding/redirects), path traversal, symlink escapes, malicious archives, command injection metacharacters, webhook forgery, secret leakage, unauthenticated/unauthorized WebSocket access, multi-tenancy honesty, and end-to-end unprivileged installer verification.
