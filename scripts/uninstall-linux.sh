#!/usr/bin/env bash
# WARP Kit uninstaller for Linux (Kali / Debian / Ubuntu).
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/uninstall-linux.sh | bash
#   bash scripts/uninstall-linux.sh [--remove-warp]
set -euo pipefail

INSTALL_DIR="${WARPKIT_INSTALL_DIR:-$HOME/.local/share/warp-kit-linux}"
BIN_DIR="${WARPKIT_BIN_DIR:-$HOME/.local/bin}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
CONFIG_FILE="$CONFIG_DIR/opencode.json"
REMOVE_WARP=0

usage() {
  cat <<'EOF'
WARP Kit uninstaller (Linux)

Removes:
  - the plugin entry from OpenCode's opencode.json (with a backup)
  - the installed plugin folder (~/.local/share/warp-kit-linux)
  - the warpkit terminal command symlink (~/.local/bin/warpkit)
  - the WARP proxy environment and PATH blocks from shell startup files

Usage:
  bash uninstall-linux.sh                 # uninstall WARP Kit, keep Cloudflare WARP
  bash uninstall-linux.sh --remove-warp  # also remove Cloudflare WARP (cloudflare-mesh)
  bash uninstall-linux.sh --help
EOF
}

for arg in "$@"; do
  case "$arg" in
    --remove-warp) REMOVE_WARP=1 ;;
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

log "Removing WARP Kit..."

# ---------------------------------------------------------------------------
# 1. Remove the plugin from OpenCode config (with a backup)
# ---------------------------------------------------------------------------
if [ -f "$CONFIG_FILE" ]; then
  if command -v node >/dev/null 2>&1; then
    WARPKIT_CONFIG_FILE="$CONFIG_FILE" WARPKIT_INSTALL_DIR="$INSTALL_DIR" node <<'NODE'
const fs = require('fs');
const os = require('os');
const path = require('path');
const file = process.env.WARPKIT_CONFIG_FILE;
const installDir = path.resolve(process.env.WARPKIT_INSTALL_DIR).replace(/\/+$/, '');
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
if (!changed) {
  console.log('WARP Kit was not listed in ' + file + ' (nothing to change)');
  process.exit(0);
}
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const backup = file + '.bak.' + stamp;
if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
console.log('Removed WARP Kit from ' + file + ' (' + removedFrom.join(', ') + ')');
console.log('Backup saved at ' + backup);
NODE
  else
    warn "Node.js not found - remove the warp-kit-linux entry from $CONFIG_FILE manually."
  fi
else
  log "No OpenCode config at $CONFIG_FILE (skipping)"
fi

# ---------------------------------------------------------------------------
# 2. Remove the warpkit terminal command and the installed plugin folder
# ---------------------------------------------------------------------------
COMMAND_LINK="$BIN_DIR/warpkit"
if [ -L "$COMMAND_LINK" ]; then
  link_target="$(readlink -f "$COMMAND_LINK" 2>/dev/null || true)"
  expected_target="$(readlink -f "$INSTALL_DIR/bin/warpkit.mjs" 2>/dev/null || true)"
  if [ -n "$expected_target" ] && [ "$link_target" = "$expected_target" ]; then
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
# 3. Remove the proxy and PATH blocks from shell startup files
# ---------------------------------------------------------------------------
remove_proxy_block() {
  local rc="$1" tmp
  [ -f "$rc" ] || return 0
  grep -qF '# >>> warp-kit proxy >>>' "$rc" || return 0
  tmp="$(mktemp)"
  awk '
    /^# >>> warp-kit proxy >>>$/ { skip = 1; next }
    /^# <<< warp-kit proxy <<<$/ { skip = 0; next }
    !skip { print }
  ' "$rc" > "$tmp"
  cat -- "$tmp" > "$rc"
  rm -f -- "$tmp"
  log "Cleaned proxy settings from $rc"
}

remove_path_block() {
  local rc="$1" tmp
  [ -f "$rc" ] || return 0
  grep -qF '# >>> warp-kit path >>>' "$rc" || return 0
  tmp="$(mktemp)"
  awk '
    /^# >>> warp-kit path >>>$/ { skip = 1; next }
    /^# <<< warp-kit path <<<$/ { skip = 0; next }
    !skip { print }
  ' "$rc" > "$tmp"
  cat -- "$tmp" > "$rc"
  rm -f -- "$tmp"
  log "Cleaned PATH settings from $rc"
}

for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
  remove_proxy_block "$rc"
  remove_path_block "$rc"
done

# ---------------------------------------------------------------------------
# 4. Optional: remove Cloudflare WARP itself
# ---------------------------------------------------------------------------
if [ "$REMOVE_WARP" -eq 1 ]; then
  if command -v warp-cli >/dev/null 2>&1; then
    log "Disconnecting Cloudflare WARP..."
    warp-cli --accept-tos disconnect >/dev/null 2>&1 || true
  fi
  if command -v apt-get >/dev/null 2>&1; then
    if [ "$(id -u)" -eq 0 ]; then
      apt-get remove -y cloudflare-mesh || warn "Could not remove cloudflare-mesh automatically."
    elif command -v sudo >/dev/null 2>&1; then
      sudo apt-get remove -y cloudflare-mesh || warn "Could not remove cloudflare-mesh automatically."
    else
      warn "Root privileges needed to remove cloudflare-mesh. Run: sudo apt-get remove cloudflare-mesh"
    fi
  else
    warn "apt-get not found; remove the Cloudflare WARP package manually."
  fi
fi

cat <<'EOF'

Done! WARP Kit is uninstalled.

Next steps:
  1. Close and reopen OpenCode.
  2. Open a new terminal so the old proxy settings are gone.
EOF
if [ "$REMOVE_WARP" -eq 0 ]; then
  cat <<'EOF'
  3. Cloudflare WARP itself was kept. To remove it too:
       sudo apt-get remove cloudflare-mesh
     or rerun this script with --remove-warp.
EOF
fi
