#!/usr/bin/env bash
# Install the Cloudflare WARP CLI + service (cloudflare-mesh) on Debian/Kali/Ubuntu.
# Usage: bash scripts/install-cloudflare-warp-linux.sh
# Does not register or connect the device; use scripts/quick-install-linux.sh for the full setup.
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
  SUDO=""
else
  SUDO="sudo"
fi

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
  $SUDO apt-get update
  $SUDO apt-get install -y curl gnupg ca-certificates
fi

$SUDO install -d -m 0755 /usr/share/keyrings
curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg \
  | $SUDO gpg --yes --dearmor --output /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg

echo "deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ ${REPO_CODENAME} main" \
  | $SUDO tee /etc/apt/sources.list.d/cloudflare-client.list >/dev/null

$SUDO apt-get update
$SUDO apt-get install -y cloudflare-mesh

echo
echo "Installed. Verify with:"
echo "  systemctl status warp-svc --no-pager"
echo "  warp-cli --accept-tos status"
echo
echo "If this device has no WARP registration yet:"
echo "  warp-cli --accept-tos registration new"
echo "  warp-cli --accept-tos connect"
echo "or run warpkit_reset action=apply inside OpenCode."
