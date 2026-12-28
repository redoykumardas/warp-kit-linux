# Operations Guide — Install, Upgrade, Uninstall, Troubleshooting, Release Gate

This guide is for Ubuntu / Debian / Kali with systemd, Node.js 18+, and
OpenCode already installed and signed in. Commands are run as your normal
user unless noted. The installer itself refuses to run as root and elevates
only fixed system commands.

## 1. Install (one command)

```bash
curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/quick-install-linux.sh | bash
```

What the installer does:

1. Rejects root execution and validates Linux, Node.js 18+, `git`, and
   apt/`warp-cli` availability.
2. Installs Cloudflare WARP if missing. The helper script verifies the
   downloaded apt signing key against the pinned fingerprint
   `C068A2B5771775193CBE1F2F6E2DD2174FA1C3BA` before installing anything, and
   records an ownership marker.
3. Fetches and checks out the **pinned immutable commit** (`PINNED_COMMIT` in
   the installer) into `~/.local/share/warp-kit-linux` as a detached HEAD. An
   existing checkout with a different `origin` remote or local changes is
   refused rather than overwritten/retargeted; fetch/checkout failure leaves
   no install marker.
4. Copies the privileged helper modules (`warp-linux-cli.mjs`,
   `warp-linux-common.mjs`, `warp-linux-reset.mjs`, `warp-linux-usage.mjs`,
   `fs-safe.mjs`, `network-intelligence.mjs`) as root-owned data files into
   `/usr/local/lib/warp-kit-linux/lib` (mode `0644`, root:root); it refuses a
   symlinked helper destination and verifies each file exists after copy.
   Elevated actions later validate that directory ownership/modes and run only
   this installed helper, never user-writable code.
5. Links `~/.local/bin/warpkit` to the installed `bin/warpkit.mjs`, refusing to
   overwrite a foreign symlink or any regular file.
6. Starts `warp-svc`, registers WARP if needed, configures local proxy mode on
   `127.0.0.1:40000`, connects, and waits for `Connected`.
7. Updates `~/.config/opencode/opencode.json` after saving a timestamped
   `opencode.json.warpkit-bak.<timestamp>` backup (mode `0600`). The backup
   path is recorded in `<install>/.warpkit-config-backups` so uninstall removes
   only installer-recorded backups. Config writes are atomic (temp file, fsync,
   rename, parent fsync). If config did not exist, an install marker records
   that so uninstall can remove the created empty file.
8. Atomically rewrites existing shell rc files (`~/.bashrc`, `~/.zshrc`,
   `~/.profile`) with `# >>> warp-kit proxy >>>` and `# >>> warp-kit path >>>`
   blocks (temp + fsync + rename + parent fsync). The proxy block **merges**
   existing `NO_PROXY`/`no_proxy` entries with `127.0.0.1,localhost,::1` and
   wraps manual `opencode` launches. Symlinked rc files are left unchanged with
   a warning. If no regular rc file exists, `~/.profile` is created and marked
   as installer-created (mode `0600`).
9. Verifies WARP `Connected` first; only after verification succeeds does it
   enable cooldown-aware auto-reset in WARP Kit state (provider quota errors
   wait for `Retry-After`/reset and never rotate WARP). Verification failure
   exits non-zero and leaves auto-reset disabled.

After installation, completely close and reopen OpenCode and open a new
terminal so the proxy environment and `warpkit` command are loaded. The
installer does not kill running OpenCode instances.

Public installer overrides are limited to safe absolute path overrides used in
documented setups/tests:

- `WARPKIT_INSTALL_DIR`, `WARPKIT_BIN_DIR`

Isolated tests additionally use `WARPKIT_INSTALL_TEST_MODE=1` with
`WARPKIT_TEST_REPO_URL`, `WARPKIT_TEST_PINNED_COMMIT`, and
`WARPKIT_TEST_HELPER_ROOT`; these are test-only seams and are not needed in
normal use. The installer rejects invalid pins (must be 40 lowercase hex
characters) and unsupported repository URLs.

