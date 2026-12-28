#!/usr/bin/env bash
# WARP Kit uninstaller for Linux (Kali / Debian / Ubuntu).
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/uninstall-linux.sh | bash
#   bash scripts/uninstall-linux.sh [--remove-warp|--keep-warp]
#
# Safety: the public uninstaller only targets fixed, exact WARP Kit-owned
# locations. Destructive path overrides are test-only (WARPKIT_UNINSTALL_TEST_MODE=1
# plus WARPKIT_TEST_SANDBOX_ROOT), and every tree/file removal checks canonical
# path, symlink, ownership, and (for the plugin folder) the install marker
# immediately before deletion.
set -euo pipefail

CURRENT_UID="$(id -u)"
TEST_MODE="${WARPKIT_UNINSTALL_TEST_MODE:-0}"

log() { printf '\033[1;36m[warp-kit]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warp-kit]\033[0m %s\n' "$*" >&2; }
fail() { warn "$*"; FAILED=1; }


# Reject destructive overrides unless running under the isolated test harness.
if [ "$TEST_MODE" != "1" ]; then
  for var in WARPKIT_INSTALL_DIR WARPKIT_BIN_DIR WARP_KIT_STATE_DIR FOCUSCODE_STATE_DIR \
    WARPKIT_SYSTEM_ROOT WARPKIT_HELPER_ROOT WARPKIT_WARP_STATE_DIR WARPKIT_WARP_LOG_DIR \
    WARPKIT_WARP_SOURCE_LIST WARPKIT_WARP_KEYRING; do
    if [ -n "${!var:-}" ]; then
      printf 'warp-kit: refusing to use destructive override %s; uninstaller targets only fixed WARP Kit locations.\n' "$var" >&2
      exit 2
    fi
  done
fi

if [ -n "${WARP_KIT_STATE_DIR:-}" ] || [ -n "${FOCUSCODE_STATE_DIR:-}" ]; then
  warn "WARP_KIT_STATE_DIR/FOCUSCODE_STATE_DIR overrides are not supported by the uninstaller; refusing."
  exit 2
fi

DEFAULT_INSTALL_DIR="$HOME/.local/share/warp-kit-linux"
DEFAULT_BIN_DIR="$HOME/.local/bin"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
CONFIG_FILE="$CONFIG_DIR/opencode.json"
XDG_STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}"
STATE_DIR="$CONFIG_DIR/warp-kit"
USER_STATE_OC_DIR="$XDG_STATE_DIR/opencode"
SYSTEM_ROOT="/var/lib/warpkit"
HELPER_ROOT="/usr/local/lib/warp-kit-linux"
WARP_STATE_DIR="/var/lib/cloudflare-warp"
WARP_LOG_DIR="/var/log/cloudflare-warp"
WARP_SOURCE_LIST="/etc/apt/sources.list.d/cloudflare-client.list"
WARP_KEYRING="/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg"
TMP_ROOT="${TMPDIR:-${TMP:-${TEMP:-/tmp}}}"

SANDBOX_ROOT=""
if [ "$TEST_MODE" = "1" ]; then
  SANDBOX_ROOT="${WARPKIT_TEST_SANDBOX_ROOT:-}"
  if [ -z "$SANDBOX_ROOT" ] || [ ! -d "$SANDBOX_ROOT" ] || [ -L "$SANDBOX_ROOT" ]; then
    printf 'warp-kit: test mode requires WARPKIT_TEST_SANDBOX_ROOT to be an existing non-symlink directory.\n' >&2
    exit 2
  fi
  SANDBOX_ROOT="$(realpath -e -- "$SANDBOX_ROOT")"
  INSTALL_DIR="${WARPKIT_INSTALL_DIR:-$DEFAULT_INSTALL_DIR}"
  BIN_DIR="${WARPKIT_BIN_DIR:-$DEFAULT_BIN_DIR}"
  SYSTEM_ROOT="${WARPKIT_SYSTEM_ROOT:-$SYSTEM_ROOT}"
  HELPER_ROOT="${WARPKIT_HELPER_ROOT:-$HELPER_ROOT}"
  WARP_STATE_DIR="${WARPKIT_WARP_STATE_DIR:-$WARP_STATE_DIR}"
  WARP_LOG_DIR="${WARPKIT_WARP_LOG_DIR:-$WARP_LOG_DIR}"
  WARP_SOURCE_LIST="${WARPKIT_WARP_SOURCE_LIST:-$WARP_SOURCE_LIST}"
  WARP_KEYRING="${WARPKIT_WARP_KEYRING:-$WARP_KEYRING}"
