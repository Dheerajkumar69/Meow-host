# Architecture — MeowDeploy

## Overview

MeowDeploy is designed as a **modular monolith** built in TypeScript using npm workspaces, targeting a single unprivileged Linux VPS account without `sudo`, root, or Docker.

The platform name is configurable (`platformName`, default `MeowDeploy`) and the data directory is configurable (`homeDir`, default `$HOME/.local/share/meowdeploy`).

## Repository Layout (Planned vs Implemented)

```text
meowdeploy/
├── apps/
│   ├── server/              # (Part 3 - IMPLEMENTED) Fastify 5 API + Zod v4 + OpenAPI 3.1 + authenticated WebSocket server
│   └── dashboard/           # (Part 9-10) React + Vite + Tailwind web UI
├── packages/
│   ├── shared/              # (Part 1 - IMPLEMENTED) Config, Zod schemas, state machine, RBAC, path guards, redaction, events, safe subprocess runner
│   ├── logging/             # (Part 1 - IMPLEMENTED) Structured JSON logger, redaction, bounded ring buffer, 0600 file sink
│   ├── security/            # (Part 2 - IMPLEMENTED) Key management, AES-256-GCM, scrypt hashing, TOTP, SSRF protection
│   ├── database/            # (Part 2/5 - IMPLEMENTED) SQLite (node:sqlite), WAL, transactional migrations, backups, repositories (incl. git_credentials, repositories, runtime_versions)
│   ├── process-manager/     # (Part 4 - IMPLEMENTED) Process supervisor, PID identity checks, port allocator, agent IPC, health checks, startup detector
│   ├── git-provider/        # (Part 5 - IMPLEMENTED) URL/SSRF validation, temp 0700 GIT_ASKPASS Git fetch, pure-Node safe tar/tar.gz/tar.xz/zip extraction
│   ├── runtime-manager/     # (Part 5 - IMPLEMENTED) Pinned user-space runtime downloads, SHA-256 verification, glibc checks, smoke tests, ref-count pinning
│   ├── build-engine/        # (Part 5 - IMPLEMENTED) Framework/lockfile detection, arg-array exec, atomic build cache, build/runtime secret isolation
│   ├── deployment-engine/   # (Part 6 - IMPLEMENTED) Deployment state runner, candidate slots, health-gated atomic symlink promotion, rollbacks without rebuild, crash recovery, retention pruning
│   ├── ingress-manager/     # (Part 7) User-space HTTP/WS proxy & writable external proxy detection
│   ├── domain-manager/      # (Part 7) Multi-domain mapping & DNS verification
│   ├── certificate-manager/ # (Part 7) ACME DNS-01 & expiry monitoring
│   ├── scheduler/           # (Part 12) Internal cron scheduler with overlap prevention
│   ├── monitoring/          # (Part 12) /proc metrics, disk stats, notifications
│   └── backup/              # (Part 13) Online SQLite + persistent volume backups & restore
├── cli/                     # (Part 8) meowdeploy CLI & doctor command
├── scripts/                 # (Part 13) No-sudo install.sh & updater
└── docs/                    # Extended operator docs as phases land
```

Only modules with real code and tests are created; empty placeholder packages are intentionally avoided.

## Runtime Filesystem Layout

Under `<MEOWDEPLOY_HOME>` (default `$HOME/.local/share/meowdeploy`, directory mode `0700` where owned exclusively):

```text
~/.local/share/meowdeploy/
├── bin/
├── config/
├── data/
│   ├── platform.db
│   ├── backups/
│   └── encryption/
├── apps/
│   └── <app-id>/
│       ├── source/
│       ├── releases/
│       ├── shared/
│       ├── current -> releases/<release-id>
│       └── logs/
├── runtimes/
├── build-cache/
├── artifacts/
├── temp/
├── logs/
├── certificates/
├── backups/
└── agent/
```

## Core Design Principles

1. **No sudo / no root / no Docker:** Every runtime, database, cache, socket, log, and release lives inside `<MEOWDEPLOY_HOME>`.
2. **Explicit deployment state machine:** All transitions are validated against `DEPLOYMENT_TRANSITIONS` in `@meowdeploy/shared` (`REQUESTED → QUEUED → FETCHING_SOURCE → PREPARING_ENVIRONMENT → INSTALLING_DEPENDENCIES → BUILDING → PREPARING_RELEASE → STARTING_CANDIDATE → HEALTH_CHECK → PROMOTING → READY`, with safe failure/rollback/cancel paths). Builds never mark a deployment `READY` on exit code 0 alone.
3. **Zero native DB addons:** Uses Node's built-in `node:sqlite` (`DatabaseSync`) so installation requires no compiler or system libraries.
4. **Defense in depth for paths and secrets:**
   - Every user/app-derived filesystem path is resolved and verified against an explicit base directory (including symlink target checks where paths exist).
   - Structured logging automatically redacts secret keys and common credential token patterns (Bearer tokens, GitHub/GitLab tokens, private keys, password/secret/token fields).
5. **Bounded memory:** Logs, event queues, and API payloads use explicit ring buffers and limits suited to modest VPS hosts.
6. **Honest capability reporting:** Unavailable capabilities (ports `<1024`, `Linger=no`, single-UID isolation, missing reverse proxy) are explicitly surfaced rather than simulated.
7. **Loopback-first networking:** Internal app ports bind to `127.0.0.1` by default inside a configurable unprivileged range (`31000-31999`), avoiding the host ephemeral range (`32768-60999`).
8. **Modular independence:** The deployment engine stays independent of the dashboard, and the process supervisor runs independently of HTTP requests.