## 2. Upgrade

### Recommended: rerun the installer

```bash
curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/quick-install-linux.sh | bash
```

- The installer checks out the pinned immutable commit recorded in that
  installer script (detached HEAD, verified with `git rev-parse HEAD`).
- It refuses to update a checkout with a different git remote or local
  changes; it never resets or force-overwrites them. Back up/remove the folder
  or update manually if you need to move past a modified checkout.
- Existing OpenCode config is backed up before edit; plugin entries are
  reconciled idempotently, existing shell blocks are replaced atomically (not
  duplicated), and existing state is preserved.
- Cloudflare WARP is not reinstalled if `warp-cli`/`warp-svc` already exist.
- The root-owned helper is recopied from the pinned install and re-verified.

### Manual upgrade from a pinned checkout

```bash
cd ~/.local/share/warp-kit-linux
git status --short
git fetch --no-tags origin <pinned-commit-from-installer>
git checkout --detach <pinned-commit-from-installer>
# then rerun the installer to verify/refresh helper, symlink, config, and state:
bash scripts/quick-install-linux.sh
```

After upgrade, restart OpenCode and verify:

```bash
warpkit version
warpkit status
warpkit doctor
npm test          # optional, from the repository/install folder
```

### Provider cooldown, network and egress diagnostics

```bash
warpkit provider                              # active provider/model cooldowns
warpkit provider --all                        # include expired records
warpkit provider clear <key|all>              # clear recorded cooldown state
warpkit network                               # read-only interface/route/DNS/proxy audit
warpkit network --probe                       # bounded direct/WARP/egress trace probes
warpkit network --probe --json                # structured result (credentials redacted)
warpkit egress                                # show configured egress expectations
warpkit egress set --mode proxy --proxy http://proxy.example:8080 --expect-ip 203.0.113.10
warpkit egress set --mode gateway --gateway wg0 --expect-ip 203.0.113.10
warpkit egress reset                          # back to mode=direct defaults
```

- `warpkit network` is read-only: it never edits routes, DNS, NetworkManager
  profiles, or WARP settings. It reports NetworkManager only when verified via
  bounded `nmcli`/`systemctl` checks (D-Bus requires an actual Unix socket) and
  otherwise falls back to `ip`/read-only inspection. `UNKNOWN` / unverified
  egress is reported as `unverified`, never `ok`.
- `warpkit egress` only persists validated expectations in `state.json`
  (`direct`, `gateway`, or `proxy` plus optional expected exit IPv4/IPv6).
  Verify them with `warpkit network --probe`.
- Proxy credentials are redacted in output/logs and passed to curl through
  stdin config (`--config -`), and to elevated apply via stdin
  (`--proxy-stdin`), never in argv. Children still inherit proxy environment
  variables when configured; local users able to inspect a process's
  environment (for example `/proc/<pid>/environ`) may see those environment
  values, so do not pass credentials through untrusted shared accounts.
- Clearing a provider cooldown clears local records only; it cannot reset an
  upstream provider quota. Wait for the documented reset or configure an
  authorized provider/API key.
- On InstaBox.sh standard plans, do not assume a dedicated/static public IPv4
  exists: official docs say residential IPs are not sold/included and mention
  Enterprise "Dedicated pool or BYOC" or a user-supplied proxy. Configure
  `warpkit egress` only for a proxy/gateway you actually control and verify.

## 3. Uninstall

Close OpenCode and any running `warpkit` command first.

```bash
curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/uninstall-linux.sh | bash
```

Default behavior removes only WARP Kit-owned artifacts at fixed locations:
plugin entries in `opencode.json`, installer-recorded config backups, the
marked plugin folder, the root-owned helper, the `warpkit` symlink, state and
snapshots, runtime state and private logs, marked/legacy temp logs owned by the
current user, WARP Kit shell blocks, a marked installer-created `.profile`, and
`/var/lib/warpkit`. It removes Cloudflare WARP only if the install marker says
WARP Kit installed it; otherwise WARP is kept.

