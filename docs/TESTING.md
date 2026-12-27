# Testing & CI/CD

WARP Kit is tested with Node's built-in test runner (`node --test`), so the
suite has no external test dependencies. Every external system interaction
(`warp-cli`, `systemctl`, `curl`, `opencode`, `apt-get`, `sudo`, OpenCode host
hooks/RPC, and the shell environment) is isolated with temporary directories
and fake executables. Tests never touch the real WARP connection, OpenCode
config, or shell startup files.

## Commands

| Command | Purpose |
| --- | --- |
| `npm test` | Full suite: 96 tests across 10 files |
| `npm run check` | JS/CJS syntax, `bash -n`, package metadata, and ShellCheck when installed |
| `npm run test:coverage` | Node's experimental test coverage report (Node 22+) |

On Debian/Kali/Ubuntu:

```bash
sudo apt-get install -y shellcheck
npm run check
npm test
```

## Feature-to-test matrix

| Feature | Test file | Representative cases |
| --- | --- | --- |
| Prompt-pack store (seed, CRUD, active cap, auto-apply, auto-reset, migration, corrupt state) | `test/store.test.mjs` | First-run seed, duplicate/invalid IDs, edit/remove, max 4 active, legacy state migration, corrupt `state.json` fallback |
| Linux WARP backend selection / exports | `test/warp.test.mjs` | All eight helpers exported and backed by `lib/warp-linux.mjs` |
| WARP status, dry-run, apply, restore, backups, credentials redaction, non-root elevation, in-place rotation, lock contention, CLI errors | `test/warp-linux.test.mjs` | Missing `warp-cli`/`systemctl`, `KeysOnly` round-trip, `Full` rollback, fresh exit handling, proxy mode, sudo/pkexec fallback, live lock refusal, bad mode exit 2 |
| Rescue decision logic and restart snapshot | `test/rescue.test.mjs` | Busy/idle shapes, failed-session classification, flip cap, single-flight coalescing, snapshot merge/save/load, task extraction, restart synthetic detection, deferred restart resume, context-carrying resume text |
| Background WARP guardian and invisible quota recovery | `test/guardian.test.mjs` | Proxy port parsing, proxy environment repair, async command timeout/missing binary, periodic health ticks, WARP reconnect after disconnect/dead proxy, service state checks, backoff retries, attempt cap, busy lock contention, coalescing, cancel/clear/stop |
| OpenCode plugin V2 hooks/commands/tools/RPC and V1 server | `test/plugin.test.mjs` | Setup registration, prompt-pack injection/compaction, all `/warpkit-*` commands, tool permission gating, strict RPC boolean toggles, retry hook rotating in place, hidden retry delays and handoff to guardian, background resume with original task context, `session.step.failed` rescue, success cleanup, auto-reset off/on toggle, no app kill/close |
| Experimental GUI contribution (`gui/init.js`) | `test/gui.test.mjs` | Command/titlebar registration, RPC sync of auto-reset with `output`/`data.output`/raw payload shapes, Set/set/update store adapters, immediate local toggle + server reconciliation, error swallowing, reset via session command POST with RPC fallback, locale keys, TUI command wiring |
| Terminal CLI (`warpkit`) | `test/warpkit-cli.test.mjs` | Help/version/usage errors, status, on/off/toggle/auto, dry-run validation/redaction, apply/restore sudo guidance and delegation, quick reset, lock-held exit 3, restart confirmation, doctor, logs tail validation |
| Quick installer, uninstaller, and Cloudflare WARP install script | `test/installer.test.mjs` | Full install with isolated HOME/XDG, config `plugin`/`plugins` migration and `.warpkit-bak` backups, auto-reset enabled, shell proxy/PATH blocks valid under `bash -n`, idempotent reinstall, changed `BIN_DIR` replacement, `.profile` creation when no rc exists, help/unknown option/non-Linux/unsafe-folder/malformed-config failures, verification failure exit, complete uninstall cleanup of both config keys, config backups, state/snapshots, runtime files, temp logs, `/var/lib/warpkit`, shell blocks and exact shell-file restoration, empty created config/profile deletion, dangling symlink cleanup, foreign symlink/folder safety, malformed config safety, pre-existing WARP kept by default, auto-removal when installer installed WARP (ownership marker set by installer), `--keep-warp`, `--remove-warp` purge/repo/keyring/state cleanup, package install script command sequence |
| Package exports, metadata, syntax, and npm tarball | `test/package.test.mjs` | Semver/name/engines, all `bin` targets executable with shebang, every export and `files` entry exists, tests excluded from tarball, all test files listed in `npm test`, `node --check` on every JS/CJS module and `bash -n` on every script, `npm pack --dry-run` required files/no tests/no workflows, extracted tarball CLI `version` smoke test |

## What is mocked vs. real

- **Real:** repository source files, Node syntax/runtime, shell script execution
  in Bash, config/state files in temporary directories, symlinks, file backups,
  npm pack tarball creation/extraction.
- **Mocked:** Cloudflare WARP CLI/daemon/network routes, systemd service state,
  OpenCode process/host RPC, sudo/pkexec/apt-get, shell startup files under a
  temporary `HOME`.
- **Not covered automatically:** a live Cloudflare WARP account/route rotation,
  real OpenCode host rendering of the experimental GUI/TUI (the GUI logic and
  TUI wiring are tested with a fake host; TSX is not compiled in tests), and
  interactive password prompts. Those require a real desktop/network
  environment and are exercised manually by running `warpkit doctor` /
  `warpkit reset` after installation.

## Continuous integration

`.github/workflows/test.yml` runs on pushes to `main`, pull requests, and manual
dispatch:

1. **Tests (Node 18, 20, 22)** — `npm test` on each supported Node version.
2. **Static checks & package validation** — installs ShellCheck and runs
   `npm run check`.
3. **Coverage (Node 22)** — runs the suite with built-in coverage and publishes
   the report to the workflow summary and artifact.
4. **Package tarball** — builds the npm tarball, verifies contents, checksums
   it, and smoke-tests the extracted CLI.
5. **CI status** — summarizes every job as pass/fail in the run summary and
   fails the workflow if any job did not succeed.

Each job has a timeout, read-only repository permissions, and concurrency
cancellation for superseded runs on the same ref.

## Continuous delivery

`.github/workflows/release.yml` runs when matching semver tags (`*.*.*`) are
pushed, or by manual dispatch with an existing tag:

1. Verifies the tag is unprefixed semver and exactly matches `package.json`.
2. Runs the full test suite.
3. Builds `warp-kit-linux-<version>.tgz` and `SHA256SUMS.txt`.
4. Creates or updates the GitHub Release with generated notes and both assets.

Publishing to npm is intentionally not automated because this project has no
npm registry credentials configured; the tarball attached to the GitHub Release
is the distributable artifact.
