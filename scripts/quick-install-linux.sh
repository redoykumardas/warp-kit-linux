#!/usr/bin/env bash
# WARP Kit quick installer for Linux (Kali / Debian / Ubuntu).
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/quick-install-linux.sh | bash
set -euo pipefail

REPO_URL="${WARPKIT_REPO_URL:-https://github.com/redoykumardas/warp-kit-linux.git}"
INSTALL_DIR="${WARPKIT_INSTALL_DIR:-$HOME/.local/share/warp-kit-linux}"
BIN_DIR="${WARPKIT_BIN_DIR:-$HOME/.local/bin}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
CONFIG_FILE="$CONFIG_DIR/opencode.json"
PROXY_URL="http://127.0.0.1:40000"
PROXY_PORT="40000"

usage() {
  cat <<'EOF'
WARP Kit quick installer (Linux: Kali / Debian / Ubuntu)

Installs Cloudflare WARP, connects it in local proxy mode, installs the OpenCode
plugin and the `warpkit` terminal command, adds the plugin to opencode.json
(with a backup), turns auto-reset on, adds the WARP proxy to shell startup
files, and verifies the connection.

Usage:
  curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/quick-install-linux.sh | bash
  bash quick-install-linux.sh [--help]

Environment overrides:
  WARPKIT_INSTALL_DIR   plugin folder (default: ~/.local/share/warp-kit-linux)
  WARPKIT_BIN_DIR       command folder (default: ~/.local/bin)
  WARPKIT_REPO_URL      git repo to clone (default: GitHub main)
EOF
}

for arg in "$@"; do
  case "$arg" in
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
die() { printf '\033[1;31m[warp-kit] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Linux" ] || die "This installer is for Linux only."
command -v node >/dev/null 2>&1 || die "Node.js is required. Install Node.js 18+ first."
node -e 'const m = process.versions.node.split(".").map(Number); if (m[0] < 18) process.exit(1)' \
  || die "Node.js 18+ is required. Current version: $(node --version 2>/dev/null || echo unknown)"
command -v git >/dev/null 2>&1 || die "git is required. Install git first (e.g. sudo apt-get install -y git)."

if ! command -v apt-get >/dev/null 2>&1 && ! command -v warp-cli >/dev/null 2>&1; then
  die "Automatic WARP install supports Debian/Kali/Ubuntu (apt). Install Cloudflare WARP first, then rerun."
fi

run_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  elif command -v pkexec >/dev/null 2>&1 && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
    pkexec "$@"
  else
    die "Root privileges are needed. Install sudo or run this as root."
  fi
}

# ---------------------------------------------------------------------------
# 1. Install the plugin files
# ---------------------------------------------------------------------------
log "Installing plugin files to $INSTALL_DIR"
mkdir -p "$(dirname "$INSTALL_DIR")"
if [ -d "$INSTALL_DIR/.git" ]; then
  git -C "$INSTALL_DIR" remote set-url origin "$REPO_URL" 2>/dev/null || true
  git -C "$INSTALL_DIR" fetch --quiet origin main || true
  git -C "$INSTALL_DIR" checkout --quiet main || true
  if ! git -C "$INSTALL_DIR" merge --ff-only --quiet origin/main 2>/dev/null; then
    if [ -z "$(git -C "$INSTALL_DIR" status --porcelain)" ]; then
      git -C "$INSTALL_DIR" reset --hard --quiet origin/main || true
    else
      warn "Installed copy has local changes; keeping it. Remove $INSTALL_DIR to refresh."
    fi
  fi
elif [ -f "$INSTALL_DIR/package.json" ] && [ -f "$INSTALL_DIR/lib/warp.mjs" ]; then
  log "Using existing plugin directory"
