#!/usr/bin/env bash
# WARP Kit quick installer for Linux (Kali / Debian / Ubuntu).
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/quick-install-linux.sh | bash
set -euo pipefail

# Immutable source pin. Installs only this commit (never mutable origin/main).
# The installer refuses to run if the pin is not a full 40-hex commit. Rotation
# requires a reviewed fingerprint/commit change and tests.
PINNED_REPO_URL="https://github.com/redoykumardas/warp-kit-linux.git"
PINNED_COMMIT="d2614026af7190fcc0cc6ea802451351e77da7ad"

INSTALL_DIR="${WARPKIT_INSTALL_DIR:-$HOME/.local/share/warp-kit-linux}"
BIN_DIR="${WARPKIT_BIN_DIR:-$HOME/.local/bin}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
CONFIG_FILE="$CONFIG_DIR/opencode.json"
PROXY_URL="http://127.0.0.1:40000"
PROXY_PORT="40000"

# The root-owned helper location is fixed in production. Test-only overrides
# are honoured only when WARPKIT_INSTALL_TEST_MODE=1 (used by isolated tests).
HELPER_ROOT="/usr/local/lib/warp-kit-linux"
REPO_URL="$PINNED_REPO_URL"
INSTALL_TEST_MODE="${WARPKIT_INSTALL_TEST_MODE:-0}"
if [ "$INSTALL_TEST_MODE" = "1" ]; then
  REPO_URL="${WARPKIT_TEST_REPO_URL:-$PINNED_REPO_URL}"
  PINNED_COMMIT="${WARPKIT_TEST_PINNED_COMMIT:-$PINNED_COMMIT}"
  HELPER_ROOT="${WARPKIT_TEST_HELPER_ROOT:-$HELPER_ROOT}"
fi

usage() {
  cat <<'EOF'
WARP Kit quick installer (Linux: Kali / Debian / Ubuntu)

Installs Cloudflare WARP, connects it in local proxy mode, installs the pinned
OpenCode plugin, copies the root-owned privileged helper to
/usr/local/lib/warp-kit-linux/lib, installs the `warpkit` terminal command,
adds the plugin to opencode.json (with a backup), adds the WARP proxy to shell
startup files, verifies the connection, then enables automatic provider
cooldown recovery.

Run as your regular user (not with sudo/root); the installer elevates only
individual fixed system commands.

Usage:
  curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/quick-install-linux.sh | bash
  bash quick-install-linux.sh [--help]

Environment overrides:
  WARPKIT_INSTALL_DIR   plugin folder (default: ~/.local/share/warp-kit-linux)
  WARPKIT_BIN_DIR       command folder (default: ~/.local/bin)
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
if [ "$(id -u)" -eq 0 ]; then
  die "Run this installer as your regular user, not as root/sudo. It elevates only fixed system commands."
fi
[[ "$PINNED_COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "Installer pin is invalid; refusing to install an unpinned commit."
case "$REPO_URL" in
  https://*|file://*|/* ) ;;
  *) die "Unsupported repository URL: $REPO_URL" ;;
esac
command -v node >/dev/null 2>&1 || die "Node.js is required. Install Node.js 18+ first."
node -e 'const m = process.versions.node.split(".").map(Number); if (m[0] < 18) process.exit(1)' \
  || die "Node.js 18+ is required. Current version: $(node --version 2>/dev/null || echo unknown)"
command -v git >/dev/null 2>&1 || die "git is required. Install git first (e.g. sudo apt-get install -y git)."

if ! command -v apt-get >/dev/null 2>&1 && ! command -v warp-cli >/dev/null 2>&1; then
  die "Automatic WARP install supports Debian/Kali/Ubuntu (apt). Install Cloudflare WARP first, then rerun."
fi

run_root() {
  if command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  elif command -v pkexec >/dev/null 2>&1 && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
    pkexec "$@"
  else
    die "Root privileges are needed. Install sudo or ask an administrator."
  fi
}

# ---------------------------------------------------------------------------
# 1. Install the pinned plugin files
# ---------------------------------------------------------------------------
log "Installing pinned plugin files to $INSTALL_DIR"
mkdir -p "$(dirname "$INSTALL_DIR")"

checkout_pinned() {
  local head
  git -C "$INSTALL_DIR" fetch --quiet --no-tags origin "$PINNED_COMMIT" || \
    git -C "$INSTALL_DIR" fetch --quiet --no-tags --depth 1 origin "$PINNED_COMMIT" || \
    die "Could not fetch pinned commit $PINNED_COMMIT from $REPO_URL"
  git -C "$INSTALL_DIR" checkout --quiet --detach "$PINNED_COMMIT" || \
    die "Could not check out pinned commit $PINNED_COMMIT"
  head="$(git -C "$INSTALL_DIR" rev-parse HEAD)"
  [ "$head" = "$PINNED_COMMIT" ] || die "Checkout commit mismatch: expected $PINNED_COMMIT, got $head"
}

if [ -d "$INSTALL_DIR/.git" ]; then
  origin_url="$(git -C "$INSTALL_DIR" remote get-url origin 2>/dev/null || true)"
  [ "$origin_url" = "$REPO_URL" ] || \
    die "$INSTALL_DIR has unexpected git remote '$origin_url' (expected $REPO_URL); refusing to update."
  status_entries="$(git -C "$INSTALL_DIR" status --porcelain --untracked-files=all)"
  if [ -n "$status_entries" ]; then
    unexpected=""
    while IFS= read -r entry; do
      [ -n "$entry" ] || continue
      case "$entry" in
        '?? .warpkit-installed'|\
        '?? .warpkit-warp-installed'|\
        '?? .warpkit-config-created'|\
        '?? .warpkit-profile-created'|\
        '?? .warpkit-config-backups')
          marker_name="${entry:3}"
          if [ -L "$INSTALL_DIR/$marker_name" ] || [ ! -f "$INSTALL_DIR/$marker_name" ]; then
            unexpected="$entry"
            break
          fi
          ;;
        *)
          unexpected="$entry"
          break
          ;;
      esac
    done <<< "$status_entries"
    if [ -n "$unexpected" ]; then
      die "$INSTALL_DIR has local changes; refusing to overwrite. Commit/stash or remove it to install pinned $PINNED_COMMIT."
    fi
  fi
  checkout_pinned