else
  INSTALL_DIR="$DEFAULT_INSTALL_DIR"
  BIN_DIR="$DEFAULT_BIN_DIR"
fi

REMOVE_WARP=0
REMOVE_WARP_SET=0
KEEP_WARP=0
FAILED=0

usage() {
  cat <<'EOF'
WARP Kit uninstaller (Linux)

Removes WARP Kit artifacts at fixed locations:
  - the plugin entry from OpenCode's opencode.json (and WARP Kit-owned backups)
  - the installed plugin folder (~/.local/share/warp-kit-linux, if marked)
  - the root-owned helper (/usr/local/lib/warp-kit-linux, removed with sudo)
  - the warpkit terminal command symlink (~/.local/bin/warpkit)
  - the WARP proxy environment and PATH blocks from shell startup files
  - plugin state/snapshots (~/.config/opencode/warp-kit)
  - runtime state/log files (~/.local/state/opencode/warpkit-*)
  - legacy temporary logs (${TMPDIR:-/tmp}/warpkit-*)
  - WARP backups and reset logs (/var/lib/warpkit, removed with sudo)
  - Cloudflare WARP if WARP Kit installed it (use --keep-warp to keep it)

Usage:
  bash uninstall-linux.sh                 # remove WARP Kit (and WARP if WARP Kit installed it)
  bash uninstall-linux.sh --remove-warp   # always remove Cloudflare WARP too (purge package/repo/state)
  bash uninstall-linux.sh --keep-warp     # always keep Cloudflare WARP
  bash uninstall-linux.sh --help
EOF
}

for arg in "$@"; do
  case "$arg" in
    --remove-warp) REMOVE_WARP=1; REMOVE_WARP_SET=1 ;;
    --keep-warp) REMOVE_WARP=0; REMOVE_WARP_SET=1; KEEP_WARP=1 ;;
    -h|--help) usage; exit 0 ;;
    *)
      printf 'warp-kit: unknown option: %s\n\n' "$arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# Validate a path before any destructive operation. Never follows or deletes
# the target of a symlink at the final component.
check_removal_path() {
  local label="$1" path="$2" norm
  if [ -z "$path" ]; then
    warn "$label is empty; refusing to uninstall."
    exit 2
  fi
  case "$path" in
    /*) ;;
    *) warn "$label must be an absolute path: $path"; exit 2 ;;
  esac
  case "/$path/" in
    */../*|*/./*) warn "$label must not contain . or .. path components: $path"; exit 2 ;;
  esac
  norm="${path%/}"
  if [ -z "$norm" ]; then
    warn "$label refuses to target /"
    exit 2
  fi
  case "$norm" in
    /bin|/boot|/dev|/etc|/home|/lib|/lib32|/lib64|/media|/mnt|/opt|/proc|/root|/run|/sbin|/srv|/sys|/tmp|/usr|/usr/local|/usr/bin|/usr/share|/var|/var/lib|/var/log|/var/cache|/var/tmp)
      warn "$label points to a protected system path: $path"
      exit 2
      ;;
  esac
  case "$norm" in
    /*/*) ;;
    *) warn "$label is too broad: $path"; exit 2 ;;
  esac
  if [ -n "${HOME:-}" ]; then
    local home_norm="${HOME%/}"
    if [ "$norm" = "$home_norm" ]; then
      warn "$label points to HOME or an ancestor of HOME: $path"
      exit 2
    fi
    case "$home_norm" in
      "$norm"/*)
        warn "$label points to HOME or an ancestor of HOME: $path"
        exit 2
        ;;
    esac
  fi
  if [ "$TEST_MODE" = "1" ]; then
    case "$norm/" in
      "$SANDBOX_ROOT"/*) ;;
      *) warn "$label is outside the test sandbox: $path"; exit 2 ;;
    esac
  fi
}

check_removal_path "OpenCode config directory" "$CONFIG_DIR"
check_removal_path "Plugin state directory" "$STATE_DIR"
check_removal_path "OpenCode runtime state directory" "$USER_STATE_OC_DIR"
check_removal_path "WARP Kit install directory" "$INSTALL_DIR"
check_removal_path "warpkit command directory" "$BIN_DIR"
check_removal_path "WARP Kit helper root" "$HELPER_ROOT"
check_removal_path "WARP Kit system backup root" "$SYSTEM_ROOT"
if [ "$TEST_MODE" = "1" ]; then
  check_removal_path "Cloudflare WARP state dir" "$WARP_STATE_DIR"
  check_removal_path "Cloudflare WARP log dir" "$WARP_LOG_DIR"
  check_removal_path "Cloudflare WARP source list" "$WARP_SOURCE_LIST"
  check_removal_path "Cloudflare WARP keyring" "$WARP_KEYRING"
fi
if [ "$INSTALL_DIR" != "$DEFAULT_INSTALL_DIR" ]; then
  case "${INSTALL_DIR%/}" in
    */warp-kit-linux) ;;
    *) warn "WARP Kit install directory override must end in /warp-kit-linux: $INSTALL_DIR"; exit 2 ;;
  esac
