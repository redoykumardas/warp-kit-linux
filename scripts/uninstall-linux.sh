#!/usr/bin/env bash
# WARP Kit uninstaller for Linux (Kali / Debian / Ubuntu).
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/uninstall-linux.sh | bash
#   bash scripts/uninstall-linux.sh [--remove-warp|--keep-warp]
set -euo pipefail

INSTALL_DIR="${WARPKIT_INSTALL_DIR:-$HOME/.local/share/warp-kit-linux}"
BIN_DIR="${WARPKIT_BIN_DIR:-$HOME/.local/bin}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
CONFIG_FILE="$CONFIG_DIR/opencode.json"
XDG_STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}"
if [ -n "${WARP_KIT_STATE_DIR:-}" ]; then
  STATE_DIR="$WARP_KIT_STATE_DIR"
elif [ -n "${FOCUSCODE_STATE_DIR:-}" ]; then
  STATE_DIR="$FOCUSCODE_STATE_DIR"
else
  STATE_DIR="$CONFIG_DIR/warp-kit"
fi
SYSTEM_ROOT="${WARPKIT_SYSTEM_ROOT:-/var/lib/warpkit}"
WARP_STATE_DIR="${WARPKIT_WARP_STATE_DIR:-/var/lib/cloudflare-warp}"
WARP_LOG_DIR="${WARPKIT_WARP_LOG_DIR:-/var/log/cloudflare-warp}"
WARP_SOURCE_LIST="${WARPKIT_WARP_SOURCE_LIST:-/etc/apt/sources.list.d/cloudflare-client.list}"
WARP_KEYRING="${WARPKIT_WARP_KEYRING:-/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg}"
TMP_ROOT="${TMPDIR:-${TMP:-${TEMP:-/tmp}}}"
REMOVE_WARP=0
REMOVE_WARP_SET=0
KEEP_WARP=0
FAILED=0

usage() {
  cat <<'EOF'
WARP Kit uninstaller (Linux)

Removes every WARP Kit artifact:
  - the plugin entry from OpenCode's opencode.json (and WARP Kit config backups)
  - the installed plugin folder (~/.local/share/warp-kit-linux)
  - the warpkit terminal command symlink (~/.local/bin/warpkit)
  - the WARP proxy environment and PATH blocks from shell startup files
  - plugin state/snapshots (~/.config/opencode/warp-kit)
  - runtime state files (~/.local/state/opencode/warpkit-*)
  - temporary logs (${TMPDIR:-/tmp}/warpkit-*)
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

log() { printf '\033[1;36m[warp-kit]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warp-kit]\033[0m %s\n' "$*" >&2; }

run_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  elif command -v pkexec >/dev/null 2>&1 && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
    pkexec "$@"
  else
    return 1
  fi
}

log "Removing WARP Kit..."

# ---------------------------------------------------------------------------
# 0. Remember what install-time markers recorded before deleting anything
# ---------------------------------------------------------------------------
WARP_INSTALLED_BY_US=0
CONFIG_CREATED_BY_US=0
PROFILE_CREATED_BY_US=0
[ -f "$INSTALL_DIR/.warpkit-warp-installed" ] && WARP_INSTALLED_BY_US=1
[ -f "$INSTALL_DIR/.warpkit-config-created" ] && CONFIG_CREATED_BY_US=1
[ -f "$INSTALL_DIR/.warpkit-profile-created" ] && PROFILE_CREATED_BY_US=1
if [ "$REMOVE_WARP_SET" -eq 0 ] && [ "$WARP_INSTALLED_BY_US" -eq 1 ]; then
  REMOVE_WARP=1
  log "WARP Kit installed Cloudflare WARP on this machine; it will be removed too."
fi

# ---------------------------------------------------------------------------
# 1. Remove the plugin from OpenCode config (no backup left behind)
# ---------------------------------------------------------------------------
if [ -f "$CONFIG_FILE" ]; then
  if command -v node >/dev/null 2>&1; then
    WARPKIT_CONFIG_FILE="$CONFIG_FILE" WARPKIT_INSTALL_DIR="$INSTALL_DIR" \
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
const isOurs = (p) => {
  if (typeof p !== 'string') return false;
  const expanded = p.replace(/^~(?=$|\/)/, os.homedir());
  const normalized = path.resolve(expanded).replace(/\/+$/, '');
  return normalized === installDir ||
    /(^|[\\/@])warp-kit-linux([\\/@]|$)|(^|[\\/@])opencode-warp-kit([\\/@]|$)/i.test(p);
};
let changed = false;
const removedFrom = [];
// Stable OpenCode reads the top-level `plugin` key; newer builds also use
// `plugins`. Clean both so installs written by any version are uninstalled.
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
      console.log('Removed config backup ' + full);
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
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n');
  fs.renameSync(tmp, file);
  console.log('Removed WARP Kit from ' + file + ' (' + removedFrom.join(', ') + ')');
}
cleanLegacyBackups();
NODE
  else
    warn "Node.js not found - remove the warp-kit-linux entry from $CONFIG_FILE manually."
  fi
else
  log "No OpenCode config at $CONFIG_FILE (skipping config edit)"
fi

