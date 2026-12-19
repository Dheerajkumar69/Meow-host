#!/usr/bin/env bash
# MeowDeploy unprivileged installer (no root, no sudo, no Docker).
# Implements Section 23 of masterprompt.md.
set -euo pipefail

SCRIPT_NAME="$(basename "$0")"
DEFAULT_HOME="${MEOWDEPLOY_HOME:-${HOME}/.local/share/meowdeploy}"
MEOW_HOME="$DEFAULT_HOME"
FROM_SOURCE=""
TARBALL=""
TARBALL_SHA256=""
SERVER_PORT="4100"
INGRESS_PORT="8080"
APP_PORT_START="31000"
APP_PORT_END="31999"
MIN_DISK_MB="500"
LINK_BIN="false"
START_SERVER="false"
FORCE_CONFIG="false"
ALLOW_ROOT="false"
DRY_RUN="false"

usage() {
  cat <<EOF
Usage: $SCRIPT_NAME [options]

Unprivileged MeowDeploy installer (never uses sudo or Docker).

Options:
  --home <dir>            Installation directory (default: \$MEOWDEPLOY_HOME or \$HOME/.local/share/meowdeploy)
  --from-source <dir>     Install from a local MeowDeploy source/build checkout
  --tarball <path>        Install from a local release tarball (.tar.gz / .tgz)
  --sha256 <hex>          Expected SHA-256 hex digest (required with --tarball)
  --port <port>           API & dashboard port >= 1024 (default: 4100)
  --ingress-port <port>   User-space ingress port >= 1024 (default: 8080)
  --min-disk-mb <mb>      Minimum free disk space in MiB (default: 500)
  --link-bin              Opt-in: symlink CLI into \$HOME/.local/bin
  --start                 Start server after install and verify /api/v1/health
  --force                 Overwrite existing config/meowdeploy.env
  --allow-root            Explicitly allow running as UID 0 (not recommended)
  --dry-run               Validate environment and print actions without writing
  -h, --help              Show this help message
EOF
}