fi
if [ "$TEST_MODE" != "1" ] && { [ "$SYSTEM_ROOT" != "/var/lib/warpkit" ] || \
  [ "$HELPER_ROOT" != "/usr/local/lib/warp-kit-linux" ] || \
  [ "$WARP_STATE_DIR" != "/var/lib/cloudflare-warp" ] || \
  [ "$WARP_LOG_DIR" != "/var/log/cloudflare-warp" ] || \
  [ "$WARP_SOURCE_LIST" != "/etc/apt/sources.list.d/cloudflare-client.list" ] || \
  [ "$WARP_KEYRING" != "/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg" ]; }; then
  warn "system paths must be the fixed WARP Kit / Cloudflare WARP locations"
  exit 2
fi
case "$TMP_ROOT" in
  /*) ;;
  *) warn "TMPDIR/TMP/TEMP must be an absolute path: $TMP_ROOT"; exit 2 ;;
esac
case "/$TMP_ROOT/" in
  */../*|*/./*) warn "TMPDIR/TMP/TEMP must not contain . or .. path components: $TMP_ROOT"; exit 2 ;;
esac
tmp_norm="${TMP_ROOT%/}"
case "$tmp_norm" in
  ""|/bin|/boot|/dev|/etc|/home|/lib|/lib32|/lib64|/media|/mnt|/opt|/proc|/root|/run|/sbin|/srv|/sys|/usr|/usr/local|/usr/bin|/usr/share|/var|/var/lib|/var/log|/var/cache)
    warn "TMPDIR/TMP/TEMP points to an unsafe path: $TMP_ROOT"
    exit 2
    ;;
esac

run_root() {
  if [ "$CURRENT_UID" -eq 0 ]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  elif command -v pkexec >/dev/null 2>&1 && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
    pkexec "$@"
  else
    return 1
  fi
}

# Canonical/symlink/ownership verification immediately before removal.
# verify_owned_path <label> <path> <user|system> [tree]
# Returns 1 (and warns) when the path must not be touched.
verify_owned_path() {
  local label="$1" path="$2" kind="$3" norm real owner expected
  if [ -L "$path" ]; then
    warn "$label is a symlink; refusing to follow/remove it: $path"
    return 1
  fi
  norm="${path%/}"
  real="$(realpath -e -- "$norm" 2>/dev/null || true)"
  if [ -z "$real" ] || [ "$real" != "$norm" ]; then
    warn "$label does not resolve to its canonical path ($norm -> ${real:-missing}); refusing."
    return 1
  fi
  owner="$(stat -c '%u' -- "$norm" 2>/dev/null || echo unknown)"
  if [ "$kind" = "system" ] && [ "$TEST_MODE" != "1" ]; then
    expected=0
  else
    expected="$CURRENT_UID"
  fi
  if [ "$owner" != "$expected" ]; then
    warn "$label is owned by uid $owner (expected uid $expected); refusing: $path"
    return 1
  fi
  if [ "$TEST_MODE" = "1" ]; then
    case "$norm/" in
      "$SANDBOX_ROOT"/*) ;;
      *) warn "$label is outside the test sandbox: $path"; return 1 ;;
    esac
  fi
  return 0
}

log "Removing WARP Kit..."

# ---------------------------------------------------------------------------
# 0. Remember what install-time markers recorded before deleting anything
# ---------------------------------------------------------------------------
WARP_INSTALLED_BY_US=0
CONFIG_CREATED_BY_US=0
PROFILE_CREATED_BY_US=0
[ -f "$INSTALL_DIR/.warpkit-warp-installed" ] && [ ! -L "$INSTALL_DIR/.warpkit-warp-installed" ] && WARP_INSTALLED_BY_US=1
[ -f "$INSTALL_DIR/.warpkit-config-created" ] && [ ! -L "$INSTALL_DIR/.warpkit-config-created" ] && CONFIG_CREATED_BY_US=1
[ -f "$INSTALL_DIR/.warpkit-profile-created" ] && [ ! -L "$INSTALL_DIR/.warpkit-profile-created" ] && PROFILE_CREATED_BY_US=1
CONFIG_BACKUP_MANIFEST=""
if [ -f "$INSTALL_DIR/.warpkit-config-backups" ] && [ ! -L "$INSTALL_DIR/.warpkit-config-backups" ]; then
  CONFIG_BACKUP_MANIFEST="$(cat -- "$INSTALL_DIR/.warpkit-config-backups")"
fi
if [ "$REMOVE_WARP_SET" -eq 0 ] && [ "$WARP_INSTALLED_BY_US" -eq 1 ]; then
  REMOVE_WARP=1
  log "WARP Kit installed Cloudflare WARP on this machine; it will be removed too."
fi

# ---------------------------------------------------------------------------
# 1. Remove the plugin from OpenCode config (no backup left behind)
# ---------------------------------------------------------------------------
if [ -f "$CONFIG_FILE" ] && [ ! -L "$CONFIG_FILE" ]; then
  if command -v node >/dev/null 2>&1; then
    if WARPKIT_CONFIG_FILE="$CONFIG_FILE" WARPKIT_INSTALL_DIR="$INSTALL_DIR" \
      WARPKIT_CONFIG_CREATED="$CONFIG_CREATED_BY_US" node <<'NODE'
const fs = require('fs');
const os = require('os');
const path = require('path');
const file = process.env.WARPKIT_CONFIG_FILE;
const installDir = path.resolve(process.env.WARPKIT_INSTALL_DIR).replace(/\/+$/, '');
const created = process.env.WARPKIT_CONFIG_CREATED === '1';
const raw = fs.readFileSync(file, 'utf8');
let config;
try {
  config = JSON.parse(raw);
} catch (e) {
  console.error('warp-kit: cannot parse ' + file + ': ' + e.message);
  process.exit(1);
}
if (!config || typeof config !== 'object' || Array.isArray(config)) {
  console.error('warp-kit: ' + file + ' must contain a JSON object');
  process.exit(1);
}
const isOurs = (p) => {
  if (typeof p !== 'string') return false;
  const expanded = p.replace(/^~(?=$|\/)/, os.homedir());
  const normalized = path.resolve(expanded).replace(/\/+$/, '');
  return normalized === installDir ||
    /(^|[\\/@])warp-kit-linux([\\/@]|$)|(^|[\\/@])opencode-warp-kit([\\/@]|$)/i.test(p);
};
let changed = false;
const removedFrom = [];
for (const key of ['plugin', 'plugins']) {
  if (!Array.isArray(config[key])) continue;
  const next = config[key].filter((p) => !isOurs(p));
  if (next.length === config[key].length) continue;
  changed = true;
  removedFrom.push(key);
  if (next.length) config[key] = next;
  else delete config[key];
}

const cleanLegacyBackups = () => {
  const dir = path.dirname(file);
  const base = path.basename(file);
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return; }
  for (const name of names) {
    if (!/\.bak\.\d{14}$/.test(name) || !name.startsWith(base + '.bak.')) continue;
    const full = path.join(dir, name);
    let st;
    try { st = fs.lstatSync(full); } catch (_) { continue; }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    let text = '';
    try { text = fs.readFileSync(full, 'utf8'); } catch (_) { continue; }
    let ours = text.includes(installDir);
    try {
      const old = JSON.parse(text);
      for (const key of ['plugin', 'plugins']) {
        if (Array.isArray(old[key]) && old[key].some(isOurs)) ours = true;
      }
    } catch (_) {}
    if (!ours) continue;
    try {
      fs.unlinkSync(full);
      console.log('Removed legacy config backup ' + full);
    } catch (_) {}
  }
};

if (!changed) {
  if (created && Object.keys(config).length === 0) {
    fs.unlinkSync(file);
    console.log('Removed empty OpenCode config ' + file);
  } else {
    console.log('WARP Kit was not listed in ' + file + ' (config unchanged)');
  }
  cleanLegacyBackups();
  process.exit(0);
}

if (Object.keys(config).length === 0) {
  fs.unlinkSync(file);
  console.log('Removed WARP Kit from ' + file + ' (' + removedFrom.join(', ') + '); empty config file deleted');
} else {
  const tmp = file + '.warpkit-tmp-' + process.pid;
  let mode = 0o600;
  try { mode = fs.statSync(file).mode & 0o777; } catch (_) {}
  try {
    const fd = fs.openSync(tmp, 'wx', mode);
    try {
      fs.writeFileSync(fd, JSON.stringify(config, null, 2) + '\n', { encoding: 'utf8' });
      try { fs.fsyncSync(fd); } catch (_) {}
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    try {
      const dfd = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(dfd); } catch (_) {}
      fs.closeSync(dfd);
    } catch (_) {}
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
  }
  console.log('Removed WARP Kit from ' + file + ' (' + removedFrom.join(', ') + ')');
}
cleanLegacyBackups();
NODE
    then
      :
    else
      fail "Could not update $CONFIG_FILE (file left untouched); continuing with remaining cleanup."
    fi
  else
    fail "Node.js not found - remove the warp-kit-linux entry from $CONFIG_FILE manually."
  fi
elif [ -L "$CONFIG_FILE" ]; then
  warn "$CONFIG_FILE is a symlink; leaving it unchanged."
else
  log "No OpenCode config at $CONFIG_FILE (skipping config edit)"
fi

# New-style backups are removed only when the installer recorded them in
# $INSTALL_DIR/.warpkit-config-backups. Never glob-delete arbitrary backups.
if [ -n "$CONFIG_BACKUP_MANIFEST" ]; then
  while IFS= read -r backup; do
    [ -n "$backup" ] || continue
    case "$backup" in
      "$CONFIG_DIR"/opencode.json.warpkit-bak.*) ;;
      *) warn "Skipping unexpected backup path in installer manifest: $backup"; continue ;;
    esac
    base_name="${backup##*/}"
    [[ "$base_name" =~ ^opencode\.json\.warpkit-bak\.[0-9]{14}$ ]] || {
      warn "Skipping malformed backup path in installer manifest: $backup"
      continue
    }
    if [ -L "$backup" ]; then
      warn "Config backup is a symlink; leaving it alone: $backup"
      continue
    fi
    if [ -f "$backup" ]; then
      if [ "$(stat -c '%u' -- "$backup" 2>/dev/null || echo unknown)" = "$CURRENT_UID" ]; then
        rm -f -- "$backup"
        log "Removed installer-recorded config backup $backup"
      else
        warn "Config backup is not owned by current user; leaving it alone: $backup"
      fi
    fi
  done <<< "$CONFIG_BACKUP_MANIFEST"