Options:

```bash
# Always keep Cloudflare WARP, even if WARP Kit installed it
curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/uninstall-linux.sh | bash -s -- --keep-warp

# Always purge Cloudflare WARP too (cloudflare-mesh, repo, keyring, state/logs)
curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/uninstall-linux.sh | bash -s -- --remove-warp

# From a local checkout
bash scripts/uninstall-linux.sh --help
```

Safety:

- Public destructive environment overrides (`WARPKIT_INSTALL_DIR`,
  `WARPKIT_BIN_DIR`, `WARPKIT_SYSTEM_ROOT`, `WARPKIT_HELPER_ROOT`, state/log/
  source/keyring paths, etc.) are rejected with exit code 2 before any
  mutation. Test overrides require `WARPKIT_UNINSTALL_TEST_MODE=1` and an
  existing non-symlink `WARPKIT_TEST_SANDBOX_ROOT`; all test paths must stay
  inside that sandbox.
- Every tree/file removal validates canonical path (no symlink traversal),
  ownership, and (for the plugin folder) the install marker immediately before
  deletion. Foreign folders and symlinks are left alone with a warning.
- Only manifest-recorded `opencode.json.warpkit-bak.<timestamp>` backups are
  removed; unrelated files matching similar patterns survive. Legacy backups
  are removed only if their content references this WARP Kit install.
- An unmarked empty `~/.profile` is preserved. Only a `.profile` carrying the
  installer creation marker and no remaining user content is removed.
- If `opencode.json` cannot be parsed, the uninstaller records the failure,
  continues safe non-config cleanup (state, flags, plugin folder, helper, shell
  blocks, etc.), and exits non-zero with a summary. Config file bytes are left
  untouched.
- Old predictable `/tmp/warpkit-*` logs/directories are removed only when owned
  by the current user. New logging uses private state-directory paths.

Manual cleanup (if WARP kept):

```bash
sudo systemctl disable --now warp-svc
sudo apt-get purge -y cloudflare-mesh
sudo rm -f /etc/apt/sources.list.d/cloudflare-client.list /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg
sudo rm -rf /var/lib/cloudflare-warp /var/log/cloudflare-warp
```

## 4. Troubleshooting