log_info()  { printf '[install] %s\n' "$*"; }
log_warn()  { printf '[install] WARN: %s\n' "$*" >&2; }
log_error() { printf '[install] ERROR: %s\n' "$*" >&2; }
die()       { log_error "$*"; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --home)          [[ $# -ge 2 ]] || die "--home requires a directory"; MEOW_HOME="$2"; shift 2 ;;
    --from-source)   [[ $# -ge 2 ]] || die "--from-source requires a directory"; FROM_SOURCE="$2"; shift 2 ;;
    --tarball)       [[ $# -ge 2 ]] || die "--tarball requires a file path"; TARBALL="$2"; shift 2 ;;
    --sha256)        [[ $# -ge 2 ]] || die "--sha256 requires a hex digest"; TARBALL_SHA256="$2"; shift 2 ;;
    --port)          [[ $# -ge 2 ]] || die "--port requires a port number"; SERVER_PORT="$2"; shift 2 ;;
    --ingress-port)  [[ $# -ge 2 ]] || die "--ingress-port requires a port number"; INGRESS_PORT="$2"; shift 2 ;;
    --min-disk-mb)   [[ $# -ge 2 ]] || die "--min-disk-mb requires a number"; MIN_DISK_MB="$2"; shift 2 ;;
    --link-bin)      LINK_BIN="true"; shift ;;
    --start)         START_SERVER="true"; shift ;;
    --force)         FORCE_CONFIG="true"; shift ;;
    --allow-root)    ALLOW_ROOT="true"; shift ;;
    --dry-run)       DRY_RUN="true"; shift ;;
    -h|--help)       usage; exit 0 ;;
    *)               die "Unknown option: $1 (use --help)" ;;
  esac
done

# Validate mutually exclusive source options.
if [[ -n "$FROM_SOURCE" && -n "$TARBALL" ]]; then
  die "Specify either --from-source or --tarball, not both."
fi
if [[ -z "$FROM_SOURCE" && -z "$TARBALL" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  CANDIDATE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
  if [[ -f "$CANDIDATE_ROOT/package.json" ]]; then
    FROM_SOURCE="$CANDIDATE_ROOT"
  else
    die "Specify --from-source <dir> or --tarball <path> --sha256 <hex>."
  fi
fi

# Validate unprivileged ports.
validate_port() {
  local label="$1"
  local value="$2"
  [[ "$value" =~ ^[0-9]+$ ]] || die "$label must be an integer port."
  if (( value < 1024 || value > 65535 )); then
    die "$label must be between 1024 and 65535 (no privileged ports)."
  fi
}
validate_port "--port" "$SERVER_PORT"
validate_port "--ingress-port" "$INGRESS_PORT"
if [[ "$SERVER_PORT" == "$INGRESS_PORT" ]]; then
  die "--port and --ingress-port must differ."
fi
[[ "$MIN_DISK_MB" =~ ^[0-9]+$ ]] || die "--min-disk-mb must be a non-negative integer."

# 1. Detect operating system.
OS_NAME="$(uname -s)"
if [[ "$OS_NAME" != "Linux" ]]; then
  die "Unsupported OS '$OS_NAME'. MeowDeploy targets unprivileged Linux hosts."
fi
log_info "OS check passed: $OS_NAME"

# 2. Detect CPU architecture.
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|aarch64|arm64) log_info "Architecture check passed: $ARCH" ;;
  *) die "Unsupported CPU architecture '$ARCH'. Supported: x86_64, aarch64." ;;
esac

# 3. Check user permissions & refuse system prefixes.
CURRENT_UID="$(id -u)"
if [[ "$CURRENT_UID" == "0" && "$ALLOW_ROOT" != "true" ]]; then
  die "Refusing to install as root (UID 0). Run as an unprivileged user, or pass --allow-root explicitly."
fi

case "$MEOW_HOME" in
  /*) ;;
  *) die "--home must be an absolute path (got: '$MEOW_HOME')." ;;
esac

# Normalize trailing slash without resolving missing leaf.
MEOW_HOME="${MEOW_HOME%/}"
[[ -n "$MEOW_HOME" ]] || die "Refusing to install into '/'."

for sys_prefix in /etc /usr /opt /var /bin /sbin /lib /lib64 /boot /root; do
  if [[ "$MEOW_HOME" == "$sys_prefix" || "$MEOW_HOME" == "$sys_prefix/"* ]]; then
    die "Refusing to install into system directory '$MEOW_HOME'."
  fi
done

# 4. Verify runtime compatibility (Node >= 22 + required tools).
command -v node >/dev/null 2>&1 || die "Node.js >= 22 is required but 'node' was not found in PATH."
NODE_VERSION="$(node -v)"
NODE_MAJOR="$(node -e "process.stdout.write(String(process.versions.node.split('.')[0]))")"
if (( NODE_MAJOR < 22 )); then
  die "Node.js >= 22 is required (found $NODE_VERSION)."
fi
if ! node -e "import('node:sqlite').then(()=>process.exit(0)).catch(()=>process.exit(1))" 2>/dev/null; then
  die "Node.js built-in 'node:sqlite' module is unavailable in $NODE_VERSION."
fi
log_info "Node.js check passed: $NODE_VERSION (node:sqlite available)"

for tool in tar gzip sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || die "Required utility '$tool' was not found in PATH."
done
if ! command -v git >/dev/null 2>&1; then
  log_warn "'git' was not found in PATH; Git deployments will require installing git in user space or PATH."
fi

# 5. Check available disk space.
CHECK_PATH="$MEOW_HOME"
while [[ ! -e "$CHECK_PATH" ]]; do
  NEXT="$(dirname "$CHECK_PATH")"
  [[ "$NEXT" == "$CHECK_PATH" ]] && break
  CHECK_PATH="$NEXT"
done
FREE_MB="$(df -Pm "$CHECK_PATH" | awk 'NR==2 { print $4 }')"
if [[ ! "$FREE_MB" =~ ^[0-9]+$ ]]; then
  die "Could not determine free disk space for '$CHECK_PATH'."
fi
if (( FREE_MB < MIN_DISK_MB )); then
  die "Insufficient disk space at '$CHECK_PATH': ${FREE_MB} MiB free, need >= ${MIN_DISK_MB} MiB."
fi
log_info "Disk check passed: ${FREE_MB} MiB free at '$CHECK_PATH'"

# Verify tarball checksum if installing from tarball.
if [[ -n "$TARBALL" ]]; then
  [[ -f "$TARBALL" ]] || die "Tarball not found: '$TARBALL'."
  [[ ! -L "$TARBALL" ]] || die "Refusing to install from symlinked tarball: '$TARBALL'."
  [[ -n "$TARBALL_SHA256" ]] || die "--sha256 is required when installing from --tarball."
  [[ "$TARBALL_SHA256" =~ ^[0-9a-fA-F]{64}$ ]] || die "--sha256 must be a 64-character hex digest."
  ACTUAL_SHA256="$(sha256sum "$TARBALL" | awk '{ print tolower($1) }')"
  EXPECTED_SHA256="$(printf '%s' "$TARBALL_SHA256" | tr '[:upper:]' '[:lower:]')"
  if [[ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]]; then
    die "Tarball SHA-256 mismatch: expected ${EXPECTED_SHA256}, got ${ACTUAL_SHA256}."
  fi
  log_info "Tarball SHA-256 verified."

  # Pre-validate tar archive entries against path traversal and absolute paths.
  while IFS= read -r entry; do
    if [[ "$entry" == /* || "$entry" == *".."* || "$entry" == *"\\"* ]]; then
      die "Refusing unsafe archive entry in tarball: '$entry'."
    fi
  done < <(tar -tzf "$TARBALL")
fi

if [[ -n "$FROM_SOURCE" ]]; then
  FROM_SOURCE="$(cd "$FROM_SOURCE" && pwd)"
  [[ -f "$FROM_SOURCE/package.json" ]] || die "No package.json found in --from-source '$FROM_SOURCE'."
fi

# Probe boot persistence honestly.
detect_boot_persistence() {
  local systemd_ok="no"
  local linger="unknown"
  local crontab_ok="no"
  if command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
    systemd_ok="yes"
  fi
  if command -v loginctl >/dev/null 2>&1; then
    local user_name
    user_name="$(id -un)"
    linger="$(loginctl show-user "$user_name" -p Linger --value 2>/dev/null || printf 'unknown')"
  fi
  if command -v crontab >/dev/null 2>&1; then
    crontab_ok="yes"
  fi
  log_info "Boot persistence probe: systemd_user=${systemd_ok}, Linger=${linger}, crontab=${crontab_ok}"
  if [[ "$systemd_ok" != "yes" || "$linger" != "yes" ]]; then
    log_warn "Automatic boot persistence may require admin to run 'loginctl enable-linger $(id -un)' or use @reboot crontab / manual startup."
  fi
}

if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[dry-run] Would create user-owned directories (0700) under: $MEOW_HOME"
  log_info "[dry-run] Would install release from: ${TARBALL:-$FROM_SOURCE}"
  log_info "[dry-run] Would write config (0600) with port=${SERVER_PORT}, ingress=${INGRESS_PORT}"
  log_info "[dry-run] Would generate encryption keyring (0600), initialize SQLite DB, and create setup token file (0600)"
  if [[ "$LINK_BIN" == "true" ]]; then
    log_info "[dry-run] Would symlink CLI into $HOME/.local/bin/meowdeploy"
  fi
  if [[ "$START_SERVER" == "true" ]]; then
    log_info "[dry-run] Would start server and verify http://127.0.0.1:${SERVER_PORT}/api/v1/health"
  fi
  detect_boot_persistence
  log_info "[dry-run] Completed with no filesystem changes."
  exit 0
fi

# 6. Create user-owned directory structure with 0700 permissions.
umask 077
mkdir -p "$MEOW_HOME"
chmod 700 "$MEOW_HOME"
for subdir in \
  bin config data data/backups data/encryption apps runtimes build-cache \
  artifacts temp logs certificates backups backups/database backups/volume \
  backups/full releases agent; do
  mkdir -p "$MEOW_HOME/$subdir"
  chmod 700 "$MEOW_HOME/$subdir"
done

# Determine release version from source/tarball.
if [[ -n "$FROM_SOURCE" ]]; then
  APP_VERSION="$(node -e "const fs=require('node:fs'); console.log(JSON.parse(fs.readFileSync(process.argv[1],'utf8')).version||'0.1.0')" "$FROM_SOURCE/package.json")"
else
  APP_VERSION="$(node -e "console.log('pkg-' + new Date().toISOString().replace(/[:.]/g,'-'))")"
fi
SAFE_VERSION="$(printf '%s' "$APP_VERSION" | tr -cd 'a-zA-Z0-9._-')"
[[ -n "$SAFE_VERSION" ]] || die "Invalid version identifier derived from release."

RELEASE_DIR="$MEOW_HOME/releases/$SAFE_VERSION"
STAGE_DIR="$MEOW_HOME/releases/.staging-${SAFE_VERSION}-$$"
trap 'rm -rf "$STAGE_DIR"' EXIT
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR"
chmod 700 "$STAGE_DIR"

# 7. Install release safely into staging dir.
if [[ -n "$TARBALL" ]]; then
  log_info "Extracting verified tarball into staging release directory..."
  tar -xzf "$TARBALL" --no-same-owner --no-same-permissions -C "$STAGE_DIR"
  if [[ -f "$STAGE_DIR/package.json" ]]; then
    EXTRACTED_VER="$(node -e "const fs=require('node:fs'); console.log(JSON.parse(fs.readFileSync(process.argv[1],'utf8')).version||'')" "$STAGE_DIR/package.json")"
    if [[ -n "$EXTRACTED_VER" ]]; then
      SAFE_VERSION="$(printf '%s' "$EXTRACTED_VER" | tr -cd 'a-zA-Z0-9._-')"
      RELEASE_DIR="$MEOW_HOME/releases/$SAFE_VERSION"
    fi
  fi
else
  log_info "Copying source release into staging directory (excluding .git and existing data)..."
  (
    cd "$FROM_SOURCE"
    tar --exclude='./.git' --exclude='./.meowdeploy*' --exclude='./data' -cf - .
  ) | tar -xf - --no-same-owner --no-same-permissions -C "$STAGE_DIR"
fi

# Atomic install into releases/<version> (preserve previous releases).
if [[ -d "$RELEASE_DIR" ]]; then
  BACKUP_OLD_RELEASE="$MEOW_HOME/releases/.prev-${SAFE_VERSION}-$$"
  mv "$RELEASE_DIR" "$BACKUP_OLD_RELEASE"
  mv "$STAGE_DIR" "$RELEASE_DIR"
  rm -rf "$BACKUP_OLD_RELEASE"
else
  mv "$STAGE_DIR" "$RELEASE_DIR"
fi

# Atomic symlink flip for <home>/current.
TMP_LINK="$MEOW_HOME/.current.tmp-$$"
ln -sfn "$RELEASE_DIR" "$TMP_LINK"
mv -Tf "$TMP_LINK" "$MEOW_HOME/current"
log_info "Linked current release -> $RELEASE_DIR"

# 8. Install wrapper executables in <home>/bin (0700).
cat > "$MEOW_HOME/bin/meowdeploy" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export MEOWDEPLOY_HOME="\${MEOWDEPLOY_HOME:-$MEOW_HOME}"
exec node "$MEOW_HOME/current/apps/cli/dist/bin.js" "\$@"
EOF
chmod 700 "$MEOW_HOME/bin/meowdeploy"

cat > "$MEOW_HOME/bin/meowdeploy-agent" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export MEOWDEPLOY_HOME="\${MEOWDEPLOY_HOME:-$MEOW_HOME}"
if [[ -f "\$MEOWDEPLOY_HOME/config/meowdeploy.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "\$MEOWDEPLOY_HOME/config/meowdeploy.env"
  set +a
fi
exec node "$MEOW_HOME/current/packages/process-manager/dist/agent-main.js" "\$@"
EOF
chmod 700 "$MEOW_HOME/bin/meowdeploy-agent"

cat > "$MEOW_HOME/bin/meowdeploy-server" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export MEOWDEPLOY_HOME="\${MEOWDEPLOY_HOME:-$MEOW_HOME}"
if [[ -f "\$MEOWDEPLOY_HOME/config/meowdeploy.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "\$MEOWDEPLOY_HOME/config/meowdeploy.env"
  set +a
fi
exec node "$MEOW_HOME/current/apps/server/dist/main.js" "\$@"
EOF
chmod 700 "$MEOW_HOME/bin/meowdeploy-server"

if [[ "$LINK_BIN" == "true" ]]; then
  mkdir -p "$HOME/.local/bin"
  ln -sfn "$MEOW_HOME/bin/meowdeploy" "$HOME/.local/bin/meowdeploy"
  ln -sfn "$MEOW_HOME/bin/meowdeploy-agent" "$HOME/.local/bin/meowdeploy-agent"
  ln -sfn "$MEOW_HOME/bin/meowdeploy-server" "$HOME/.local/bin/meowdeploy-server"
  log_info "Symlinked CLI into $HOME/.local/bin"
fi

# 9. Write default config (0600) without clobbering existing config unless --force.
ENV_FILE="$MEOW_HOME/config/meowdeploy.env"
if [[ ! -f "$ENV_FILE" || "$FORCE_CONFIG" == "true" ]]; then
  cat > "$ENV_FILE" <<EOF
# MeowDeploy configuration (generated by install.sh, mode 0600)
MEOWDEPLOY_HOME=$MEOW_HOME
MEOWDEPLOY_HOST=127.0.0.1
MEOWDEPLOY_PORT=$SERVER_PORT
MEOWDEPLOY_INGRESS_HOST=127.0.0.1
MEOWDEPLOY_INGRESS_PORT=$INGRESS_PORT
MEOWDEPLOY_APP_PORT_START=$APP_PORT_START
MEOWDEPLOY_APP_PORT_END=$APP_PORT_END
MEOWDEPLOY_LOG_LEVEL=info
MEOWDEPLOY_BUILD_CONCURRENCY=1
EOF
  chmod 600 "$ENV_FILE"
  log_info "Wrote default config: $ENV_FILE (0600)"
else
  chmod 600 "$ENV_FILE"
  log_info "Preserved existing config: $ENV_FILE"
fi

# 10. Generate encryption keyring (0600) and initialize SQLite DB if built dist exists.
KEYRING_FILE="$MEOW_HOME/data/encryption/keyring.json"
if [[ -f "$MEOW_HOME/current/packages/security/dist/index.js" && -f "$MEOW_HOME/current/packages/database/dist/index.js" ]]; then
  node --input-type=module - "$MEOW_HOME" "$KEYRING_FILE" <<'NODE_INIT'
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [homeDir, keyringPath] = process.argv.slice(2);
const sec = await import(pathToFileURL(path.join(homeDir, 'current/packages/security/dist/index.js')).href);
const dbMod = await import(pathToFileURL(path.join(homeDir, 'current/packages/database/dist/index.js')).href);

const keyManager = sec.loadKeyManagerFromConfig({ keyringPath, allowCreate: true });
fs.chmodSync(keyringPath, 0o600);

const dbPath = path.join(homeDir, 'data/platform.db');
const backupDir = path.join(homeDir, 'data/backups');
const dbCtx = await dbMod.createDatabaseContext({
  dbPath,
  keyManager,
  backupDir,
  backupBaseDir: homeDir,
});

const userCount = dbCtx.repos.users.count();
if (userCount === 0) {
  const tokenFile = path.join(homeDir, 'config/setup-token');
  if (!fs.existsSync(tokenFile)) {
    const token = crypto.randomBytes(24).toString('base64url');
    fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    fs.chmodSync(tokenFile, 0o600);
  }
}
dbCtx.close();
NODE_INIT
  log_info "Initialized encryption keyring (0600) and SQLite database."
else
  # Minimal secure keyring fallback when installing unbuilt source tree.
  if [[ ! -f "$KEYRING_FILE" ]]; then
    node --input-type=module - "$KEYRING_FILE" <<'NODE_KEY'
import crypto from 'node:crypto';
import fs from 'node:fs';
const keyringPath = process.argv[2];
const now = new Date().toISOString();
const payload = {
  version: 1,
  activeKeyId: 'k1',
  keys: {
    k1: {
      id: 'k1',
      algorithm: 'aes-256-gcm',
      keyBase64: crypto.randomBytes(32).toString('base64'),
      createdAt: now,
    },
  },
};
fs.writeFileSync(keyringPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
fs.chmodSync(keyringPath, 0o600);
NODE_KEY
    log_warn "Release appears unbuilt (missing dist/). Generated keyring; build before starting server."
  fi
fi

# 11. Probe boot persistence.
detect_boot_persistence

# 12. Optional start & health verification.
if [[ "$START_SERVER" == "true" ]]; then
  AGENT_LOG="$MEOW_HOME/logs/install-agent.log"
  AGENT_PID_FILE="$MEOW_HOME/agent/agent.pid"
  AGENT_SOCK="$MEOW_HOME/agent/supervisor.sock"
  SERVER_LOG="$MEOW_HOME/logs/install-server.log"
  PID_FILE="$MEOW_HOME/agent/server.pid"
  touch "$AGENT_LOG" "$SERVER_LOG"
  chmod 600 "$AGENT_LOG" "$SERVER_LOG"

  log_info "Starting MeowDeploy process supervisor agent..."
  nohup "$MEOW_HOME/bin/meowdeploy-agent" >>"$AGENT_LOG" 2>&1 &
  AGENT_PID="$!"
  echo "$AGENT_PID" > "$AGENT_PID_FILE"
  chmod 600 "$AGENT_PID_FILE"

  AGENT_OK="false"
  for _ in $(seq 1 30); do
    if [[ -S "$AGENT_SOCK" ]]; then
      AGENT_OK="true"
      break
    fi
    if ! kill -0 "$AGENT_PID" 2>/dev/null; then
      break
    fi
    sleep 0.25
  done

  if [[ "$AGENT_OK" != "true" ]]; then
    kill "$AGENT_PID" 2>/dev/null || true
    rm -f "$AGENT_PID_FILE"
    die "Agent failed to bind supervisor socket at '$AGENT_SOCK'. Inspect log: $AGENT_LOG"
  fi
  log_info "Agent supervisor ready (pid=$AGENT_PID)."

  log_info "Starting MeowDeploy server on 127.0.0.1:${SERVER_PORT}..."
  nohup "$MEOW_HOME/bin/meowdeploy-server" >>"$SERVER_LOG" 2>&1 &
  SERVER_PID="$!"
  echo "$SERVER_PID" > "$PID_FILE"
  chmod 600 "$PID_FILE"

  HEALTH_OK="false"
  for _ in $(seq 1 30); do
    if node -e "fetch('http://127.0.0.1:${SERVER_PORT}/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
      HEALTH_OK="true"
      break
    fi
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      break
    fi
    sleep 0.5
  done

  if [[ "$HEALTH_OK" != "true" ]]; then
    kill "$SERVER_PID" "$AGENT_PID" 2>/dev/null || true
    rm -f "$PID_FILE" "$AGENT_PID_FILE"
    die "Server failed health verification on http://127.0.0.1:${SERVER_PORT}/api/v1/health. Inspect log: $SERVER_LOG"
  fi
  log_info "API health verified (pid=$SERVER_PID)."
fi

# 13. Print concise access & security guidance.
cat <<EOF

MeowDeploy installed successfully (no sudo, no Docker).
  Home directory : $MEOW_HOME
  Active release : $RELEASE_DIR
  CLI binary     : $MEOW_HOME/bin/meowdeploy
  Agent command  : $MEOW_HOME/bin/meowdeploy-agent
  Server command : $MEOW_HOME/bin/meowdeploy-server
  Config file    : $ENV_FILE (0600)
  API / Dashboard: http://127.0.0.1:${SERVER_PORT}
  Ingress proxy  : http://127.0.0.1:${INGRESS_PORT} (unprivileged user-space)
  Setup token    : $MEOW_HOME/config/setup-token (0600, if first run)

Security reminders:
  - Back up $KEYRING_FILE separately in a secure offline location.
    Full backup bundles intentionally exclude the encryption keyring.
  - Access the dashboard over SSH tunnel or a TLS-terminating reverse proxy.
  - Ports 80/443 are blocked without administrator privileges.
EOF