fi
if [ "$CONFIG_CREATED_BY_US" -eq 1 ] && [ -f "$CONFIG_FILE" ] && [ ! -L "$CONFIG_FILE" ] && [ ! -s "$CONFIG_FILE" ]; then
  rm -f -- "$CONFIG_FILE"
  log "Removed empty OpenCode config $CONFIG_FILE"
fi

# ---------------------------------------------------------------------------
# 2. Remove plugin state and runtime state files (verified paths only)
# ---------------------------------------------------------------------------
if [ -e "$STATE_DIR" ] || [ -L "$STATE_DIR" ]; then
  if [ "$STATE_DIR" != "$CONFIG_DIR/warp-kit" ]; then
    fail "Refusing to remove plugin state outside $CONFIG_DIR/warp-kit: $STATE_DIR"
  elif verify_owned_path "Plugin state directory" "$STATE_DIR" user; then
    rm -rf -- "$STATE_DIR"
    log "Deleted state folder $STATE_DIR"
  else
    fail "Skipped unsafe state folder $STATE_DIR"
  fi
else
  log "No state folder at $STATE_DIR (skipping)"
fi

if [ -d "$USER_STATE_OC_DIR" ] && [ ! -L "$USER_STATE_OC_DIR" ]; then
  for path in "$USER_STATE_OC_DIR"/warpkit-*; do
    [ -e "$path" ] || [ -L "$path" ] || continue
    if [ -L "$path" ]; then
      if [ "$(stat -c '%u' -- "$path" 2>/dev/null || echo unknown)" = "$CURRENT_UID" ]; then
        rm -f -- "$path"
        log "Removed runtime state symlink $path"
      fi
      continue
    fi
    if verify_owned_path "Runtime state" "$path" user >/dev/null; then
      if [ -d "$path" ]; then rm -rf -- "$path"; else rm -f -- "$path"; fi
      log "Removed runtime state $path"
    else
      warn "Skipped unsafe runtime state path $path"
    fi
  done
