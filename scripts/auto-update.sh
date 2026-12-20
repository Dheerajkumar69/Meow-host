#!/usr/bin/env bash
# MeowDeploy safe self-updater (no root, no sudo, no Docker).
# - Syncs MeowDeploy code from GitHub (branch tip or latest v* release tag).
# - Builds into an isolated staging release dir without touching live files or data/.
# - Takes a verified online SQLite backup before restarting.
# - Flips the `current` symlink atomically into releases/<version>-<short-sha>.
# - Restarts meowdeploy-server (and meowdeploy-agent only if core agent code changed).
#   Because MEOWDEPLOY_STOP_APPS_ON_SHUTDOWN defaults to false, deployed apps stay online.
# - Automatically rolls back `current` and restarts the previous server if health check fails.
set -euo pipefail
umask 077

SCRIPT_NAME="$(basename "$0")"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_REPO="$(cd "$SCRIPT_DIR/.." && pwd)"
MEOW_HOME="${MEOWDEPLOY_HOME:-${HOME}/.local/share/meowdeploy}"
REPO_DIR="$DEFAULT_REPO"
BRANCH="main"
MODE="branch"
KEEP_RELEASES="5"
KEEP_BACKUPS="10"
FORCE_AGENT_RESTART="false"
FORCE_REBUILD="false"
DRY_RUN="false"

usage() {
  cat <<EOF
Usage: $SCRIPT_NAME [options]

Safe no-sudo self-updater for MeowDeploy.

Options:
  --home <dir>        MeowDeploy home directory (default: \$MEOWDEPLOY_HOME or \$HOME/.local/share/meowdeploy)
  --repo <dir>        Git checkout directory (default: parent of scripts/)
  --branch <name>     Branch to track in branch mode (default: main)
  --releases          Track latest v* Git tag (GitHub Releases) instead of branch tip
  --keep <n>          Number of release directories to keep (default: 5, min: 2)
  --keep-backups <n>  Number of pre-update DB backups to keep (default: 10, min: 2)
  --restart-agent     Always restart meowdeploy-agent (deployed apps stay running and re-adopt)
  --force             Rebuild & deploy even if target commit matches current deployed SHA
  --dry-run           Check remote and print planned actions without changing anything
  -h, --help          Show this help message
EOF
}

