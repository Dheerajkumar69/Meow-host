#!/usr/bin/env bash
# MeowDeploy unprivileged uninstaller (no root, no sudo, no Docker).
# Default behavior (--keep-data) removes binaries/releases while preserving data, apps, config, backups, and certs.
set -euo pipefail

SCRIPT_NAME="$(basename "$0")"
MEOW_HOME="${MEOWDEPLOY_HOME:-${HOME}/.local/share/meowdeploy}"
KEEP_DATA="true"
PURGE="false"
CONFIRMED="false"

usage() {
  cat <<EOF
Usage: $SCRIPT_NAME [options]

Options:
  --home <dir>     Installation directory (default: \$MEOWDEPLOY_HOME or \$HOME/.local/share/meowdeploy)
  --keep-data      Remove binaries and releases only; preserve data/apps/config/backups (default)
  --purge          Remove everything inside --home (requires --yes)
  --yes            Confirm destructive --purge operation
  -h, --help       Show this help message
EOF
}

die() { printf '[uninstall] ERROR: %s\n' "$*" >&2; exit 1; }
log_info() { printf '[uninstall] %s\n' "$*"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --home)      [[ $# -ge 2 ]] || die "--home requires a directory"; MEOW_HOME="$2"; shift 2 ;;
    --keep-data) KEEP_DATA="true"; PURGE="false"; shift ;;
    --purge)     PURGE="true"; KEEP_DATA="false"; shift ;;
    --yes)       CONFIRMED="true"; shift ;;
    -h|--help)   usage; exit 0 ;;
    *)           die "Unknown option: $1 (use --help)" ;;
  esac
done

case "$MEOW_HOME" in
  /*) ;;
  *) die "--home must be an absolute path." ;;
esac
MEOW_HOME="${MEOW_HOME%/}"
[[ -n "$MEOW_HOME" ]] || die "Refusing to uninstall '/'."

for sys_prefix in /etc /usr /opt /var /bin /sbin /lib /lib64 /boot /root /home; do
  if [[ "$MEOW_HOME" == "$sys_prefix" ]]; then
    die "Refusing to remove protected path '$MEOW_HOME'."
  fi
done

if [[ ! -d "$MEOW_HOME" ]]; then
  log_info "Directory '$MEOW_HOME' does not exist; nothing to uninstall."
  exit 0
fi

# Stop running server and agent PID file processes if present.
for proc_name in server agent; do
  PID_FILE="$MEOW_HOME/agent/${proc_name}.pid"
  if [[ -f "$PID_FILE" && ! -L "$PID_FILE" ]]; then
    PID="$(cat "$PID_FILE" || true)"
    if [[ "$PID" =~ ^[0-9]+$ ]] && kill -0 "$PID" 2>/dev/null; then
      log_info "Stopping running MeowDeploy ${proc_name} (pid=$PID)..."
      kill "$PID" 2>/dev/null || true
      sleep 0.5
    fi
    rm -f "$PID_FILE"
  fi
done

# Remove opt-in ~/.local/bin symlinks only if they point into MEOW_HOME.
for name in meowdeploy meowdeploy-agent meowdeploy-server; do
  LINK_PATH="$HOME/.local/bin/$name"
  if [[ -L "$LINK_PATH" ]]; then
    TARGET="$(readlink "$LINK_PATH")"
    if [[ "$TARGET" == "$MEOW_HOME/"* ]]; then
      rm -f "$LINK_PATH"
      log_info "Removed symlink: $LINK_PATH"
    fi
  fi
done

if [[ "$PURGE" == "true" ]]; then
  if [[ "$CONFIRMED" != "true" ]]; then
    die "Refusing --purge without --yes confirmation."
  fi
  rm -rf "$MEOW_HOME"
  log_info "Purged MeowDeploy directory: $MEOW_HOME"
else
  rm -rf "$MEOW_HOME/bin" "$MEOW_HOME/releases"
  rm -f "$MEOW_HOME/current"
  log_info "Removed binaries and releases from '$MEOW_HOME' (data/apps/config/backups/certificates preserved)."
fi