# New-style backups are always WARP Kit's own files. Remove them even if
# opencode.json was already deleted or Node is unavailable.
for backup in "$CONFIG_DIR"/opencode.json.warpkit-bak.*; do
  [ -e "$backup" ] || [ -L "$backup" ] || continue
  rm -f -- "$backup"
  log "Removed config backup $backup"
done
if [ "${CONFIG_CREATED_BY_US:-0}" -eq 1 ] && [ -f "$CONFIG_FILE" ] && [ ! -s "$CONFIG_FILE" ]; then
  rm -f -- "$CONFIG_FILE"
  log "Removed empty OpenCode config $CONFIG_FILE"
fi

# ---------------------------------------------------------------------------
# 2. Remove plugin state, snapshots, runtime state, and temporary logs
# ---------------------------------------------------------------------------
if [ -e "$STATE_DIR" ] || [ -L "$STATE_DIR" ]; then
  rm -rf -- "$STATE_DIR"
  log "Deleted state folder $STATE_DIR"
else
  log "No state folder at $STATE_DIR (skipping)"
fi

STATE_OC_DIR="$XDG_STATE_DIR/opencode"
for path in "$STATE_OC_DIR"/warpkit-*; do
  [ -e "$path" ] || [ -L "$path" ] || continue
  rm -rf -- "$path"
  log "Removed runtime state $path"
done

for path in "$TMP_ROOT"/warpkit-auto.log "$TMP_ROOT"/warpkit-reset-*.log "$TMP_ROOT"/warpkit-probe-*; do
  [ -e "$path" ] || [ -L "$path" ] || continue
  rm -rf -- "$path"
  log "Removed temporary file $path"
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

if [ -d "$INSTALL_DIR" ]; then
  if [ -f "$INSTALL_DIR/lib/warp.mjs" ] || [ -f "$INSTALL_DIR/package.json" ]; then
    rm -rf -- "$INSTALL_DIR"
    log "Deleted $INSTALL_DIR"
  else
    warn "$INSTALL_DIR does not look like a WARP Kit install; leaving it alone."
  fi
else
  log "No plugin folder at $INSTALL_DIR (skipping)"
fi

# ---------------------------------------------------------------------------
# 4. Remove the proxy and PATH blocks from shell startup files
# ---------------------------------------------------------------------------
remove_block() {
  local rc="$1" start="$2" end="$3" tmp
  [ -f "$rc" ] || return 0
  grep -qF "$start" "$rc" || return 0
  tmp="$(mktemp)"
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
  cat -- "$tmp" > "$rc"
  rm -f -- "$tmp"
  return 0
}

for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
  [ -f "$rc" ] || continue
  if grep -qF '# >>> warp-kit proxy >>>' "$rc"; then
    remove_block "$rc" '# >>> warp-kit proxy >>>' '# <<< warp-kit proxy <<<'
    log "Cleaned proxy settings from $rc"
  fi
  if grep -qF '# >>> warp-kit path >>>' "$rc"; then
    remove_block "$rc" '# >>> warp-kit path >>>' '# <<< warp-kit path <<<'
    log "Cleaned PATH settings from $rc"
  fi
done
if [ -f "$HOME/.profile" ] && ! grep -q '[^[:space:]]' "$HOME/.profile"; then
  rm -f -- "$HOME/.profile"
  if [ "$PROFILE_CREATED_BY_US" -eq 1 ]; then
    log "Removed empty $HOME/.profile (created by WARP Kit install)"
  else
    log "Removed empty $HOME/.profile"
  fi
fi

# ---------------------------------------------------------------------------
# 5. Remove root-owned WARP Kit backups and reset logs
# ---------------------------------------------------------------------------
if [ -e "$SYSTEM_ROOT" ] || [ -L "$SYSTEM_ROOT" ]; then
  if run_root rm -rf -- "$SYSTEM_ROOT"; then
    log "Deleted $SYSTEM_ROOT"
  else
    warn "Could not remove $SYSTEM_ROOT. Run: sudo rm -rf $SYSTEM_ROOT"
    FAILED=1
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
      warn "Could not purge cloudflare-mesh automatically."
      FAILED=1
    fi
  else
    warn "apt-get not found; remove the Cloudflare WARP package manually."
  fi
  if run_root rm -rf -- "$WARP_SOURCE_LIST" "$WARP_KEYRING" "$WARP_STATE_DIR" "$WARP_LOG_DIR"; then
    log "Removed Cloudflare WARP repo/keyring/state/logs"
  else
    warn "Could not remove some Cloudflare WARP system files (need root)."
    FAILED=1
  fi
  if command -v systemctl >/dev/null 2>&1; then
    run_root systemctl daemon-reload >/dev/null 2>&1 || true
  fi
fi

# Remove empty folders left behind, but never touch non-empty user folders.
rmdir -- "$STATE_DIR" 2>/dev/null || true
rmdir -- "$CONFIG_DIR" 2>/dev/null || true
rmdir -- "$STATE_OC_DIR" 2>/dev/null || true
rmdir -- "$BIN_DIR" 2>/dev/null || true
rmdir -- "$(dirname "$INSTALL_DIR")" 2>/dev/null || true

if [ "$FAILED" -ne 0 ]; then
  warn "WARP Kit was removed for your user, but one or more root-owned items could not be removed."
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