elif [ -e "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]; then
  if [ "$INSTALL_TEST_MODE" = "1" ] && [ -f "$INSTALL_DIR/lib/warp.mjs" ]; then
    log "Using test fixture plugin directory"
  else
    die "$INSTALL_DIR exists and is not a pinned warp-kit git checkout. Set WARPKIT_INSTALL_DIR or remove it."
  fi
else
  mkdir -p "$INSTALL_DIR"
  git -C "$INSTALL_DIR" init --quiet
  git -C "$INSTALL_DIR" remote add origin "$REPO_URL"
  checkout_pinned
fi
for required in lib/warp.mjs bin/warpkit.mjs lib/warp-linux-cli.mjs lib/warp-linux-common.mjs \
  lib/warp-linux-reset.mjs lib/warp-linux-usage.mjs lib/fs-safe.mjs lib/network-intelligence.mjs; do
  [ -f "$INSTALL_DIR/$required" ] || die "Plugin files are incomplete in $INSTALL_DIR (missing $required)"
done
[ -f "$INSTALL_DIR/scripts/install-cloudflare-warp-linux.sh" ] || die "Missing WARP install helper in $INSTALL_DIR"
touch "$INSTALL_DIR/.warpkit-installed"

# ---------------------------------------------------------------------------
# 1b. Install the root-owned privileged helper (as data, never executed here)
# ---------------------------------------------------------------------------
log "Installing root-owned privileged helper to $HELPER_ROOT/lib"
if [ -L "$HELPER_ROOT" ] || [ -L "$HELPER_ROOT/lib" ]; then
  die "Privileged helper path must not be a symlink: $HELPER_ROOT/lib"
fi
OWNER_ARGS=(-o root -g root)
if [ "$INSTALL_TEST_MODE" = "1" ]; then
  # Isolated test mode cannot chown to root; production always sets root:root.
  OWNER_ARGS=()
fi
run_root install -d "${OWNER_ARGS[@]}" -m 0755 "$HELPER_ROOT" "$HELPER_ROOT/lib"
for module in warp-linux-cli.mjs warp-linux-common.mjs warp-linux-reset.mjs \
  warp-linux-usage.mjs fs-safe.mjs network-intelligence.mjs; do
  run_root install "${OWNER_ARGS[@]}" -m 0644 "$INSTALL_DIR/lib/$module" "$HELPER_ROOT/lib/$module"
  [ -f "$HELPER_ROOT/lib/$module" ] && [ ! -L "$HELPER_ROOT/lib/$module" ] || \
    die "Privileged helper install failed: $HELPER_ROOT/lib/$module is missing"
done

# ---------------------------------------------------------------------------
# 1c. Install the `warpkit` terminal command (refuse foreign symlinks)
# ---------------------------------------------------------------------------
log "Installing warpkit command to $BIN_DIR"
mkdir -p "$BIN_DIR"
chmod +x "$INSTALL_DIR/bin/warpkit.mjs" 2>/dev/null || true
COMMAND_LINK="$BIN_DIR/warpkit"
COMMAND_TARGET="$INSTALL_DIR/bin/warpkit.mjs"
if [ -L "$COMMAND_LINK" ]; then
  current_target="$(readlink "$COMMAND_LINK" 2>/dev/null || true)"
  if [ "$current_target" = "$COMMAND_TARGET" ]; then
    log "Command link already points at $COMMAND_TARGET"
  else
    warn "$COMMAND_LINK is a symlink to another target; leaving it unchanged."
  fi
elif [ -e "$COMMAND_LINK" ]; then
  warn "$COMMAND_LINK already exists and is not a symlink; leaving it unchanged."
else
  ln -s "$COMMAND_TARGET" "$COMMAND_LINK"
  log "Installed command: $COMMAND_LINK"
fi

# ---------------------------------------------------------------------------
# 2. Install / start Cloudflare WARP (runs as the user; script elevates only
#    fixed apt/gpg/install commands itself)
# ---------------------------------------------------------------------------
if ! command -v warp-cli >/dev/null 2>&1 || ! command -v warp-svc >/dev/null 2>&1; then
  log "Installing Cloudflare WARP (you may be asked for your sudo password)..."
  bash "$INSTALL_DIR/scripts/install-cloudflare-warp-linux.sh"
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
# 4. Add the plugin to OpenCode config (atomic write, with backup)
# ---------------------------------------------------------------------------
log "Updating OpenCode config..."
mkdir -p "$CONFIG_DIR"
CONFIG_PREEXISTED=1
[ -f "$CONFIG_FILE" ] || CONFIG_PREEXISTED=0
WARPKIT_CONFIG_FILE="$CONFIG_FILE" WARPKIT_PLUGIN_PATH="$INSTALL_DIR" WARPKIT_INSTALL_DIR="$INSTALL_DIR" node <<'NODE'
const fs = require('fs');
const path = require('path');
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
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    console.error('warp-kit: ' + file + ' must contain a JSON object');
    process.exit(1);
  }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const backup = file + '.warpkit-bak.' + stamp;
  if (!fs.existsSync(backup)) {
    fs.copyFileSync(file, backup);
    try { fs.chmodSync(backup, 0o600); } catch (_) {}
  }
  // Record installer-created backups so the uninstaller removes only these
  // (never arbitrary files matching a glob).
  const installDir = process.env.WARPKIT_INSTALL_DIR;
  if (installDir) {
    const manifest = path.join(installDir, '.warpkit-config-backups');
    let previous = '';
    try { previous = fs.readFileSync(manifest, 'utf8'); } catch (_) {}
    if (!previous.split('\n').includes(backup)) {
      fs.appendFileSync(manifest, backup + '\n', { encoding: 'utf8', mode: 0o600 });
    }
  }
  console.log('Backed up config to ' + backup);
}
const oldList = Array.isArray(config.plugin) ? config.plugin : [];
const newList = Array.isArray(config.plugins) ? config.plugins : [];
const oldWarpKit = (p) =>
  typeof p === 'string' && (
    /(^|[\\/@])warp-kit-linux([\\/@]|$)/i.test(p) ||
    /(^|[\\/@])opencode-warp-kit([\\/@]|$)/i.test(p)
  );