else
  if [ -e "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]; then
    die "$INSTALL_DIR exists and is not a warp-kit checkout. Set WARPKIT_INSTALL_DIR or remove it."
  fi
  git clone --quiet "$REPO_URL" "$INSTALL_DIR"
fi
[ -f "$INSTALL_DIR/lib/warp.mjs" ] || die "Plugin files are incomplete in $INSTALL_DIR"
# Preserve the ownership marker from a previous WARP Kit install so uninstall
# still knows it is allowed to remove WARP automatically.
if [ -f "$INSTALL_DIR/.warpkit-warp-installed" ]; then
  log "Keeping existing marker: WARP was installed by WARP Kit"
fi

# ---------------------------------------------------------------------------
# 1b. Install the `warpkit` terminal command
# ---------------------------------------------------------------------------
log "Installing warpkit command to $BIN_DIR"
mkdir -p "$BIN_DIR"
if [ ! -f "$INSTALL_DIR/bin/warpkit.mjs" ]; then
  warn "bin/warpkit.mjs not found in $INSTALL_DIR; skipping terminal command."
elif [ -e "$BIN_DIR/warpkit" ] && [ ! -L "$BIN_DIR/warpkit" ]; then
  warn "$BIN_DIR/warpkit already exists and is not a symlink; leaving it unchanged."
else
  chmod +x "$INSTALL_DIR/bin/warpkit.mjs" 2>/dev/null || true
  ln -sfn "$INSTALL_DIR/bin/warpkit.mjs" "$BIN_DIR/warpkit"
  log "Installed command: $BIN_DIR/warpkit"
fi

# ---------------------------------------------------------------------------
# 2. Install / start Cloudflare WARP
# ---------------------------------------------------------------------------
if ! command -v warp-cli >/dev/null 2>&1 || ! command -v warp-svc >/dev/null 2>&1; then
  log "Installing Cloudflare WARP (you may be asked for your sudo password)..."
  run_root bash "$INSTALL_DIR/scripts/install-cloudflare-warp-linux.sh"
  touch "$INSTALL_DIR/.warpkit-warp-installed"
else
  log "Cloudflare WARP is already installed (uninstall will keep it unless --remove-warp)"
fi

command -v systemctl >/dev/null 2>&1 || die "systemd/systemctl is required."
if ! systemctl is-active --quiet warp-svc; then
  log "Starting warp-svc..."
  run_root systemctl enable --now warp-svc
  sleep 1
fi
systemctl is-active --quiet warp-svc || die "warp-svc did not start. Check: systemctl status warp-svc"

# ---------------------------------------------------------------------------
# 3. Register and connect WARP in local proxy mode
# ---------------------------------------------------------------------------
if ! warp-cli --accept-tos --no-ansi registration show >/dev/null 2>&1; then
  log "Creating a WARP registration..."
  warp-cli --accept-tos --no-ansi registration new
fi

log "Configuring WARP local proxy on port $PROXY_PORT..."
warp-cli --accept-tos --no-ansi proxy port "$PROXY_PORT" >/dev/null 2>&1 || warn "warp-cli proxy port failed (continuing)"
warp-cli --accept-tos --no-ansi mode proxy >/dev/null 2>&1 || warn "warp-cli mode proxy failed (continuing)"
warp-cli --accept-tos --no-ansi connect >/dev/null 2>&1 || warn "warp-cli connect failed (continuing)"

connected=0
for _ in $(seq 1 30); do
  if warp-cli --accept-tos --no-ansi status 2>/dev/null | grep -qi 'Connected'; then
    connected=1
    break
  fi
  sleep 1
done
[ "$connected" -eq 1 ] || die "WARP did not connect. Check: warp-cli --accept-tos status"
log "WARP is connected"

# ---------------------------------------------------------------------------
# 4. Add the plugin to OpenCode config (with backup)
# ---------------------------------------------------------------------------
log "Updating OpenCode config..."
mkdir -p "$CONFIG_DIR"
if [ ! -f "$CONFIG_FILE" ]; then
  touch "$INSTALL_DIR/.warpkit-config-created"
fi
WARPKIT_CONFIG_FILE="$CONFIG_FILE" WARPKIT_PLUGIN_PATH="$INSTALL_DIR" node <<'NODE'
const fs = require('fs');
const file = process.env.WARPKIT_CONFIG_FILE;
const pluginPath = process.env.WARPKIT_PLUGIN_PATH;
let config = {};
if (fs.existsSync(file)) {
  const raw = fs.readFileSync(file, 'utf8');
  try {
    config = JSON.parse(raw);
  } catch (e) {
    console.error('warp-kit: cannot parse ' + file + ': ' + e.message);
    process.exit(1);
  }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const backup = file + '.warpkit-bak.' + stamp;
  if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
  console.log('Backed up config to ' + backup);
}
const oldList = Array.isArray(config.plugin) ? config.plugin : [];
const newList = Array.isArray(config.plugins) ? config.plugins : [];
const oldWarpKit = (p) =>
  typeof p === 'string' && (
    /(^|[\\/@])warp-kit-linux([\\/@]|$)/i.test(p) ||
    /(^|[\\/@])opencode-warp-kit([\\/@]|$)/i.test(p)
  );
// Stable OpenCode reads the top-level `plugin` key; keep any other entries
// in the newer `plugins` array untouched while moving Warp Kit to `plugin`.
const pluginList = oldList.filter((entry) => !oldWarpKit(entry));
pluginList.push(pluginPath);
config.plugin = pluginList;
const remainingNew = newList.filter((entry) => !oldWarpKit(entry));
if (remainingNew.length) config.plugins = remainingNew;
else if ('plugins' in config) delete config.plugins;
fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
console.log('Added plugin: ' + pluginPath);
NODE

# ---------------------------------------------------------------------------
# 5. Enable auto-reset
# ---------------------------------------------------------------------------
log "Enabling auto-reset (turn off later with /warpkit-autoreset off)"
WARPKIT_INSTALL_DIR="$INSTALL_DIR" node --input-type=module <<'NODE'
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const dir = process.env.WARPKIT_INSTALL_DIR;
const store = await import(pathToFileURL(path.join(dir, 'lib', 'store.mjs')).href);
store.setAutoReset(true);
console.log('Auto-reset: ON');
NODE

# ---------------------------------------------------------------------------
# 6. Add proxy environment for new terminals
# ---------------------------------------------------------------------------
log "Adding WARP proxy environment to shell startup files..."
BLOCK_START='# >>> warp-kit proxy >>>'
BLOCK_END='# <<< warp-kit proxy <<<'
BLOCK="$BLOCK_START
export HTTP_PROXY=\"\${HTTP_PROXY:-$PROXY_URL}\"
export HTTPS_PROXY=\"\${HTTPS_PROXY:-$PROXY_URL}\"
export WARP_KIT_PROXY=\"\${WARP_KIT_PROXY:-$PROXY_URL}\"
export NO_PROXY=\"127.0.0.1,localhost,::1\"
export no_proxy=\"\$NO_PROXY\"
# Ensure every manual 'opencode' launch uses the WARP proxy.
opencode() {
  HTTP_PROXY=\"$PROXY_URL\" \\
  HTTPS_PROXY=\"$PROXY_URL\" \\
  WARP_KIT_PROXY=\"$PROXY_URL\" \\
  NO_PROXY=\"127.0.0.1,localhost,::1\" \\
  no_proxy=\"127.0.0.1,localhost,::1\" \\
  command opencode \"\$@\"
}
$BLOCK_END"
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
}
touched=0
for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
  [ -f "$rc" ] || continue
  touched=1
  remove_block "$rc" "$BLOCK_START" "$BLOCK_END"
  printf '\n%s\n' "$BLOCK" >> "$rc"
  log "Updated $rc"