fi

# Legacy predictable /tmp log cleanup: only exact known names owned by us.
for path in "$TMP_ROOT"/warpkit-auto.log "$TMP_ROOT"/warpkit-reset-*.log "$TMP_ROOT"/warpkit-probe-*; do
  [ -e "$path" ] || [ -L "$path" ] || continue
  owner="$(stat -c '%u' -- "$path" 2>/dev/null || echo unknown)"
  if [ "$owner" != "$CURRENT_UID" ]; then
    warn "Skipping legacy temporary path not owned by current user: $path"
    continue
  fi
  if [ -L "$path" ]; then
    rm -f -- "$path"
  elif [ -d "$path" ]; then
    rm -rf -- "$path"
  else
    rm -f -- "$path"
  fi
  log "Removed legacy temporary path $path"
done

# ---------------------------------------------------------------------------
# 3. Remove the warpkit terminal command and the installed plugin folder
# ---------------------------------------------------------------------------
COMMAND_LINK="$BIN_DIR/warpkit"
if [ -L "$COMMAND_LINK" ]; then
  raw_target="$(readlink "$COMMAND_LINK" 2>/dev/null || true)"
  link_target="$(readlink -f "$COMMAND_LINK" 2>/dev/null || true)"
  expected_raw="$INSTALL_DIR/bin/warpkit.mjs"
  expected_target="$(readlink -f "$expected_raw" 2>/dev/null || true)"
  if [ "$raw_target" = "$expected_raw" ] || \
     { [ -n "$expected_target" ] && [ "$link_target" = "$expected_target" ]; }; then
    rm -f -- "$COMMAND_LINK"
    log "Removed $COMMAND_LINK"
  else
    warn "$COMMAND_LINK points somewhere else; leaving it alone."
  fi