const pluginList = oldList.filter((entry) => !oldWarpKit(entry));
pluginList.push(pluginPath);
config.plugin = pluginList;
const remainingNew = newList.filter((entry) => !oldWarpKit(entry));
if (remainingNew.length) config.plugins = remainingNew;
else if ('plugins' in config) delete config.plugins;
const tmp = file + '.warpkit-tmp-' + process.pid;
try {
  const fd = fs.openSync(tmp, 'wx', 0o600);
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
try { fs.chmodSync(file, 0o600); } catch (_) {}
console.log('Added plugin: ' + pluginPath);
NODE
if [ "$CONFIG_PREEXISTED" -eq 0 ]; then
  touch "$INSTALL_DIR/.warpkit-config-created"
fi

# ---------------------------------------------------------------------------
# 5. Add proxy environment and PATH for new terminals (atomic rc rewrites)
# ---------------------------------------------------------------------------
log "Adding WARP proxy environment to shell startup files..."
BLOCK_START='# >>> warp-kit proxy >>>'
BLOCK_END='# <<< warp-kit proxy <<<'
BLOCK="$BLOCK_START
_warpkit_merge_no_proxy() {
  _warpkit_out=\"\${1:-}\"
  for _warpkit_item in 127.0.0.1 localhost ::1; do
    case \",\$_warpkit_out,\" in
      *\",\$_warpkit_item,\"*) ;;
      *) _warpkit_out=\"\${_warpkit_out:+\$_warpkit_out,}\$_warpkit_item\" ;;
    esac
  done
  printf '%s' \"\$_warpkit_out\"
}
export HTTP_PROXY=\"\${HTTP_PROXY:-$PROXY_URL}\"
export HTTPS_PROXY=\"\${HTTPS_PROXY:-$PROXY_URL}\"
export WARP_KIT_PROXY=\"\${WARP_KIT_PROXY:-$PROXY_URL}\"
export NO_PROXY=\"\$(_warpkit_merge_no_proxy \"\${NO_PROXY:-\${no_proxy:-}}\")\"
export no_proxy=\"\$NO_PROXY\"
# Ensure every manual 'opencode' launch uses the WARP proxy.
opencode() {
  HTTP_PROXY=\"$PROXY_URL\" \\
  HTTPS_PROXY=\"$PROXY_URL\" \\
  WARP_KIT_PROXY=\"$PROXY_URL\" \\
  NO_PROXY=\"\$(_warpkit_merge_no_proxy \"\${NO_PROXY:-\${no_proxy:-}}\")\" \\
  no_proxy=\"\$(_warpkit_merge_no_proxy \"\${NO_PROXY:-\${no_proxy:-}}\")\" \\
  command opencode \"\$@\"
}
$BLOCK_END"

