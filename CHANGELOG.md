# Changelog

All notable changes to WARP Kit for OpenCode (Linux) are documented here.
Current versions follow the package version and matching immutable
`v<version>` tags (historical tags `1.0.0`, `1.1.0`, and `1.3.0` predate that
convention). No tag or release is created automatically by CI.

## [1.3.2] — 2026-12-28

Security and correctness remediation of the audit findings against the local
audit tree `7b5588f`, plus the installer rerun fix. This release supersedes
the unreleased `1.3.1` code that was previously on `main`; `1.3.1` was never
tagged or published. Publishing `v1.3.2` requires the matching immutable tag
to be created explicitly by a maintainer before the manual release workflow
publishes it.

### Policy and recovery

- Removed all provider-quota-driven WARP/exit rotation, limited-route probing,
  and limited-bucket bookkeeping. Provider quota errors are recorded per
  provider/model with `Retry-After` and resumed after the documented cooldown.
- Manual `warpkit reset` / in-place route maintenance is a bounded, single
  attempt for broken WARP routes only; it never probes provider quotas, never
  chases limited exits, and reports explicit `MAINTAINED` / `BUSY` / `FAILED`
  outcomes (`UNKNOWN` is never success).
- Removed the dormant guardian legacy recovery/rotation API and the unused
  `lib/recovery-state.mjs` module.

### Security

- Non-root elevation validates and runs only the root-owned installed helper
  under `/usr/local/lib/warp-kit-linux/lib`; the installer copies helper
  modules as root-owned data. The installer refuses to run as root and
  elevates only fixed commands.
- Proxy credentials are passed to the elevated apply helper on stdin
  (`--proxy-stdin`), and curl proxy configuration is passed on stdin
  (`--config -`) so credentials never appear in process argv.
- The uninstaller removes only allowlisted WARP Kit-owned paths with
  canonical-path, symlink, ownership, and install-marker checks; public
  destructive environment overrides are rejected (exit 2). Test overrides
  require `WARPKIT_UNINSTALL_TEST_MODE=1` and an existing non-symlink
  `WARPKIT_TEST_SANDBOX_ROOT`.
- Installer installs only a pinned immutable commit and verifies the
  Cloudflare WARP apt key fingerprint
  `C068A2B5771775193CBE1F2F6E2DD2174FA1C3BA`; existing checkouts with a
  different remote or local changes are refused rather than overwritten.
- Private log directories (`0700`) live under
  `${XDG_STATE_HOME:-$HOME/.local/state}/opencode/warpkit-logs`; log files use
  `O_NOFOLLOW`/append and are forced to `0600`. Predictable `/tmp/warpkit-*`
  logs are no longer written (only legacy files are cleaned on uninstall).

### Reliability

- Restore is transactional: backup manifests are schema/status/hash validated
  before touching live files, the service must stop cleanly first, files are
  staged and swapped with rollback on failure, and `restore last` skips
  incomplete/invalid backups.
- File locks fsync their parent directory, clean up failed lock creation, and
  reclaim stale locks only after revalidating the exact observed token/inode
  and content.
- `clearAllProviderHealth` preserves corrupt `provider-health.json` bytes as a
  `0600` `.corrupt-*` backup before removing the file.
- NetworkManager/D-Bus detection requires an actual Unix socket for D-Bus and
  verifies NetworkManager through bounded `nmcli`/`systemctl` queries instead
  of PID-file existence.
- Installer rewrites shell startup files atomically with fsync/rename, refuses
  to overwrite symlinked rc files or foreign `warpkit` symlinks, creates
  `.profile` when no startup file exists, and enables auto-reset only after
  WARP verification succeeds.
- Installer reruns ignore its own regular marker files (and `.gitignore`
  excludes them), including legacy untracked markers from older installs,
  while still refusing arbitrary untracked files or symlinked markers; pinned
  upgrades now work after a prior install.
- Uninstaller removes only installer-recorded config backups, preserves
  unrelated empty `.profile` files, and continues safe cleanup with a non-zero
  exit status when `opencode.json` cannot be parsed.
- GUI/TUI labels and controls match route-maintenance/cooldown semantics; GUI
  errors are surfaced, optimistic toggles roll back on RPC failure, and RPC
  reset outcomes are explicit with a safe command fallback.
- Full restart terminates only explicitly targeted, verified OpenCode PIDs of
  the current user; unrelated instances are never killed host-wide.

### Packaging, CI, and docs

- Removed the legacy `gui-experimental.cjs` file and the `./gui-experimental`
  package export. The supported GUI surface is `gui/plugin.toml` +
  `gui/init.js`, with `rpc.cjs` as the single RPC contract source.
- Added this changelog and a manually dispatched release workflow that
  requires an existing immutable tag, validates package/plugin/changelog
  consistency, runs checks, attests build provenance, and requires approval via
  the `release` GitHub environment. It never creates tags.
- CI now runs the strict static/package checks (ShellCheck required in CI),
  coverage thresholds, package tarball smoke, and a dependency contract check
  against the pinned `@opencode/plugin` package where possible.
- Documentation updated for actual restart/cleanup/log/backup behavior,
  provider-quota policy, security scope/limitations, and release evidence/
  sign-off requirements.

## [1.3.0] and earlier

Earlier tagged releases predate this changelog. See the git tags (`1.0.0`,
`1.1.0`, `1.3.0`) and repository history for their changes.