done
if [ "$touched" -eq 0 ]; then
  printf '%s\n' "$BLOCK" > "$HOME/.profile"
  touch "$INSTALL_DIR/.warpkit-profile-created"
  log "Created $HOME/.profile"
fi

# Make sure the terminal command folder is on PATH for new shells.
PATH_BLOCK_START='# >>> warp-kit path >>>'
PATH_BLOCK_END='# <<< warp-kit path <<<'
PATH_BLOCK="$PATH_BLOCK_START
case \":\$PATH:\" in
  *\":$BIN_DIR:\"*) ;;
  *) export PATH=\"$BIN_DIR:\$PATH\" ;;
esac
$PATH_BLOCK_END"
for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
  [ -f "$rc" ] || continue
  remove_block "$rc" "$PATH_BLOCK_START" "$PATH_BLOCK_END"
  printf '\n%s\n' "$PATH_BLOCK" >> "$rc"
  log "Added $BIN_DIR to PATH in $rc"
done

# ---------------------------------------------------------------------------
# 7. Verify
# ---------------------------------------------------------------------------
log "Verifying install..."
WARPKIT_INSTALL_DIR="$INSTALL_DIR" node --input-type=module <<'NODE'
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const dir = process.env.WARPKIT_INSTALL_DIR;
const warp = await import(pathToFileURL(path.join(dir, 'lib', 'warp.mjs')).href);
const result = warp.warpStatus();
console.log(result.text);
if (!/Connected/i.test(result.text)) process.exit(1);
NODE

cat <<EOF

Done! WARP Kit is installed and connected.

Next steps:
  1. Close and reopen OpenCode (or run /reload).
  2. Open a new terminal so the WARP proxy environment and warpkit command load
     (in an already-open terminal: source ~/.zshrc  or  source ~/.bashrc).
  3. Try the terminal command: warpkit status
  4. In OpenCode ask: "Use warpkit_reset action=status"
  5. When the free limit hits, run: warpkit reset
     or let automatic reset handle it (toggle with: warpkit off / warpkit on).

Project: https://github.com/redoykumardas/warp-kit-linux
EOF
