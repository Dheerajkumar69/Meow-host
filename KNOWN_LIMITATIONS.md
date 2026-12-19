# Known Limitations

All items below reflect real verified constraints of the no-sudo, no-Docker architecture and the current host environment (`Omarchy 4.6.1`, `uid=1000(dks)`).

1. **No strong multi-tenant isolation under a single UID:**
   Applications running under the same Unix account can technically access each other's files, `/proc` metadata, and loopback ports. Mode 1 is suitable only for trusted workloads.
2. **Build/runtime secret boundary caveat:**
   While MeowDeploy separates build-time and runtime environment variable scopes by configuration and defaults to excluding production secrets from builds, untrusted build code running under the same UID is not strongly sandboxed from reading platform-accessible files on disk.
3. **Cannot bind TCP ports 80 or 443 without privileges:**
   The host enforces `ip_unprivileged_port_start=1024`. Public HTTP/HTTPS requires either an upstream reverse proxy forwarding to MeowDeploy's unprivileged ingress port (e.g., `8080`) or admin-granted port capability outside MeowDeploy.
4. **Reboot persistence currently blocked on this host:**
   `loginctl show-user dks -p Linger` reports `Linger=no`, and `crontab` is not installed. Until an administrator enables lingering (`loginctl enable-linger <user>`), reboot recovery is unavailable and `manual` / session-scoped startup mode is used.
5. **No pre-existing reverse proxy detected:**
   Neither `caddy`, `nginx`, nor `traefik` is installed. MeowDeploy will rely on its own integrated user-space ingress (Part 7) unless the operator configures an external proxy.
6. **Hard CPU/memory limits unavailable:**
   No delegated cgroup enforcement for arbitrary user-owned app processes is assumed. The platform uses advisory monitoring, build concurrency caps, log caps, and process timeouts instead.
7. **ACME HTTP-01 / TLS-ALPN-01 unavailable without port 80/443 routing:**
   User-space TLS will target DNS-01 challenges (with encrypted provider credentials) or upstream TLS termination.
8. **Git `libcurl` pre-flight DNS TOCTOU window:**
   `validateOutboundUrl` checks Git remote hostnames/IPs before spawning `git`, but Git's internal `libcurl` performs its own DNS lookup afterward. Combined with `protocol.file.allow=never` and `protocol.ext.allow=never`, this blocks unsafe protocols and static SSRF targets, though a determined DNS-rebinding attacker remains a known limitation.
9. **`.tar.xz` extraction depends on system `xz`:**
   Official Node.js Linux archives use `.tar.xz`. Node has no built-in LZMA decoder, so `.tar.xz` streams through `/usr/bin/xz -dc` (`shell: false`, strict byte cap and timeout) into the pure-Node tar validator. Hosts without `xz` cannot extract `.tar.xz` archives.
10. **Python and Java managed runtime downloads:**
    Official portable builds for Python (`python-build-standalone`) and Java (Adoptium Temurin) do not share a single stable URL pattern per semver; their adapters report this honestly (`501`) and support host detection or verified `customSource` metadata.
11. **Current implementation scope (`v0.1.0`, Parts 1–14 complete):**
    All 14 parts (Master Phases 0–9) are implemented and tested: `shared`, `logging`, `security`, `database` (migrations v1–v3 + `BackupsRepository`), `process-manager`, `git-provider`, `runtime-manager`, `build-engine`, `deployment-engine`, `ingress-manager`, `domain-manager`, `certificate-manager`, `scheduler`, `monitoring`, `backup`, `scripts/install.sh`/`uninstall.sh` (including `bin/meowdeploy-agent`), `apps/server`, `apps/cli`, `apps/dashboard`, the Section 26 security suite, and the Workflows A–L acceptance suite.
12. **Git provider authentication & fork PR isolation:**
    Part 11 authenticates with encrypted scoped provider tokens (PAT / project access token / app password) rather than pre-registered OAuth App credentials. GitHub fine-grained PATs do not return `x-oauth-scopes`, so the UI notes this honestly. Fork pull request auto-builds are disabled in `trusted_single_user` mode because untrusted build scripts share the platform UID.
13. **Service adapters & notification email on this host:**
    Native user-space SQLite is fully operational (`0600` WAL, `PRAGMA quick_check`, verified online backup). `postgres`, `initdb`, `redis-server`, and `valkey-server` are not installed on this host, so PostgreSQL and Redis/Valkey report `UNSUPPORTED` for native provisioning while encrypted `external` connections work. Email SMTP delivery is deferred (Webhook HMAC-SHA256, Discord, and Telegram are live).
14. **Backups & safe updater boundaries (Part 13):**
    Full backup bundles exclude `data/encryption/keyring.json` by design; operators must back up the keyring separately offline. Live SQLite database and full-bundle restores are blocked over HTTP (`409`) and require stopping the server and running `meowdeploy backup restore <id> --yes`. Automatic off-site object storage (S3/R2/B2) upload is not yet implemented. The safe updater requires a `versioned_release` layout installed via `scripts/install.sh` (reports `source_checkout` honestly in dev checkouts), and no default hosted `updateManifestUrl` is hardcoded.