elif [ -e "$COMMAND_LINK" ]; then
  warn "$COMMAND_LINK is not a symlink; leaving it alone."
else
  log "No warpkit command at $COMMAND_LINK (skipping)"
fi

if [ -d "$INSTALL_DIR" ] || [ -L "$INSTALL_DIR" ]; then
  if [ "$INSTALL_DIR" != "$DEFAULT_INSTALL_DIR" ]; then
    case "${INSTALL_DIR%/}" in
      */warp-kit-linux) ;;
      *) fail "Refusing unexpected install directory: $INSTALL_DIR"; INSTALL_DIR="" ;;
    esac
  fi
  if [ -n "$INSTALL_DIR" ] && [ ! -L "$INSTALL_DIR/.warpkit-installed" ] && [ -f "$INSTALL_DIR/.warpkit-installed" ]; then
    if verify_owned_path "Plugin folder" "$INSTALL_DIR" user; then
      rm -rf -- "$INSTALL_DIR"
      log "Deleted $INSTALL_DIR"
    else
      fail "Skipped unsafe plugin folder $INSTALL_DIR"
    fi
  else
    warn "$INSTALL_DIR does not look like a WARP Kit install (missing marker); leaving it alone."
  fi
else
  log "No plugin folder at $INSTALL_DIR (skipping)"
fi

