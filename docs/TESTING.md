# Testing & CI/CD

WARP Kit is tested with Node's built-in test runner (`node --test`), so the
suite has no external test dependencies. Every external system interaction
(`warp-cli`, `systemctl`, `curl`, `opencode`, `apt-get`, `sudo`, OpenCode host
hooks/RPC, and the shell environment) is isolated with temporary directories
and fake executables. Tests never touch the real WARP connection, OpenCode
config, shell startup files, or root-owned system paths.

## Commands

| Command | Purpose |
| --- | --- |
| `npm test` | Full mocked suite: 11 test files (the runner prints the current test count) |
| `npm run check` | JS/CJS/Bash syntax, package/tarball/export consistency, plugin metadata, workflow/doc guardrails, and ShellCheck |
| `npm run test:coverage` | Node 22+ coverage with enforced thresholds (lines 80%, branches 60%, functions 85%) |
| `npm run contract` | After `npm install`: verifies the pinned `@opencode/plugin` package/API surface used by `gui/init.js` and `rpc.cjs` |

`npm run check` requires ShellCheck in CI (`WARPKIT_REQUIRE_SHELLCHECK=1` or
`CI=true`/GitHub Actions) and fails if it is missing there. Locally it skips
ShellCheck only with an explicit message unless `WARPKIT_REQUIRE_SHELLCHECK=1`
is set.

On Debian/Kali/Ubuntu:

```bash
sudo apt-get install -y shellcheck
npm run check
npm test
npm run test:coverage    # Node 22+
```

## Feature-to-test matrix