| Symptom | Check / resolution |
| --- | --- |
| `warpkit: command not found` | Open a new terminal; confirm `~/.local/bin` is on `PATH` (`export PATH="$HOME/.local/bin:$PATH"`); rerun installer if symlink missing. |
| Plugin not loaded in OpenCode | Restart OpenCode completely. Check `opencode.json` lists `~/.local/share/warp-kit-linux` under `plugin` (or `plugins` on newer builds) and run `warpkit doctor`. |
| `warpkit doctor` reports WARP disconnected | `systemctl status warp-svc`, `warp-cli --accept-tos status`; try `warpkit reset` or `sudo systemctl restart warp-svc`. Check logs with `warpkit logs`. |
| `warp-cli` missing | Rerun installer on apt-based system; verify `curl`/apt access; install `cloudflare-mesh` manually if needed. |
| WARP proxy not working | Verify local proxy mode: `warp-cli --accept-tos settings` should show `WarpProxy`; ensure `127.0.0.1:40000` is used and new terminal has `HTTPS_PROXY=http://127.0.0.1:40000`. `warpkit dry-run`/`status` show detected port/mode. |
| Reset asks for password | Run the exact `sudo ...` command printed, or approve the desktop polkit prompt when available. Root actions (`apply`, `restore`, full reset) require authentication and use only the verified root-owned helper. |
| Provider cooldown `LIMITED until ...` | A quota/rate-limit response was recorded per provider/model. Automatic handling waits for `Retry-After`/reset and resumes the session without rotating WARP; it cannot reset an upstream quota. Wait for the shown time, or configure an authorized API key/paid provider or allowlisted fallback model. `warpkit provider` lists active records; `warpkit provider clear all` clears local records only. |
| Still limited after manual `warpkit reset` | Manual reset is an explicit bounded route-maintenance action; it does not probe provider quotas, chase limited exits, or reset an upstream quota. Wait for the provider's documented reset window or use another authorized provider/model. `warpkit logs` shows outcomes; `UNKNOWN` is never reported as success. |
| Need to check network or dedicated egress | Run `warpkit network --probe` (read-only). For a proxy/gateway/expected exit IP you control, configure `warpkit egress set ...` then verify with `warpkit network --probe --json`. Proxy credentials are redacted in output. |
| Auto-reset did not run | Confirm OpenCode is running (the guardian/orchestrator runs inside OpenCode; there is no separate WARP Kit daemon), `warpkit on` / `/warpkit-autoreset on`, then inspect `warpkit logs` and `warpkit doctor`. |
| Want to disable automation | `warpkit off` or `/warpkit-autoreset off`; a manual `warpkit reset` still works. |
| Reset lock/busy | Another reset may be running; wait for completion or inspect state. Never delete a live lock from another helper; stale/dead-PID locks are reclaimed only after token/inode/content revalidation, and failed lock creation cleans up its own lock. |
| Config/state was hand-edited or corrupted | Corrupt state is preserved as `state.json.corrupt-*` next to `state.json`; safe defaults are regenerated. Corrupt `provider-health.json` is preserved as `provider-health.json.corrupt-*` even on clear-all. Restore from backup if needed. |
| Need to undo a full WARP reset | `warpkit restore last` (or backup id; requires root). Restore validates manifest schema/status/hashes first, requires a clean `warp-svc` stop, stages/swaps with rollback on failure, and `last` skips in-progress/malformed/hash-mismatched backups. Backups live under `/var/lib/warpkit/backups`. |
| Need logs | `warpkit logs --lines 200` (redacts secrets). Private logs live under `${XDG_STATE_HOME:-$HOME/.local/state}/opencode/warpkit-logs/` (`0700` dir, `0600` files, symlink-refusing opens); root reset logs live under `/var/lib/warpkit/logs`. No new `/tmp/warpkit-*` logs are written; only legacy files are cleaned on uninstall. |
| Provider fallback | `warpkit fallback` shows status; `warpkit fallback on <exact-model>` authorizes an allowlisted model; `warpkit fallback off` disables it. Current plugin integration is advisory-only (no silent model switches). |

### Restart semantics

Full restart (`/warpkit-warp-restart`, GUI restart action, `warpkit restart`)
first refreshes the WARP route, then closes and relaunches only the OpenCode
process explicitly identified as the target:

- Plugin-led restart passes the calling OpenCode PID
  (`WARPKIT_RESTART_PID`), which is verified as the current user's OpenCode
  process using `/proc` identity/start-time checks before signalling.
- Other OpenCode instances and unrelated processes are never killed host-wide.
- If no explicit/verified target PID is supplied (for example direct CLI
  `warpkit restart` without `WARPKIT_RESTART_PID`), no process is terminated:
  the route is refreshed and you reopen OpenCode manually from a new terminal.
- In-place route maintenance (`warpkit reset`, `/warpkit-warp-maintain`, quick
  GUI action) never closes OpenCode.

## 5. Real-network validation checklist and release gate

Automated tests mock WARP/OpenCode/network, and CI host-contract checks only
validate the loadable `@opencode/plugin` surface. Before publishing a release
or claiming production readiness for a real environment, run this checklist on
a disposable Kali/Debian/Ubuntu VM (or isolated test host) with a real OpenCode
login and Cloudflare WARP, and record the evidence below.

### Install and boot

- [ ] Fresh install command succeeds from a regular user (root execution is
      refused); output shows `WARP is connected` and `Done! WARP Kit is
      installed and connected.` with exit code 0.