# ---------------------------------------------------------------------------
# 4. Remove the proxy and PATH blocks from shell startup files
# ---------------------------------------------------------------------------
remove_block() {
  local rc="$1" start="$2" end="$3" tmp
  [ -f "$rc" ] && [ ! -L "$rc" ] || return 0
  grep -qF "$start" "$rc" || return 0
  tmp="$(mktemp "${rc}.warpkit-tmp.XXXXXX")"
  awk -v start="$start" -v end="$end" '
    {
      if ($0 == start) {
        skip = 1
        if (n > 0 && out[n] == "") n--
        next
      }
      if ($0 == end) { skip = 0; next }
      if (!skip) out[++n] = $0
    }
    END { for (i = 1; i <= n; i++) print out[i] }
  ' "$rc" > "$tmp"
  chmod --reference="$rc" "$tmp" 2>/dev/null || true
  sync -f "$tmp" 2>/dev/null || true
  if ! mv -f -- "$tmp" "$rc"; then
    rm -f -- "$tmp"
    return 1
  fi
  sync -f "$(dirname "$rc")" 2>/dev/null || true
}

for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
  [ -f "$rc" ] || continue
  if [ -L "$rc" ]; then
    warn "$rc is a symlink; leaving it unchanged."
    continue
  fi
  if grep -qF '# >>> warp-kit proxy >>>' "$rc"; then
    remove_block "$rc" '# >>> warp-kit proxy >>>' '# <<< warp-kit proxy <<<'
    log "Cleaned proxy settings from $rc"
  fi
  if grep -qF '# >>> warp-kit path >>>' "$rc"; then
    remove_block "$rc" '# >>> warp-kit path >>>' '# <<< warp-kit path <<<'
    log "Cleaned PATH settings from $rc"
  fi
done
# Remove ~/.profile only when WARP Kit created it (marker) and no user content remains.
if [ "$PROFILE_CREATED_BY_US" -eq 1 ] && [ -f "$HOME/.profile" ] && [ ! -L "$HOME/.profile" ]; then
  if ! grep -vE '^[[:space:]]*(# Created by WARP Kit installer)?[[:space:]]*$' "$HOME/.profile" | grep -q .; then
    rm -f -- "$HOME/.profile"
    log "Removed $HOME/.profile (created by WARP Kit install)"
  fi
elif [ -f "$HOME/.profile" ] && [ ! -L "$HOME/.profile" ] && ! grep -q '[^[:space:]]' "$HOME/.profile"; then
  log "Preserved empty $HOME/.profile (no WARP Kit creation marker)"
fi

# ---------------------------------------------------------------------------
# 5. Remove root-owned WARP Kit helper, backups, and reset logs
# ---------------------------------------------------------------------------
if [ -e "$HELPER_ROOT" ] || [ -L "$HELPER_ROOT" ]; then
  if verify_owned_path "WARP Kit helper root" "$HELPER_ROOT" system; then
    if run_root rm -rf -- "$HELPER_ROOT"; then
      log "Deleted $HELPER_ROOT"
    else
      fail "Could not remove $HELPER_ROOT. Run: sudo rm -rf $HELPER_ROOT"
    fi
  else
    fail "Skipped unsafe helper root $HELPER_ROOT"
  fi
else
  log "No helper folder at $HELPER_ROOT (skipping)"
fi

if [ -e "$SYSTEM_ROOT" ] || [ -L "$SYSTEM_ROOT" ]; then
  if verify_owned_path "System backup root" "$SYSTEM_ROOT" system; then
    if run_root rm -rf -- "$SYSTEM_ROOT"; then
      log "Deleted $SYSTEM_ROOT"
    else
      fail "Could not remove $SYSTEM_ROOT. Run: sudo rm -rf $SYSTEM_ROOT"
    fi
  else
    fail "Skipped unsafe system backup root $SYSTEM_ROOT"
  fi
else
  log "No system backup/log folder at $SYSTEM_ROOT (skipping)"
fi