| Feature | Test file | Representative cases |
| --- | --- | --- |
| Hardening primitives, engines, and security regressions | `test/hardening.test.mjs` | Atomic writes/copies with file+parent fsync and modes, failed-lock cleanup, stale-lock reclaim with token/inode/content revalidation and live-replacement preservation, lock timeout, corrupt state backup and migration, concurrent state updates, explicit provider fallback allowlist, provider error classification/String statuses + `Retry-After` parsing, provider-health cooldown persistence/locking/`0600`/prune/no-shortening/corrupt-backup including `clearAllProviderHealth`, store network/egress/warp defaults+migration+validated setters, read-only network audit (interfaces/routes/DNS/proxy redaction/NetworkManager vs iproute2/real Unix-socket D-Bus only/egress direct/gateway/proxy probes/UNKNOWN-not-OK/failed-probe fail-closed/WARP `warp=off` failure), network trace `warp=off`/proxy repair/foreign proxy detection, transactional restore (pre-validation, stop failure/no mutation, start failure, mid-swap rename failure rollback, `restore last` selection skipping in-progress/malformed/hash-mismatch), private `0700` log dirs/symlink refusal/`0600` enforcement, privileged helper ownership/symlink/completeness validation, `warpkit fallback`/`network`/`egress`/`provider` CLI |
| Prompt-pack store (seed, CRUD, active cap, auto-apply, auto-reset, migration, corrupt state) | `test/store.test.mjs` | First-run seed, duplicate/invalid IDs, edit/remove, max 4 active, legacy state migration, corrupt `state.json` fallback |
| Linux WARP backend selection / exports | `test/warp.test.mjs` | All eight helpers exported and backed by `lib/warp-linux.mjs` |
| WARP status, dry-run, apply, restore, backups, credentials redaction, non-root elevation, route maintenance, lock contention, scoped restart | `test/warp-linux.test.mjs` | Missing `warp-cli`/`systemctl`, `KeysOnly` round-trip with atomic backups, `Full` rollback, fresh exit handling, proxy mode, sudo/pkexec fallback, live lock refusal, PID-reuse lock recovery, local proxy `warp=on` requirement, invalid `--proxy` rejection, missing-probe restart guard, missing option values, bad mode exit 2, one bounded route-maintenance attempt with no provider usage probe, explicit-target PID restart that leaves unrelated OpenCode/process instances alive, refusal for unverified PIDs, non-root helper validation and proxy-secret non-leakage |
| Rescue decision logic and restart snapshot | `test/rescue.test.mjs` | Busy/idle shapes, failed-session classification, flip cap, single-flight coalescing, snapshot merge/save/load, task extraction, restart synthetic detection, deferred restart resume, context-carrying resume text |
| Background WARP guardian and provider cooldown recovery | `test/guardian.test.mjs` | Proxy port parsing, proxy environment repair, async command timeout/missing binary, periodic health ticks, WARP reconnect after disconnect/dead proxy, service state checks, backoff retries, attempt cap, busy lock contention, coalescing, cancel/clear/stop, cooldown recovery waits for reset and resumes without WARP rotation, disabled/clear/cancel/stop behavior, no dormant legacy rotation API |
| OpenCode plugin V2 hooks/commands/tools/RPC and V1 server | `test/plugin.test.mjs` | Setup registration, prompt-pack injection/compaction, all `/warpkit-*` commands, tool permission gating, strict RPC boolean toggles and explicit `runReset` outcome (`MAINTAINED`/`BUSY`/`FAILED`), retry hook records provider cooldown + `Retry-After` and never rotates WARP, non-quota errors do not rotate, bounded hidden retries then handoff to guardian cooldown resume, cooldown resume with original task context, `session.step.failed` quota rescue via cooldown, success cleanup, auto-reset off/on, quota failure never closes OpenCode, manual in-place route maintenance verifies the route |
| Supported GUI surface (`gui/plugin.toml` + `gui/init.js`, RPC contract in `rpc.cjs`) | `test/gui.test.mjs` | Command/titlebar registration, API-contract validation failures surfaced, RPC sync of auto-reset with `output`/`data.output`/raw payload shapes, Set/set/update store adapters, optimistic toggle rollback on RPC failure, reset via RPC with explicit outcome + safe command fallback, surfaced error messages, locale keys, TUI command wiring, removal of legacy `gui-experimental.cjs` |
| Terminal CLI (`warpkit`) | `test/warpkit-cli.test.mjs`, `test/hardening.test.mjs` | Help/version/usage errors, status, on/off/toggle/auto, dry-run validation/redaction, apply/restore sudo guidance and delegation, quick reset, lock-held exit 3, restart confirmation/refresh, doctor, private log-dir tails validation; `network`/`--probe`/`--json` redaction, `egress show/set/reset` validation, `provider show/clear` |
| Quick installer, uninstaller, and Cloudflare WARP install script | `test/installer.test.mjs` | Full install with isolated HOME/XDG and fake sudo/tools, pinned commit clone/detached checkout, invalid pin/fetch failure/dirty checkout/different remote refusal, root-owned helper copy and symlink refusal, config `plugin`/`plugins` migration and recorded `.warpkit-bak` backups, verification-before-auto-reset ordering, atomic rc rewrites and symlinked-rc refusal, `.profile` creation when no rc exists and unmarked empty `.profile` preservation, shell proxy/PATH blocks valid under `bash -n`, idempotent reinstall, changed `BIN_DIR`, help/unknown option/non-Linux/unsafe-folder/malformed-config failures, verification failure exit, uninstall cleanup of config keys/recorded backups/state/runtime/legacy temp logs/system backups/helper/shell blocks, manifest scoping, public destructive-override rejection (exit 2), sandbox-gated test mode, malformed config recorded failure with continued cleanup and exit 1, foreign symlink/folder safety, `NO_PROXY` merge, pre-existing WARP kept by default, auto-removal when installer installed WARP, `--keep-warp`, `--remove-warp` purge/repo/keyring/state cleanup, Cloudflare key fingerprint verify/refuse, installer script command sequence |
| Package exports, metadata, workflows, docs, syntax, and npm tarball | `test/package.test.mjs` | Semver/name/engines, all `bin` targets executable with shebang, only supported exports (`./`, `./rpc`, `./tui`) and no legacy export/file, every export and `files` entry exists, GUI manifest matches package version/entry, tests excluded from package, all test files listed in `npm test`, CHANGELOG entry + release/test workflow guardrails, stale doc-claim checks, `node --check` on every JS/CJS module and `bash -n` on every script, `npm pack --dry-run` required files/no tests/no workflows/no removed legacy files, extracted tarball CLI `version` smoke test |