PATH_BLOCK_START='# >>> warp-kit path >>>'
PATH_BLOCK_END='# <<< warp-kit path <<<'
PATH_BLOCK="$PATH_BLOCK_START
case \":\$PATH:\" in
  *\":$BIN_DIR:\"*) ;;
  *) export PATH=\"$BIN_DIR:\$PATH\" ;;
esac
$PATH_BLOCK_END"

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

append_block() {
  local rc="$1" block="$2" tmp
  tmp="$(mktemp "${rc}.warpkit-tmp.XXXXXX")"
  {
    cat -- "$rc"
    printf '\n%s\n' "$block"
  } > "$tmp"
  chmod --reference="$rc" "$tmp" 2>/dev/null || true
  sync -f "$tmp" 2>/dev/null || true
  if ! mv -f -- "$tmp" "$rc"; then
    rm -f -- "$tmp"
    return 1
  fi
  sync -f "$(dirname "$rc")" 2>/dev/null || true
}

rc_files=()
for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
  if [ -L "$rc" ]; then
    warn "$rc is a symlink; leaving it unchanged."
  elif [ -f "$rc" ]; then
    rc_files+=("$rc")
  fi
done
if [ "${#rc_files[@]}" -eq 0 ]; then
  printf '%s\n' '# Created by WARP Kit installer' > "$HOME/.profile"
  chmod 600 "$HOME/.profile" 2>/dev/null || true
  touch "$INSTALL_DIR/.warpkit-profile-created"
  rc_files+=("$HOME/.profile")
  log "Created $HOME/.profile"
fi

for rc in "${rc_files[@]}"; do
  remove_block "$rc" "$BLOCK_START" "$BLOCK_END"
  append_block "$rc" "$BLOCK"
  remove_block "$rc" "$PATH_BLOCK_START" "$PATH_BLOCK_END"
  append_block "$rc" "$PATH_BLOCK"
  log "Updated $rc"
done

# ---------------------------------------------------------------------------
# 6. Verify before enabling automatic handling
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

# ---------------------------------------------------------------------------
# 7. Enable cooldown-aware auto-reset only after verification succeeded
# ---------------------------------------------------------------------------
log "Enabling automatic provider-cooldown recovery (turn off later with /warpkit-autoreset off)"
WARPKIT_INSTALL_DIR="$INSTALL_DIR" node --input-type=module <<'NODE'
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const dir = process.env.WARPKIT_INSTALL_DIR;
const store = await import(pathToFileURL(path.join(dir, 'lib', 'store.mjs')).href);
store.setAutoReset(true);
console.log('Auto-reset: ON');
NODE

cat <<EOF

Done! WARP Kit is installed and connected.

Next steps:
  1. Close and reopen OpenCode (or run /reload).
  2. Open a new terminal so the WARP proxy environment and warpkit command load
     (in an already-open terminal: source ~/.zshrc  or  source ~/.bashrc).
  3. Try the terminal command: warpkit status
  4. In OpenCode ask: "Use warpkit_reset action=status"
  5. Provider quota/free-limit errors are recorded as cooldowns (honoring
     Retry-After) and sessions resume after the reset without rotating WARP
     (toggle automatic handling with: warpkit off / warpkit on). Use
     "warpkit reset" only for explicit WARP route maintenance.

Project: https://github.com/redoykumardas/warp-kit-linux
EOF