# ---------------------------------------------------------------------------
# 6. Optional: remove Cloudflare WARP and its repository/state completely
# ---------------------------------------------------------------------------
if [ "$REMOVE_WARP" -eq 1 ]; then
  log "Removing Cloudflare WARP..."
  if command -v warp-cli >/dev/null 2>&1; then
    warp-cli --accept-tos disconnect >/dev/null 2>&1 || true
  fi
  if command -v systemctl >/dev/null 2>&1; then
    run_root systemctl disable --now warp-svc >/dev/null 2>&1 || true
  fi
  if command -v apt-get >/dev/null 2>&1; then
    if run_root env DEBIAN_FRONTEND=noninteractive apt-get purge -y cloudflare-mesh; then
      log "Purged cloudflare-mesh package"
    else
      fail "Could not purge cloudflare-mesh automatically."
    fi
  else
    warn "apt-get not found; remove the Cloudflare WARP package manually."
  fi
  # Validate each fixed Cloudflare path immediately before root removal.
  if [ -e "$WARP_SOURCE_LIST" ] || [ -L "$WARP_SOURCE_LIST" ]; then
    if verify_owned_path "Cloudflare WARP source list" "$WARP_SOURCE_LIST" system; then
      run_root rm -f -- "$WARP_SOURCE_LIST" || fail "Could not remove $WARP_SOURCE_LIST"
    else
      fail "Skipped unsafe path $WARP_SOURCE_LIST"
    fi
  fi
  if [ -e "$WARP_KEYRING" ] || [ -L "$WARP_KEYRING" ]; then
    if verify_owned_path "Cloudflare WARP keyring" "$WARP_KEYRING" system; then
      run_root rm -f -- "$WARP_KEYRING" || fail "Could not remove $WARP_KEYRING"
    else
      fail "Skipped unsafe path $WARP_KEYRING"
    fi
  fi
  if [ -e "$WARP_STATE_DIR" ] || [ -L "$WARP_STATE_DIR" ]; then
    if verify_owned_path "Cloudflare WARP state dir" "$WARP_STATE_DIR" system; then
      run_root rm -rf -- "$WARP_STATE_DIR" || fail "Could not remove $WARP_STATE_DIR"
    else
      fail "Skipped unsafe path $WARP_STATE_DIR"
    fi
  fi
  if [ -e "$WARP_LOG_DIR" ] || [ -L "$WARP_LOG_DIR" ]; then
    if verify_owned_path "Cloudflare WARP log dir" "$WARP_LOG_DIR" system; then
      run_root rm -rf -- "$WARP_LOG_DIR" || fail "Could not remove $WARP_LOG_DIR"
    else
      fail "Skipped unsafe path $WARP_LOG_DIR"
    fi
  fi
  if [ -e "$WARP_SOURCE_LIST" ] || [ -e "$WARP_KEYRING" ] || [ -e "$WARP_STATE_DIR" ] || [ -e "$WARP_LOG_DIR" ]; then
    warn "Some Cloudflare WARP system files may remain (need root)."
  else
    log "Removed Cloudflare WARP repo/keyring/state/logs"
  fi
  if command -v systemctl >/dev/null 2>&1; then
    run_root systemctl daemon-reload >/dev/null 2>&1 || true
  fi
fi

# Remove empty folders left behind, but never touch non-empty user folders.
rmdir -- "$STATE_DIR" 2>/dev/null || true
rmdir -- "$CONFIG_DIR" 2>/dev/null || true
rmdir -- "$USER_STATE_OC_DIR" 2>/dev/null || true
rmdir -- "$BIN_DIR" 2>/dev/null || true
if [ -n "$INSTALL_DIR" ]; then
  rmdir -- "$(dirname "$INSTALL_DIR")" 2>/dev/null || true
fi

if [ "$FAILED" -ne 0 ]; then
  warn "WARP Kit cleanup completed with one or more failures/warnings above."
  exit 1
fi

cat <<'EOF'

Done! WARP Kit is completely uninstalled.

Next steps:
  1. Close and reopen OpenCode.
  2. Open a new terminal so the old proxy settings are gone.
EOF
if [ "$KEEP_WARP" -eq 1 ] || { [ "$REMOVE_WARP" -eq 0 ] && [ "$WARP_INSTALLED_BY_US" -eq 0 ]; }; then
  cat <<'EOF'
  3. Cloudflare WARP itself was kept. To remove it too:
       curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/uninstall-linux.sh | bash -s -- --remove-warp
     or manually:
       sudo systemctl disable --now warp-svc
       sudo apt-get purge -y cloudflare-mesh
       sudo rm -f /etc/apt/sources.list.d/cloudflare-client.list /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg
       sudo rm -rf /var/lib/cloudflare-warp /var/log/cloudflare-warp
EOF
fi