- [ ] Installed checkout is detached at the installer's pinned commit; a
      pre-existing checkout with local changes or a different remote is refused
      without modification.
- [ ] `/usr/local/lib/warp-kit-linux/lib` and its modules are root-owned,
      non-symlink, mode `0644`, and contain the six helper modules.
- [ ] `opencode.json` preserved unrelated keys and has a timestamped backup
      with mode `0600`; plugin entry points to the install folder; backup path
      is recorded in `<install>/.warpkit-config-backups`.
- [ ] Shell rc files contain exactly one proxy block and one PATH block;
      pre-existing `NO_PROXY` entries survived; symlinked rc files were left
      untouched; `bash -n`/real shell sourcing is clean; new terminal has
      `warpkit` on PATH. With no rc files, `.profile` was created with marker.
- [ ] Cloudflare WARP key fingerprint verification passes; a deliberately
      wrong test key is refused before apt repo/keyring changes.
- [ ] `systemctl is-enabled --quiet warp-svc` and
      `systemctl is-active --quiet warp-svc` succeed after reboot/boot.
- [ ] `warpkit doctor` reports healthy; `warpkit status` shows Connected and
      Auto-reset: ON. Simulated verification failure leaves auto-reset off.
- [ ] No unrelated process/config was modified; uninstall dry review lists
      only WARP Kit artifacts.

### Network / WARP recovery

- [ ] `warpkit dry-run` mutates nothing and prints a coherent plan.
- [ ] `warpkit network` reports interfaces/routes/DNS/proxy read-only; with
      `--probe` it reports verified OK only when trace data matches the
      configured expectation, and `unverified`/FAILED otherwise. Proxy
      credentials never appear in text or `--json` output or process argv;
      D-Bus is detected only from an actual Unix socket and NetworkManager
      status is verified rather than inferred from a PID file.
- [ ] `warpkit egress set` validates and persists only real values; proxy mode
      requires `--proxy`, gateway mode requires `--gateway` or `--expect-ip`,
      and a mismatched exit IP fails verification (`--probe` exits non-zero).
- [ ] `warpkit reset` (explicit manual route maintenance) performs a single
      bounded key-refresh/reconnect attempt, verifies the route with a trace
      requiring `warp=on`, keeps OpenCode open, and reports `MAINTAINED`
      (exit 0) only when verification succeeds; otherwise `FAILED` (exit 1)
      with `UNKNOWN`/failure text, never false success. It does not probe
      provider quotas and does not chase limited exits.
- [ ] Force a failed/UNKNOWN route verification (e.g. deterministic test
      endpoint): outcome is failure/`UNKNOWN`, no retry loop, no limited-exit
      bookkeeping, and logs show one bounded attempt rather than polling.
- [ ] In proxy mode (`warp-cli settings` shows WarpProxy), proxy env is used
      and local proxy readiness is verified via a `warp=on` trace; unset/tunnel
      mode routes directly through WARP.
- [ ] Stop `warp-svc` while OpenCode is open: guardian detects unhealthy
      state, attempts bounded reconnect with cooldown, reports deferred health
      while reconnecting, and recovers when service comes back. It does not
      kill OpenCode.
- [ ] Simulate a missing/hung proxy or `warp=off` trace: health reports failure
      (never healthy), no false success, no aggressive polling.

### Session continuity / OpenCode integration

- [ ] Trigger a real provider quota error inside OpenCode: auto-reset records
      a provider/model cooldown (honoring `Retry-After` when present), never
      rotates WARP, delays bounded hidden retries, and at the retry cap or on
      `session.step.failed` schedules a resume for the cooldown reset without
      closing OpenCode. OpenCode stays open and the session resumes with its
      original task context only after the cooldown passes; attempt caps hold.
- [ ] Confirm `warpkit provider` shows `LIMITED until ...` while the cooldown is
      active and that `warpkit reset` is not invoked by the quota path.