## What is mocked vs. real

- **Real:** repository source files, Node syntax/runtime, shell script execution
  in Bash, config/state files in temporary directories, symlinks, file backups,
  `npm pack` tarball creation/extraction, and the extracted CLI process.
- **Mocked:** Cloudflare WARP CLI/daemon/network routes, systemd service state,
  OpenCode process/host RPC, sudo/pkexec/apt-get, shell startup files under a
  temporary `HOME`, system paths under an isolated temporary root.
- **Mocked with fake tools/env:** provider `Retry-After` responses and
  provider-health files use synthetic error objects; network audit tests use
  fake `ip`, `curl`, and `nmcli` executables plus temporary resolv.conf/proxy
  env; WARP/OpenCode/systemd/sudo behavior uses fake executables or host stubs.
- **Not covered automatically:** a live Cloudflare WARP registration/route
  rotation, real upstream provider quota/429 behavior, real OpenCode host
  loading/rendering of GUI/TUI (`test/gui.test.mjs` uses a fake host and TSX is
  not compiled in tests), live host network changes (none are performed),
  interactive sudo/pkexec password prompts, and root-owned helper install as
  real uid 0. Those require a real desktop/network environment and are covered
  by the manual checklist in `docs/OPERATIONS.md` (section 5), not by automated
  tests. Instead, tests validate control flow, negative safety cases, and helper
  ownership rejection paths.
- **Host contract check:** `scripts/check-host-contracts.mjs` is run in CI
  after installing the pinned `@opencode/plugin` dependency to prove the
  loadable package/API surface used by `gui/init.js` and `rpc.cjs`. It is not a
  substitute for live OpenCode host rendering. Locally, dependency installation
  is required (`npm install`) before `npm run contract` can run.
- **Real-network evidence is reported separately** in `docs/AUDIT.md`
  (section 10 and the remediation addendum): read-only Debian 13 VPS
  observations of the host network, WARP proxy trace, and upstream
  `FreeUsageLimitError`/HTTP 429 behavior. That evidence is observational and
  does not replace the full real-network checklist; no live provider quota
  bypass or WARP rotation is attempted by the quota path.

## Continuous integration

`.github/workflows/test.yml` runs on pushes to `main`, pull requests, and
manual dispatch, with read-only repository permissions:

1. **Tests (Node 18, 20, 22)** — runs `npm test` on each supported Node version.
2. **Static checks, coverage, package smoke** — installs ShellCheck, runs
   `npm run check` with `WARPKIT_REQUIRE_SHELLCHECK=1`, runs
   `npm run test:coverage` with enforced thresholds, builds/extracts the npm
   tarball and verifies the packed CLI, and uploads the coverage report artifact.
3. **Host dependency contract** — runs `npm install --ignore-scripts` for the
   pinned `@opencode/plugin` and runs `npm run contract`.

Release publishing is a separate **manual workflow only**
(`.github/workflows/release.yml`, `workflow_dispatch`). It never runs on push
and never creates a git tag: a maintainer must first create and push an
annotated immutable `v<version>` tag, configure required reviewers for the
`release` GitHub environment, then dispatch the workflow with that existing tag
and explicit `confirm: publish`. The workflow verifies the existing tag object,
tag/version/CHANGELOG/GUI metadata consistency, reruns checks and tests, builds
and checks the tarball, attests build provenance, and creates the GitHub
release for the existing tag. `docs/OPERATIONS.md` requires recorded real-host
evidence and owner sign-off before dispatching a release.
