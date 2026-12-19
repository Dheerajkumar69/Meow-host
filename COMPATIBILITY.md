# Environment Compatibility Report

Generated from live non-privileged inspection of the target workspace host on `2026-12-19` (no `sudo`, no root, no Docker commands executed).

## Host Summary

```text
Operating system:                     Omarchy 4.6.1 (ID_LIKE=arch), Linux 7.3.6-17-omarchy
Architecture:                         x86_64 (GNU libc 2.44)
User:                                 uid=1000(dks) gid=1000(dks) groups=1000(dks),998(wheel)
Home directory:                       /home/dks
Node.js:                              v26.15.0 (via /home/dks/.local/share/mise/shims/node; includes node:sqlite)
npm:                                  11.21.3
Git:                                  2.56.1
Python:                               3.14.10
Available runtimes (unconfigured):    bun, java (mise shims exist; no default version set)
Missing runtimes/package managers:    pnpm, yarn, deno, go, rustc, cargo, php
Utilities:                            curl 8.23.0, tar 1.35, gzip 1.15, unzip, openssl 4.1.1, sqlite3 3.54.1, tmux
Memory:                               15 GiB total (11 GiB available), 7.8 GiB swap
Disk (/mnt/slow workspace):           916 GiB total, 783 GiB available (11% used)
Disk (/home default data dir):        110 GiB total, 79 GiB available (28% used)
Open file limit (ulimit -n):          524288
Max user processes (ulimit -u):       63250
Unprivileged port start:              1024
Ephemeral port range:                 32768-60999
Existing loopback listeners:          127.0.0.1:631, 127.0.0.53:53, 127.0.0.54:53, 127.0.0.1:37581, 127.0.0.1:39947
User service manager:                 systemd --user running (systemd 262); ~/.config/systemd/user writable
Persistent background process support: SSH disconnect survival via user session; loginctl Linger=no
Crontab:                              Not installed
Existing reverse proxy:               None detected (caddy, nginx, traefik all missing)
Outbound network:                     HTTP/2 200 to https://registry.npmjs.org
Writable installation directory:      /home/dks/.local/share (writable)
Unix domain sockets:                  Supported (verified via Node net.createServer)
Cgroup path:                          /user.slice/user-1000.slice/user@1000.service/app.slice/...
Detected limitations:                 No linger (reboot persistence blocked), no ports <1024, no existing reverse proxy, single UID
Supported deployment modes:           Trusted single-user mode (default), user-space ingress (unprivileged port), manual/session-scoped agent
```

## Capability Matrix

| Capability | Status | Details |
| --- | --- | --- |
| Non-root install under `~/.local/share/meowdeploy` | AVAILABLE | Home data directory is writable by `uid=1000(dks)`. |
| Node.js LTS/modern server & build runtime | AVAILABLE | Node `v26.15.0` with native `node:sqlite`, `node:test`, and ESM. |
| npm package installation | AVAILABLE | npm `11.21.3` with verified HTTPS connectivity to `registry.npmjs.org`. |
| Git source fetching | AVAILABLE | Git `2.56.1` installed. |
| Python runtime | AVAILABLE | Python `3.14.10` installed. |
| Unix domain sockets (agent IPC) | AVAILABLE | Verified using Node `net.createServer`. |
| Unprivileged internal app ports (>=1024) | AVAILABLE | `ip_unprivileged_port_start=1024`; default app range `31000-31999` (outside system ephemeral conflict where possible, configurable). |
| `systemd --user` service unit creation | AVAILABLE WITH CONFIGURATION | User manager is running and `~/.config/systemd/user` is writable. |
| Reboot persistence (`Linger=yes`) | BLOCKED BY ADMINISTRATIVE PERMISSIONS | `loginctl show-user dks -p Linger` reports `Linger=no`. An administrator must run `loginctl enable-linger <user>` for true boot persistence. |
| Crontab startup adapter | UNSUPPORTED | `crontab` binary is not installed on this host. |
| Binding public ports 80 / 443 directly | BLOCKED BY ADMINISTRATIVE PERMISSIONS | Unprivileged port start is `1024`. Use integrated user-space ingress (e.g. `:8080`) behind an external proxy/upstream forwarder. |
| Existing reverse proxy auto-config | UNSUPPORTED | Neither `caddy`, `nginx`, nor `traefik` is installed. |
| ACME HTTP-01 / TLS-ALPN-01 directly | BLOCKED BY ADMINISTRATIVE PERMISSIONS | Requires public ports 80/443 routed to the platform. Use DNS-01 or upstream TLS termination instead. |
| Bun / Java / Deno / Go / Rust / PHP builds | OPTIONAL | Not preconfigured on PATH; user-space runtime manager (Part 5) will support pinned downloads where supported by `linux-x64` glibc `2.44`. |
| Strong multi-tenant isolation | BLOCKED BY ADMINISTRATIVE PERMISSIONS | All processes run under a single UID (`1000`). True isolation requires admin-provisioned separate worker accounts or remote workers. |
| Hard CPU/memory cgroup limits | UNSUPPORTED | No delegated memory/CPU enforcement verified for arbitrary user-managed processes; advisory limits and process timeouts will be used. |

## Recommended Initial Defaults for This Host

- **Platform data dir:** `$HOME/.local/share/meowdeploy` (configurable via `MEOWDEPLOY_HOME`)
- **API / Dashboard port:** `127.0.0.1:4100` (configurable)
- **User-space ingress port:** `0.0.0.0:8080` or `127.0.0.1:8080` (defaulting to `127.0.0.1:8080` until explicitly exposed)
- **Internal app port range:** `31000-31999` (loopback-only by default, avoiding the OS ephemeral range `32768-60999`)
- **SQLite engine:** Built-in `node:sqlite` (`DatabaseSync`) — zero native compilation or `node-gyp` toolchain required.
- **Startup mode:** `manual` by default (with optional `systemd --user` session unit when linger is unavailable, honestly documented).