- [ ] Run `/warpkit-warp-restart` / GUI restart on a desktop session with a
      second unrelated OpenCode instance running: route refreshes, only the
      targeted verified OpenCode PID closes, it reopens; the unrelated instance
      survives; auth/session state is preserved. Confirm direct CLI restart
      without `WARPKIT_RESTART_PID` leaves instances running and tells you to
      reopen manually, and a non-OpenCode/unverified PID is refused.
- [ ] Confirm `/warpkit-autoreset off|on`, `/warpkit-auto`, status/doctor/logs
      commands, `warpkit_reset` tool actions, and the supported GUI/TUI controls
      function against a real OpenCode host (including RPC
      `getAutoReset/setAutoReset/runReset` outcomes and TUI compile/render).
      Confirm API-missing failures are surfaced and optimistic toggle rollback
      works.
- [ ] Kill/interrupt a reset mid-way; on next run state/locks recover without
      duplicate recovery and snapshots remain valid (`state.json` not
      truncated; corrupt files backed up). A failed restore leaves files
      byte-for-byte unchanged and `restore last` selects an older valid backup.

### Provider policy / limits

- [ ] Confirm an upstream `FreeUsageLimitError`/HTTP 429 is respected: no
      proxy/IP or WARP rotation is triggered by the quota path, no “unlimited”
      claims, and `warpkit fallback` remains off unless explicitly enabled with
      exact allowlisted model IDs. A fresh exit IP must never be treated as a
      quota reset.
- [ ] With fallback enabled, verify only an advisory recommendation/log is
      emitted for allowlisted models; no unauthorized model switch occurs.

### Upgrade / uninstall

- [ ] Rerun installer on a clean pinned checkout upgrades deterministically;
      local modification / wrong-remote refusal preserves user changes;
      config/shell blocks stay singular and helper is recopied.
- [ ] Uninstall default removes only WARP Kit artifacts and keeps pre-existing
      WARP; `--keep-warp` keeps installer-owned WARP; `--remove-warp` purges
      `cloudflare-mesh`, apt repo/keyring, and WARP state/logs. Unrelated
      backups and an unmarked empty `.profile` survive.
- [ ] Malformed config records failure, leaves config bytes untouched, still
      completes safe non-config cleanup, and exits non-zero. Public destructive
      overrides are refused with exit 2 and sentinel files survive; test-mode
      overrides require a sandbox root.
- [ ] Simulated failed atomic rc rewrite leaves the original rc intact and no
      temp files behind.

## 6. Release evidence and sign-off

A release is **not** approved by mocked tests, CI contract checks, or this
checklist alone. Before creating/pushing an immutable annotated release tag and
dispatching `.github/workflows/release.yml`:

1. Run the complete checklist above on disposable real hosts and attach
   sanitized command output/logs as a release evidence artifact.
2. Record the exact OS, kernel, Node/OpenCode/WARP versions, commit/tag under
   test, commands, outputs, failures, and remediation for every failed item.
3. Record explicit owner sign-off. Do not include credentials, WARP private
   identity/license keys, proxy passwords, or session tokens in evidence.
4. Only then create the annotated immutable `v<version>` tag matching
   `package.json`, `gui/plugin.toml`, and `CHANGELOG.md`; then manually dispatch
   the release workflow with that existing tag and explicit confirmation. CI
   never creates tags or releases automatically.

### Release Sign-off Record

| Field | Value |
| --- | --- |
| Version / tag | _fill in (for example `1.3.1` / `v1.3.1`)_ |
| Commit under test | _40-char commit_ |
| Evidence location/date | _link/path and UTC date of checklist runs_ |
| Real-host matrix | _Kali/Debian/Ubuntu versions, Node/OpenCode/WARP versions_ |
| Failed / waived items | _none or explicit rationale_ |
| Security review | _reviewer/date_ |
| Owner Sign-off | _name/date (required before tag + manual release dispatch)_ |
