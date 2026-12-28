#!/usr/bin/env bash
# Install the Cloudflare WARP CLI + service (cloudflare-mesh) on Debian/Kali/Ubuntu.
# Usage: bash scripts/install-cloudflare-warp-linux.sh
# Run as your regular user; only individual fixed system commands are elevated.
# Does not register or connect the device; use scripts/quick-install-linux.sh for the full setup.
set -euo pipefail

# Pinned Cloudflare WARP apt repository signing-key fingerprint. The downloaded
# key must match this exact fingerprint before it is installed. Rotation: verify
# the new fingerprint against Cloudflare's published documentation, update this
# constant in a reviewed commit, and re-run the installer/tests.
CLOUDFLARE_WARP_KEY_FPR="C068A2B5771775193CBE1F2F6E2DD2174FA1C3BA"
CLOUDFLARE_WARP_KEY_URL="https://pkg.cloudflareclient.com/pubkey.gpg"

as_root() {
  if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  elif command -v pkexec >/dev/null 2>&1 && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
    pkexec "$@"
  else
    echo "warp-kit: root privileges are required; install sudo or run as administrator." >&2
    return 1
  fi
}

if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  CODENAME="${VERSION_CODENAME:-}"
  ID="${ID:-linux}"
else
  CODENAME=""
  ID="linux"
fi

case "$CODENAME" in
  bookworm|jammy|noble) REPO_CODENAME="$CODENAME" ;;
  *) REPO_CODENAME="bookworm" ;;
esac

echo "Distro: ${ID} (${CODENAME:-unknown}); Cloudflare repo codename: ${REPO_CODENAME}"

if ! command -v curl >/dev/null 2>&1 || ! command -v gpg >/dev/null 2>&1; then
  as_root apt-get update
  as_root apt-get install -y curl gnupg ca-certificates
fi

tmpdir="$(mktemp -d)"
cleanup() { rm -rf -- "$tmpdir"; }
trap cleanup EXIT
chmod 700 "$tmpdir"
umask 077

keyfile="$tmpdir/cloudflare-warp-pubkey.gpg"
keyring_tmp="$tmpdir/cloudflare-warp-archive-keyring.gpg"
sources_tmp="$tmpdir/cloudflare-client.list"
gnupghome="$tmpdir/gnupg"
mkdir -m 700 "$gnupghome"

# Download to a private file (never pipe an unverified key straight to root).
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
  --output "$keyfile" "$CLOUDFLARE_WARP_KEY_URL"
[ -s "$keyfile" ] || { echo "warp-kit: downloaded Cloudflare WARP key is empty." >&2; exit 1; }

# Verify the key fingerprint independently of apt before installing anything.
key_colons="$(gpg --batch --homedir "$gnupghome" --show-keys --with-colons "$keyfile" 2>/dev/null || true)"
pub_count="$(printf '%s\n' "$key_colons" | grep -c '^pub:' || true)"
primary_fpr="$(printf '%s\n' "$key_colons" | awk -F: '$1 == "pub" { want = 1; next } want && $1 == "fpr" { print toupper($10); exit }')"
if [ "$pub_count" -ne 1 ] || [ "$primary_fpr" != "$CLOUDFLARE_WARP_KEY_FPR" ]; then
  echo "warp-kit: Cloudflare WARP key fingerprint mismatch or multiple keys found." >&2
  echo "  expected: $CLOUDFLARE_WARP_KEY_FPR" >&2
  echo "  got:      ${primary_fpr:-<none>}" >&2
  echo "Refusing to install an unverified apt signing key." >&2
  exit 1
fi
echo "Verified Cloudflare WARP key fingerprint: $CLOUDFLARE_WARP_KEY_FPR"

gpg --batch --yes --homedir "$gnupghome" --dearmor --output "$keyring_tmp" "$keyfile"
[ -s "$keyring_tmp" ] || { echo "warp-kit: dearmoring Cloudflare WARP key failed." >&2; exit 1; }

printf 'deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ %s main\n' \
  "$REPO_CODENAME" > "$sources_tmp"

as_root install -d -m 0755 /usr/share/keyrings
as_root install -m 0644 "$keyring_tmp" /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg
as_root install -m 0644 "$sources_tmp" /etc/apt/sources.list.d/cloudflare-client.list

as_root apt-get update
as_root apt-get install -y cloudflare-mesh

echo
echo "Installed. Verify with:"
echo "  systemctl status warp-svc --no-pager"
echo "  warp-cli --accept-tos status"
echo
echo "If this device has no WARP registration yet:"
echo "  warp-cli --accept-tos registration new"
echo "  warp-cli --accept-tos connect"
echo "or run warpkit reset inside OpenCode for explicit route maintenance."