log_info()  { printf '[auto-update %s] %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*"; }
log_warn()  { printf '[auto-update %s] WARN: %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*" >&2; }
log_error() { printf '[auto-update %s] ERROR: %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*" >&2; }
die()       { log_error "$*"; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --home)          [[ $# -ge 2 ]] || die "--home requires a directory"; MEOW_HOME="$2"; shift 2 ;;
    --repo)          [[ $# -ge 2 ]] || die "--repo requires a directory"; REPO_DIR="$2"; shift 2 ;;
    --branch)        [[ $# -ge 2 ]] || die "--branch requires a branch name"; BRANCH="$2"; shift 2 ;;
    --releases)      MODE="releases"; shift ;;
    --keep)          [[ $# -ge 2 ]] || die "--keep requires a number"; KEEP_RELEASES="$2"; shift 2 ;;
    --keep-backups)  [[ $# -ge 2 ]] || die "--keep-backups requires a number"; KEEP_BACKUPS="$2"; shift 2 ;;
    --restart-agent) FORCE_AGENT_RESTART="true"; shift ;;
    --force)         FORCE_REBUILD="true"; shift ;;
    --dry-run)       DRY_RUN="true"; shift ;;
    -h|--help)       usage; exit 0 ;;
    *)               die "Unknown option: $1 (use --help)" ;;
  esac
done

[[ "$KEEP_RELEASES" =~ ^[0-9]+$ ]] && (( KEEP_RELEASES >= 2 )) || die "--keep must be an integer >= 2."
[[ "$KEEP_BACKUPS" =~ ^[0-9]+$ ]] && (( KEEP_BACKUPS >= 2 )) || die "--keep-backups must be an integer >= 2."

for tool in git node npm tar sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || die "Required tool '$tool' not found in PATH."
done

[[ -d "$REPO_DIR/.git" ]] || die "Not a git repository: '$REPO_DIR'."
[[ -L "$MEOW_HOME/current" ]] || die "Expected versioned install with symlink '$MEOW_HOME/current'. Run scripts/install.sh first."
[[ -x "$MEOW_HOME/bin/meowdeploy-server" ]] || die "Missing '$MEOW_HOME/bin/meowdeploy-server'."

REPO_DIR="$(cd "$REPO_DIR" && pwd)"
MEOW_HOME="${MEOW_HOME%/}"

# Prevent overlapping cron runs.
LOCK_DIR="$MEOW_HOME/agent"
mkdir -p "$LOCK_DIR" "$MEOW_HOME/logs" "$MEOW_HOME/data/backups"
LOCK_FILE="$LOCK_DIR/auto-update.lock"
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    log_info "Another update is already running; skipping."
    exit 0
  fi
else
  LOCK_MKDIR="$LOCK_DIR/.auto-update.lock.d"
  if ! mkdir "$LOCK_MKDIR" 2>/dev/null; then
    log_info "Another update is already running; skipping."
    exit 0
  fi
  trap 'rmdir "$LOCK_MKDIR" 2>/dev/null || true' EXIT
fi

# Read server port from config (default 4100).
SERVER_PORT="4100"
ENV_FILE="$MEOW_HOME/config/meowdeploy.env"
if [[ -f "$ENV_FILE" ]]; then
  CFG_PORT="$(grep -E '^MEOWDEPLOY_PORT=' "$ENV_FILE" | tail -n1 | cut -d= -f2- | tr -d '[:space:]' || true)"
  if [[ "$CFG_PORT" =~ ^[0-9]+$ ]]; then
    SERVER_PORT="$CFG_PORT"
  fi
fi

# Fetch remote updates safely without touching working tree files.
if [[ "$MODE" == "releases" ]]; then
  log_info "Fetching release tags from origin..."
  git -C "$REPO_DIR" fetch --quiet --tags --prune origin
  TARGET_REF="$(git -C "$REPO_DIR" tag -l 'v*' --sort=-v:refname | head -n1 || true)"
  [[ -n "$TARGET_REF" ]] || die "No release tags matching 'v*' found on origin."
  TARGET_SHA="$(git -C "$REPO_DIR" rev-parse "${TARGET_REF}^{commit}")"
  TARGET_LABEL="$TARGET_REF"
else
  log_info "Fetching origin/$BRANCH..."
  git -C "$REPO_DIR" fetch --quiet --prune origin "$BRANCH"
  TARGET_SHA="$(git -C "$REPO_DIR" rev-parse "origin/${BRANCH}^{commit}")"
  TARGET_LABEL="$BRANCH"
fi

SHORT_SHA="${TARGET_SHA:0:7}"
STATE_FILE="$MEOW_HOME/releases/.last-deployed-sha"
CURRENT_SHA=""
if [[ -f "$STATE_FILE" ]]; then
  CURRENT_SHA="$(tr -d '[:space:]' < "$STATE_FILE")"
fi

if [[ "$FORCE_REBUILD" != "true" && -n "$CURRENT_SHA" && "$CURRENT_SHA" == "$TARGET_SHA" ]]; then
  log_info "Already up to date at $TARGET_LABEL ($SHORT_SHA)."
  exit 0
fi

PREV_TARGET="$(readlink -f "$MEOW_HOME/current")"
[[ -d "$PREV_TARGET" ]] || die "Current release target does not exist: '$PREV_TARGET'."

PKG_VERSION="$(git -C "$REPO_DIR" show "${TARGET_SHA}:package.json" | node -e "const d = JSON.parse(require('node:fs').readFileSync(0,'utf8')); console.log(d.version || '0.1.0');")"
SAFE_VERSION="$(printf '%s' "$PKG_VERSION" | tr -cd 'a-zA-Z0-9._-')"
RELEASE_NAME="${SAFE_VERSION}-${SHORT_SHA}"
RELEASE_DIR="$MEOW_HOME/releases/$RELEASE_NAME"

# Determine whether package-lock.json or agent-related packages changed.
LOCKFILE_CHANGED="true"
AGENT_CHANGED="$FORCE_AGENT_RESTART"
if [[ -n "$CURRENT_SHA" ]] && git -C "$REPO_DIR" cat-file -e "${CURRENT_SHA}^{commit}" 2>/dev/null; then
  if git -C "$REPO_DIR" diff --quiet "$CURRENT_SHA" "$TARGET_SHA" -- package-lock.json package.json; then
    LOCKFILE_CHANGED="false"
  fi
  if [[ "$AGENT_CHANGED" != "true" ]]; then
    if ! git -C "$REPO_DIR" diff --quiet "$CURRENT_SHA" "$TARGET_SHA" -- \
      packages/process-manager packages/database packages/shared packages/security packages/logging; then
      AGENT_CHANGED="true"
    fi
  fi
elif [[ -f "$PREV_TARGET/package-lock.json" ]]; then
  PREV_LOCK_HASH="$(sha256sum "$PREV_TARGET/package-lock.json" | awk '{print $1}')"
  NEXT_LOCK_HASH="$(git -C "$REPO_DIR" show "${TARGET_SHA}:package-lock.json" | sha256sum | awk '{print $1}')"
  if [[ "$PREV_LOCK_HASH" == "$NEXT_LOCK_HASH" ]]; then
    LOCKFILE_CHANGED="false"
  fi
fi

if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[dry-run] Update available: ${CURRENT_SHA:-unknown} -> $TARGET_LABEL ($TARGET_SHA)"
  log_info "[dry-run] Would stage & build: $RELEASE_DIR (lockfile_changed=$LOCKFILE_CHANGED, restart_agent=$AGENT_CHANGED)"
  log_info "[dry-run] Would take verified SQLite backup into $MEOW_HOME/data/backups/"
  log_info "[dry-run] Would flip $MEOW_HOME/current -> $RELEASE_DIR and restart meowdeploy-server (auto-rollback on health failure)"
  log_info "[dry-run] Deployed apps stay running (MEOWDEPLOY_STOP_APPS_ON_SHUTDOWN is false by default)."
  exit 0
fi

# Helpers for safe PID verification and health checks.
pid_matches() {
  local pid="$1"
  local needle="$2"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  if [[ -r "/proc/$pid/cmdline" ]]; then
    tr '\0' ' ' < "/proc/$pid/cmdline" | grep -Fq "$needle"
    return $?
  fi
  return 0
}

stop_service_pid() {
  local pid_file="$1"
  local needle="$2"
  if [[ ! -f "$pid_file" ]]; then
    return 0
  fi
  local pid
  pid="$(tr -d '[:space:]' < "$pid_file" || true)"
  if ! pid_matches "$pid" "$needle"; then
    return 0
  fi
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 40); do
    if ! kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
    sleep 0.25
  done
  kill -KILL "$pid" 2>/dev/null || true
  sleep 0.25
}

wait_for_health() {
  local port="$1"
  local pid="$2"
  for _ in $(seq 1 40); do
    if node -e "fetch('http://127.0.0.1:${port}/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
      return 0
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      return 1
    fi
    sleep 0.5
  done
  return 1
}

flip_current_symlink() {
  local target="$1"
  local tmp_link="$MEOW_HOME/.current.tmp-$$"
  ln -sfn "$target" "$tmp_link"
  mv -Tf "$tmp_link" "$MEOW_HOME/current"
}

start_server() {
  local server_log="$MEOW_HOME/logs/server.log"
  local pid_file="$MEOW_HOME/agent/server.pid"
  touch "$server_log"
  chmod 600 "$server_log"
  nohup "$MEOW_HOME/bin/meowdeploy-server" >>"$server_log" 2>&1 </dev/null &
  local new_pid="$!"
  echo "$new_pid" > "$pid_file"
  chmod 600 "$pid_file"
  echo "$new_pid"
}

start_agent() {
  local agent_log="$MEOW_HOME/logs/agent.log"
  local pid_file="$MEOW_HOME/agent/agent.pid"
  touch "$agent_log"
  chmod 600 "$agent_log"
  nohup "$MEOW_HOME/bin/meowdeploy-agent" >>"$agent_log" 2>&1 </dev/null &
  local new_pid="$!"
  echo "$new_pid" > "$pid_file"
  chmod 600 "$pid_file"
  for _ in $(seq 1 40); do
    if [[ -S "$MEOW_HOME/agent/supervisor.sock" ]] && kill -0 "$new_pid" 2>/dev/null; then
      return 0
    fi
    if ! kill -0 "$new_pid" 2>/dev/null; then
      return 1
    fi
    sleep 0.25
  done
  return 1
}

# 1. Stage new release from git objects (leaves repo working tree and live release untouched).
STAGE_DIR="$MEOW_HOME/releases/.staging-${RELEASE_NAME}-$$"
cleanup_stage() {
  if [[ -n "${STAGE_DIR:-}" && -d "$STAGE_DIR" ]]; then
    rm -rf "$STAGE_DIR"
  fi
  if [[ -n "${LOCK_MKDIR:-}" && -d "$LOCK_MKDIR" ]]; then
    rmdir "$LOCK_MKDIR" 2>/dev/null || true
  fi
}
trap cleanup_stage EXIT

log_info "Building new release $RELEASE_NAME ($TARGET_LABEL) in isolated staging directory..."
mkdir -p "$STAGE_DIR"
chmod 700 "$STAGE_DIR"
git -C "$REPO_DIR" archive "$TARGET_SHA" | tar -xf - -C "$STAGE_DIR"

# Reuse node_modules via hardlinks if lockfile is unchanged; otherwise clean install.
if [[ "$LOCKFILE_CHANGED" == "false" && -d "$PREV_TARGET/node_modules" ]]; then
  log_info "Lockfile unchanged; reusing node_modules via hardlinks."
  cp -al "$PREV_TARGET/node_modules" "$STAGE_DIR/node_modules"
else
  log_info "Installing dependencies with npm ci..."
  (cd "$STAGE_DIR" && npm ci --no-audit --no-fund)
fi

log_info "Running npm run build..."
(cd "$STAGE_DIR" && npm run build)

# 2. Take a verified online SQLite backup BEFORE flipping the symlink or restarting.
DB_FILE="$MEOW_HOME/data/platform.db"
if [[ -f "$DB_FILE" && -f "$PREV_TARGET/packages/database/dist/index.js" ]]; then
  BACKUP_TS="$(date -u +'%Y%m%dT%H%M%SZ')"
  BACKUP_DEST="$MEOW_HOME/data/backups/pre-update-${RELEASE_NAME}-${BACKUP_TS}.db"
  log_info "Taking verified online SQLite backup -> $BACKUP_DEST"
  node --input-type=module - "$PREV_TARGET" "$DB_FILE" "$BACKUP_DEST" "$MEOW_HOME" <<'NODE_BACKUP'
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [prevTarget, dbFile, backupDest, meowHome] = process.argv.slice(2);
const dbMod = await import(pathToFileURL(path.join(prevTarget, 'packages/database/dist/index.js')).href);
const db = dbMod.openDatabase(dbFile, { readOnly: true, walMode: false });
try {
  const result = await dbMod.createVerifiedDatabaseBackup(db, backupDest, meowHome);
  console.log(`[auto-update] Backup verified (${result.sizeBytes} bytes, sha256=${result.sha256.slice(0, 12)}...)`);
} finally {
  db.close();
}
NODE_BACKUP
else
  log_warn "Skipping pre-update DB backup (platform.db or database dist missing)."
fi

# 3. Promote staged release into releases/<version>-<short-sha> (never overwrite active release).
if [[ -d "$RELEASE_DIR" ]]; then
  OLD_SAME="$MEOW_HOME/releases/.prev-${RELEASE_NAME}-$$"
  mv "$RELEASE_DIR" "$OLD_SAME"
  mv "$STAGE_DIR" "$RELEASE_DIR"
  rm -rf "$OLD_SAME"
else
  mv "$STAGE_DIR" "$RELEASE_DIR"
fi
STAGE_DIR=""

# 4. Atomic symlink flip.
log_info "Switching current -> $RELEASE_DIR"
flip_current_symlink "$RELEASE_DIR"

# 5. Restart agent only if needed (MEOWDEPLOY_STOP_APPS_ON_SHUTDOWN=false keeps deployed apps alive).
if [[ "$AGENT_CHANGED" == "true" ]]; then
  log_info "Restarting meowdeploy-agent (deployed apps stay running and will be re-adopted)..."
  stop_service_pid "$MEOW_HOME/agent/agent.pid" "agent-main.js"
  if ! start_agent; then
    log_error "New agent failed to start; rolling back current -> $PREV_TARGET"
    flip_current_symlink "$PREV_TARGET"
    stop_service_pid "$MEOW_HOME/agent/agent.pid" "agent-main.js"
    start_agent || true
    die "Update aborted and rolled back to previous release."
  fi
  log_info "Agent restarted and ready."
fi

# 6. Restart server & verify health (auto-rollback on failure).
log_info "Restarting meowdeploy-server on 127.0.0.1:${SERVER_PORT}..."
stop_service_pid "$MEOW_HOME/agent/server.pid" "apps/server/dist/main.js"
NEW_SERVER_PID="$(start_server)"

if ! wait_for_health "$SERVER_PORT" "$NEW_SERVER_PID"; then
  log_error "Health check failed on new release $RELEASE_NAME! Rolling back -> $PREV_TARGET"
  stop_service_pid "$MEOW_HOME/agent/server.pid" "apps/server/dist/main.js"
  flip_current_symlink "$PREV_TARGET"
  if [[ "$AGENT_CHANGED" == "true" ]]; then
    stop_service_pid "$MEOW_HOME/agent/agent.pid" "agent-main.js"
    start_agent || true
  fi
  ROLLBACK_PID="$(start_server)"
  if wait_for_health "$SERVER_PORT" "$ROLLBACK_PID"; then
    log_info "Rollback succeeded; previous release is healthy (pid=$ROLLBACK_PID)."
  else
    log_error "Rollback health check also failed! Check $MEOW_HOME/logs/server.log and pre-update backup in $MEOW_HOME/data/backups/."
  fi
  die "Update to $RELEASE_NAME failed health verification and was rolled back."
fi

echo "$TARGET_SHA" > "$STATE_FILE"
chmod 600 "$STATE_FILE"
log_info "Update complete: $RELEASE_NAME is live and healthy (pid=$NEW_SERVER_PID)."

# Fast-forward the repo working tree only if it is clean on the tracked branch.
if [[ "$MODE" == "branch" ]]; then
  if git -C "$REPO_DIR" diff --quiet && git -C "$REPO_DIR" diff --cached --quiet; then
    CUR_BRANCH="$(git -C "$REPO_DIR" branch --show-current || true)"
    if [[ "$CUR_BRANCH" == "$BRANCH" ]]; then
      git -C "$REPO_DIR" merge --ff-only "$TARGET_SHA" >/dev/null 2>&1 || true
    fi
  fi
fi

# 7. Prune old releases (always keep current, previous, and newest KEEP_RELEASES).
CUR_NAME="$(basename "$RELEASE_DIR")"
PREV_NAME="$(basename "$PREV_TARGET")"
OLD_RELEASES=()
while IFS= read -r entry; do
  [[ -n "$entry" ]] || continue
  OLD_RELEASES+=("$entry")
done < <(find "$MEOW_HOME/releases" -mindepth 1 -maxdepth 1 -type d ! -name '.*' -printf '%T@ %f\n' | sort -rn | awk '{print $2}')

KEPT_COUNT=0
for name in "${OLD_RELEASES[@]}"; do
  KEPT_COUNT=$((KEPT_COUNT + 1))
  if [[ "$name" == "$CUR_NAME" || "$name" == "$PREV_NAME" || "$KEPT_COUNT" -le "$KEEP_RELEASES" ]]; then
    continue
  fi
  log_info "Pruning old release: $name"
  rm -rf "$MEOW_HOME/releases/$name"
done

# 8. Prune old pre-update backups (keep newest KEEP_BACKUPS).
OLD_BACKUPS=()
while IFS= read -r bkp; do
  [[ -n "$bkp" ]] || continue
  OLD_BACKUPS+=("$bkp")
done < <(find "$MEOW_HOME/data/backups" -mindepth 1 -maxdepth 1 -type f -name 'pre-update-*.db' -printf '%T@ %p\n' | sort -rn | awk '{print $2}')

BKP_COUNT=0
for bkp in "${OLD_BACKUPS[@]}"; do
  BKP_COUNT=$((BKP_COUNT + 1))
  if (( BKP_COUNT <= KEEP_BACKUPS )); then
    continue
  fi
  rm -f "$bkp"
done
