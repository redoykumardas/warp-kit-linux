# WARP Kit Linux — Full Audit & Hardening Report

This report covers the audit and refactor of `warp-kit-linux` against the goal:

> Install once → Configure once → Enable once → Open OpenCode → keep working
> automatically, with explicit state, bounded recovery, and no silent false
> success.

The audit preserves the existing CLI, GUI/TUI, RPC contract, OpenCode plugin
hooks/tools, prompt-pack store, and Linux WARP backend interfaces. All changes
were implemented incrementally and validated with the automated test suite and
static checks.

> **Historical baseline / remediation status (2026-12-28):** Sections 1–11
> describe the pre-remediation audit baseline and earlier QA iterations. They
> are retained for traceability and are **superseded** where they mention
> `lib/recovery-state.mjs`, legacy `gui-experimental.cjs`, provider-quota-driven
> rotation/limited-route bookkeeping, D-Bus regular-file acceptance, old test
> counts, pre-remediation restore/lock/log safety, broad uninstaller override
> handling, or missing CI/release automation. See **§12 Remediation addendum**
> for the current commit-scoped behavior, verification results, and remaining
> limitations. Where this historical report conflicts with §12 or the current
> source, §12/current source control.

## 1. Scope & constraints

- Target platform: Linux (Kali / Debian / Ubuntu), `systemd`, Cloudflare WARP
  (`cloudflare-mesh`), OpenCode plugin runtime.
- Preserve backward compatibility for existing commands (`status`, `doctor`,
  `logs`, `on`, `off`, `reset`, `restart`, `apply`, `restore`), GUI, TUI, RPC,
  and plugin tools.
- Recovery policy: WARP + OpenCode first; provider/model fallback only for an
  explicit opt-in allowlist. No quota bypass, no unlimited-use promise, no
  automatic egress/IP rotation intended to evade provider limits.
- State/IO policy: atomic writes, owner-only permissions, bounded locks,
  validation/migration of persisted state, redaction of secrets.
- Validation split: automated tests mock WARP/systemd/OpenCode/network; real
  network validation is a separate manual checklist below.

## 2. Confirmed bugs found in the baseline

The following issues were confirmed by code review and/or regression tests,
then fixed:

### 2.1 Recovery and state correctness

1. **`UNKNOWN` probe results could be reported as success** in the usage reset
   flow and had no bounded failure path. Fixed at the baseline with an explicit
   recovery state machine (`lib/recovery-state.mjs`; **historical — removed in
   remediation**, see §12); `UNKNOWN` is never success and repeated `UNKNOWN`
   results fail after a bounded count.
2. **Unlimited / duplicated rotation paths** could keep retrying without a
   global bound or proper cooldown. Fixed with bounded attempts (`noClose`: 3,
   full: 20), explicit transition validation, and guardian retry/backoff.
3. **Mixed probe results** (one `FREE` then one `LIMITED`) could confirm success
   because the confirmation loop only counted positives. Fixed so any
   `LIMITED` result resets success accumulation and blocks `FREE` confirmation.
4. **WARP rotation failures were not explicitly classified** as route-not-up
   vs verification failure. Fixed result classification and state transitions.
5. **Live lock preemption could signal an unrelated process** that reused a
   stale lock holder's PID. Fixed by verifying `/proc/<pid>/cmdline` before
   preempting and treating reused PIDs as stale.
6. **Reset lock races and PID reuse**: the separate reset lock only retried
   twice, had no owner token, and could treat a reused PID as alive. Fixed with
   unique lock tokens, `/proc` start-time checks, fsync, and 5 bounded attempts.
7. **Missing OpenCode probe still closed/relaunched OpenCode** on a full reset.
   Fixed: without a probe binary, OpenCode is left open and the failure is
   reported; no misleading restart occurs.
8. **Invalid explicit `--proxy` values in the usage reset path** were mostly
   regex-extracted instead of fully validated. Fixed by routing them through
   the shared `resolveProxy` validator before touching WARP.
9. **Local proxy readiness only checked `ip=`** in the Cloudflare trace. A
   proxy that answered without WARP (`warp=off` or missing) was accepted. Fixed
   to require a valid route trace with `warp=on`.

### 2.2 Filesystem and persistence safety

10. **Non-atomic `state.json`, snapshots, reset markers, bad-IP maps, backup
    manifests, and backup/restore copies**. A crash mid-write could truncate or
    corrupt user state. Fixed with `lib/fs-safe.mjs` (`atomicWriteFileSync`,
    `atomicCopyFileSync`, fsync + rename, `0600` default).
11. **Corrupt or invalid state was silently replaced** without preserving the
    bad file. Fixed: corrupt/invalid `state.json` is backed up as
    `state.json.corrupt-*` before defaults are written.
12. **Concurrent state updates could lose writes**. Fixed with cross-process
    `withFileLock` and locked read-modify-write (`updateState`), verified by a
    multi-process test.
13. **Snapshot merges could inflate attempts or lose refreshed fields**.
    Fixed merge behavior: refreshed fields update existing entries while
    preserving the maximum `attempts`; snapshots are saved/loaded under locks
    and bounded in size.
14. **Backup manifests and restore copies were non-atomic** and used legacy
    Windows-oriented labels/wording (`-Apply`, `New-WarpBackup`,
    `Stop-WarpStack`, etc.). Fixed atomic writes/copies and Linux-neutral step
    names/messages.

### 2.3 Network and guardian behavior

15. **Proxy/NO_PROXY handling dropped user entries** when applying WARP proxy
    environment (`NO_PROXY` overwritten with loopback only). Fixed shared
    `mergeNoProxy`/`applyWarpProxyEnv` preserving existing entries; installer
    shell block now merges existing `NO_PROXY`/`no_proxy` at runtime and in the
    `opencode()` wrapper.
16. **Trace `warp=off` was treated as healthy** by parts of the guardian/usage
    path. Fixed trace classification and regression tests.
17. **Guardian reconnect could loop without cooldown/backoff** and did not
    defer health reporting while reconnect was cooling down. Fixed bounded
    cooldown/backoff, proxy env repair, and deferred health reporting.
18. **Installer/upgrader config writes lacked fsync** before rename. Fixed
    `open` + `write` + `fsync` + atomic rename in installer and uninstaller.
19. **Uninstaller env overrides could target `/`, `HOME`, or system directories**
    with `rm -rf`, including through `run_root` (`WARPKIT_SYSTEM_ROOT`,
    `WARP_KIT_STATE_DIR`, WARP state/log/source/keyring paths, install/bin/
    config paths, TMPDIR). Fixed at the baseline with early path-safety
    validation; **historical** — remediation replaces public destructive
    overrides entirely with allowlisted fixed paths plus sandbox-gated test-only
    overrides (§12).

### 2.4 Provider policy and fallback

20. **Provider errors were collapsed into a generic quota check**, losing the
    distinction between quota/exhaustion, auth, rate-limit, server, network, and
    unknown errors. Fixed shared classification in
    `lib/provider-policy.mjs`.
21. **Provider fallback was not explicit, validated, or persisted**. Added
    opt-in `providerFallback.enabled` + exact `models` allowlist with validation,
    migration, CLI management (`warpkit fallback`), and tests.
22. **No authorized fallback integration**: the plugin now only logs an
    advisory fallback suggestion for an explicitly allowlisted model. It does
    **not** silently switch models or bypass quota; automatic switching is a
    documented future/operational decision. Existing gateway-side refusals
    (e.g. HTTP 429 `FreeUsageLimitError`) remain respected.

### 2.5 Packaging, RPC/GUI, CLI, and documentation truthfulness

23. **Runtime dependency was not pinned** while `latest` was used. Pinned
    `@opencode/plugin` to `2.6.7`.
24. **GUI metadata version mismatched package version**. Aligned to the package version (`1.3.2`).
25. **Experimental GUI RPC contract missed `runReset`** while `rpc.cjs` and the
    server registered it. Synced `WarpControl` and added a fallback call in the
    experimental GUI; regression test checks the method sets match.
26. **Helper CLI accepted missing option values** (`--mode`, `--proxy`, `--id`
    at end of argv could silently fall back to defaults). Fixed with explicit
    `missing value for --...` errors (exit 2).
27. **`README.md` and `docs/TESTING.md` overstated CI/release automation**
    (nonexistent release workflow, coverage/package jobs) and implied quota
    bypass / "fresh limit" unlimited usage. Replaced with accurate descriptions,
    limitations, real-network checklist links, and current CI facts.

## 3. Architecture: before vs after

### Before

- `index.mjs` owned plugin hooks, prompt-pack commands, RPC, quota recovery,
  guardian startup, and provider handling in one large surface.
- `lib/warp-linux-usage.mjs` combined probing, rotation, locks, state markers,
  and relaunch decisions with ad-hoc retry logic.
- Guardian/network logic had separate proxy/trace parsing with inconsistent
  handling of `warp=off`, `NO_PROXY`, and reconnect behavior.
- State/snapshot/config writes were mostly direct `writeFileSync`/`copyFileSync`
  without fsync, atomic rename, uniform modes, or cross-process locks.
- No dedicated provider error classification or validated fallback allowlist.
- Uninstaller trusted environment path overrides directly in destructive
  commands.
- Docs described workflows and quota behavior that did not match the repo.

### After (shared engines)

| Engine | Modules | Responsibility |
| --- | --- | --- |
| Core Orchestrator Engine | `index.mjs`, `lib/warp-linux.mjs`, `lib/warpkit-cli.mjs`, `lib/warp-linux-cli.mjs` | Single shared backend for plugin hooks, commands, tools, RPC, CLI, and helper elevation. |
| Network Intelligence Engine | `lib/network-intelligence.mjs`, `lib/warp-linux-guardian.mjs` | Proxy env repair, `NO_PROXY` merge, foreign proxy respect, Cloudflare trace parsing/classification (`warp=on` required), reconnect cooldown/backoff. |
| WARP Self-Healing Engine | `lib/warp-linux-usage.mjs`, `lib/warp-linux-guardian.mjs`, `lib/warp-linux-reset.mjs` | Bounded key/route rotation, proxy mode verification, backups/restore, explicit outcomes, guarded local proxy readiness. |
| Provider Intelligence Engine | `lib/provider-policy.mjs`, `index.mjs`, `lib/store.mjs`, `lib/warpkit-cli.mjs` | Shared error classification and explicit opt-in fallback allowlist; advisory-only fallback logging. |
| Session Continuity Engine | `lib/rescue.mjs`, `lib/store.mjs`, `index.mjs` | Atomic/locked snapshots, single-flight rescue/recovery, bounded resume attempts, original task context preservation. |
| Autonomous Orchestrator | `index.mjs`, `lib/warp-linux-guardian.mjs` (**historical baseline also listed `lib/recovery-state.mjs`; removed in remediation, see §12**) | Bounded provider-cooldown recovery and single-flight guards; `UNKNOWN` is never success; no provider-quota WARP rotation. |
| Safety/IO primitives | `lib/fs-safe.mjs` | Atomic file writes/copies (`0600` default), fsync+rename, bounded O_EXCL file locks with stale/dead-PID recovery. |

Interface compatibility is retained: the eight `lib/warp.mjs` exports are
unchanged, existing CLI commands and plugin command/tool names remain, and the
GUI/TUI/RPC contracts are preserved (with the missing experimental GUI method
synced).

## 4. File changes

| File | Change |
| --- | --- |
| `lib/fs-safe.mjs` (new) | Atomic write/copy primitives and bounded cross-process file locks. |
| `lib/network-intelligence.mjs` (new) | Loopback `NO_PROXY` merge, proxy env apply/clear, foreign proxy detection, trace parsing/classification. |
| `lib/provider-health.mjs` (new) | Locked/atomic provider/model cooldown persistence, `Retry-After` honor/no-shortening, bounded pruning, clear/list/format helpers. |
| `lib/network-audit.mjs` (new) | Read-only interfaces/routes/DNS/proxy/NetworkManager-vs-iproute2 audit, bounded direct/WARP/egress trace probes, expected-exit verification, credential redaction. |
| `lib/provider-policy.mjs` (new) | Provider error classification (quota/auth/billing/rate-limit/timeout/network/server/client/unknown), conservative `Retry-After` extraction/parsing, and explicit fallback allowlist resolution. |
| `lib/recovery-state.mjs` (new at baseline; **removed in remediation §12**) | Dormant recovery state machine with bounded attempts and UNKNOWN failure handling. |
| `lib/store.mjs` | Atomic locked state persistence, corruption backup/migration, validated `providerFallback`, `network`, `egress`, and `warp` config defaults/migration/validated setters. |
| `lib/rescue.mjs` | Atomic/locked bounded snapshot handling and merge fixes. |
| `lib/warp-linux-usage.mjs` | Recovery-state integration, bounded rotation, UNKNOWN handling, trace/`warp=on`, proxy validation, atomic markers, missing-probe restart guard, hardened lock/PID-reuse handling. |
| `lib/warp-linux-reset.mjs` | Atomic manifests/copies, Linux-neutral step names, stale `-Apply` wording fixed, safe restore. |
| `lib/warp-linux-guardian.mjs` | Network intelligence integration, proxy repair, reconnect cooldown/backoff, health reporting, provider cooldown timer/resume without WARP rotation. |
| `lib/warp-linux.mjs` | Rotation result classification fields propagated. |
| `index.mjs` | Shared provider/recovery/network integration, race-safe state updates, single-flight rescue/recovery, advisory fallback, preserved hooks/commands/RPC/tools. |
| `lib/warpkit-cli.mjs` | `fallback`, `network`, `egress`, `provider` commands; provider cooldown and egress summaries in `status`/`doctor`. |
| `lib/warp-linux-cli.mjs` | Missing option value validation; removed duplicate mode pre-check. |
| `rpc.cjs`; legacy `gui-experimental.cjs` (**removed in remediation §12**) | Synced `runReset` RPC contract; version metadata aligned; supported GUI surface is now `gui/plugin.toml` + `gui/init.js`. |
| `scripts/quick-install-linux.sh` | Preserves/merges existing `NO_PROXY`, fsync+atomic config update, existing hardening preserved. |
| `scripts/uninstall-linux.sh` | Path-safety guards for destructive overrides, fsync+atomic config update, existing cleanup preserved. |
| `package.json`, `gui/plugin.toml` | Dependency pinned (`@opencode/plugin` 2.6.7), version synchronized to 1.3.2, test script includes hardening suite. |
| `test/hardening.test.mjs` (new) | Unit/integration coverage for fs-safe, state corruption/concurrency, fallback policy, provider error/`Retry-After` classification, provider-health persistence, store network/egress/warp config, read-only network audit/egress verification/redaction, recovery state, network intelligence, and `fallback`/`network`/`egress`/`provider` CLI. |
| `test/*.test.mjs` | Regression tests for UNKNOWN rotation, guardian `warp=off`, refreshed snapshot merge, proxy readiness, missing probe restart guard, proxy validation, PID-reuse lock, CLI missing values, RPC contract sync, uninstaller path guards, NO_PROXY preservation. |
| `README.md`, `docs/TESTING.md`, `docs/OPERATIONS.md`, `docs/AUDIT.md` | Accurate usage, limitations, CI facts, install/upgrade/uninstall/troubleshooting, testing matrix, audit report. |

## 5. Implementation explanations

### 5.1 Recovery state machine (historical baseline; superseded by §12)

> **Superseded:** `lib/recovery-state.mjs` was removed in remediation. The
> current route-maintenance path is a single bounded attempt with explicit
> `MAINTAINED`/`BUSY`/`FAILED` outcomes and no provider-quota/limited-route
> loop; see §12.

`RecoveryStateMachine` validates explicit states and transitions. Probe
outcomes are `FREE`, `LIMITED`, and `UNKNOWN`; only `FREE` is success.
`unknownStreak` is bounded and maps to failure (`UNKNOWN`), not success. The
`attempts` cap prevents infinite rotation loops. Both `noClose` and full reset
paths use the same state machine.

### 5.2 Atomic state and locking (upgraded in remediation §12)

> **Superseded details:** remediation adds failed-lock unlink cleanup, parent
> directory fsync after rename/lock/release, and stale-lock reclaim that
> revalidates token/inode/content before rename-aside and preserves a raced
> live replacement. See §12.

`atomicWriteFileSync` writes to a unique same-directory temp file with mode
`0600`, fsyncs it, closes it, and renames it. `atomicCopyFileSync` does the
same for backup/restore copies. `withFileLock` uses `O_EXCL` lock files with
owner PID/token metadata and stale detection; dead or timed-out stale locks are
reclaimed safely within a bounded timeout. State read-modify-write cycles use
this lock, and corrupt/invalid state is preserved as a backup before resetting
to safe defaults. Existing legacy state is migrated with defaults.

### 5.3 Network intelligence and WARP self-healing

`applyWarpProxyEnv` sets all proxy variables and merges loopback entries into
`NO_PROXY` without dropping user entries. `clearProxyEnv` removes them for
tunnel mode. The guardian repairs local WARP proxy environment only where
appropriate and respects explicitly configured foreign proxies. Trace
classification rejects `warp=off` and missing routes; local proxy readiness
requires a Cloudflare trace with `warp=on`. Reconnect attempts have cooldown
and backoff, and health checks are deferred while reconnecting. Reset locks use
owner tokens and `/proc` start ticks to avoid PID-reuse false positives and to
avoid killing unrelated processes.

### 5.4 Provider policy

`classifyProviderError` separates quota/exhaustion, authentication/billing,
rate limit, server errors, timeout/DNS/TLS/network failures, client errors,
and unknowns. It parses `Retry-After` from headers (object/`Headers`),
JSON body/response bodies, flattened error messages, and explicit
`retryAfter`/`retryAfterMs` fields, supporting delta-seconds and HTTP-date
values with a 7-day cap. Quota errors are not retried as transient rate
limits; the plugin records a per-provider/model cooldown in
`provider-health.json` (owner-only `0600`, lock-protected, bounded/pruned,
never keyed by exit IP and never containing credentials) and honors a longer
existing `Retry-After` rather than shortening it. Automatic quota handling
never rotates WARP: hidden retries are delayed until the cooldown and bounded
by the existing flip cap, then the guardian resumes the session at reset time.
Fallback is disabled by default; when enabled via
`warpkit fallback on <exact-model-id...>`, only exact allowlisted model IDs are
authorized, validated against a strict pattern, deduplicated, and persisted.
The plugin logs an advisory fallback suggestion; it does not switch models
automatically, preserving user control and quota compliance.

### 5.5 Operational scripts (historical baseline; upgraded in §12)

> **Superseded details:** remediation pins the installer to an immutable
> commit, verifies the Cloudflare key fingerprint, installs a root-owned helper
> validated before elevation, writes config/rc files atomically, enables
> auto-reset only after verification, and restricts uninstaller overrides to
> sandbox-gated test mode with marker/ownership/canonical-path checks. See §12.

The installer preserves existing `NO_PROXY` values (runtime shell block and
`opencode()` wrapper), writes OpenCode config atomically with fsync and mode
`0600`, and keeps existing backups and markers. The uninstaller now validates
all destructive path inputs early (absolute, not `/`, not HOME or its ancestor,
not a top-level/system directory, not overly broad, safe TMP root) before any
config edit or deletion; existing foreign-path protections remain.

## 6. Tests and results

### Automated validation (mocked external systems)

Commands run from `/tmp/opencode/warp-kit-linux`:

```bash
node --test test/*.test.mjs        # or npm test
npm run check                      # syntax, bash -n, metadata, ShellCheck if installed
```

Latest full-suite result is **124 passed, 0 failed** (`npm test`, 11 files) after the master-task changes; `npm run check` passes (ShellCheck unavailable locally, skipped). See `docs/TESTING.md` for the per-file matrix. Tests use fake `warp-cli`,
`systemctl`, `curl`, `opencode`, `apt-get`, `sudo`, and isolated temporary
HOME/XDG/state directories. No test touches real WARP, live OpenCode config,
network egress, or root-owned system paths.

Coverage includes: mocked WARP rotation/proxy/backups/restore/locks, guardian
reconnect/cooldown/proxy repair and provider cooldown resume without rotation,
UNKNOWN/limited/free probe classification, state corruption/concurrent atomic
writes, snapshot merge/load/save, provider policy/`Retry-After` parsing and
allowlist, provider-health persistence/pruning/redaction, network/egress/warp
state validation and migration, mocked read-only network audit and egress
verification/redaction, recovery transitions, CLI errors, installer/uninstaller
round trips, config/NO_PROXY safety, uninstall path guards, RPC contract sync,
package exports/tarball metadata.

### VPS validation (Debian 13, Node 22)

Before the master-task changes, an isolated copy of the repository was tested
on the Debian 13 VPS in `/tmp` with isolated `HOME`/XDG/TMP paths:

- `npm test`: **117 passed, 0 failed** (baseline commit `ec5a5ca`).
- `npm run check`: passed (ShellCheck not installed on the VPS, skipped).
- Read-only live checks: `warp-svc` active and enabled; `warp-cli status`
  `Connected` / `Network: healthy`; WARP proxy mode on `127.0.0.1:40000`.
  Direct Cloudflare trace reported `warp=off`; the local WARP proxy trace
  reported `warp=on`.
- Isolated `warpkit status` and `warpkit dry-run` (live WARP, temporary state)
  succeeded and changed nothing.
- The VPS run caught a test-portability bug: `findOpencode()` fell back to
  fixed `/usr/local/bin/opencode` paths even when the test hid `opencode` from
  `PATH`. Fixed by making an explicit `WARPKIT_OPENCODE` override
  authoritative; the regression test now uses a missing override path and
  passes on both local and VPS environments.
- Re-running locally on a host where `node` and `warp-cli` both live in
  `/usr/bin` exposed a second test-isolation bug: the installer ownership test
  added node's whole directory to `PATH`, leaking the host `warp-cli`. Fixed by
  symlinking only `node` into the minimal test bin directory so the test
  exercises the installer's WARP-install path regardless of host packages.

The temporary VPS test directory was removed after the run. No live OpenCode
config, `/data/home`, running process, or WARP state was modified.

### Real-network validation status

The VPS run above validates live WARP service/proxy status read-only, but
**does not exercise** a live WARP disconnect/reconnect/rotation, OpenCode
close-relaunch/resume, interactive sudo/pkexec prompts, or a controlled
provider success after quota reset. Section 10 reports the master-task live
observations and quota evidence separately. Mocked tests verify control flow
and safety invariants, not live Cloudflare WARP registration changes or
upstream provider quota behavior. Remaining real-network checks must follow
the checklist in `docs/OPERATIONS.md` (section 5). Live provider 429/quota
refusals must be treated as upstream policy, not worked around.

## 7. Limitations

- WARP Kit cannot remove or bypass provider quotas; free-tier/egress/IP
  enforcement is upstream and quota handling never rotates WARP or invents a
  fresh exit. Automatic provider quota handling records per-provider/model
  cooldowns, honors `Retry-After`, waits for the documented reset window, and
  resumes afterwards. Manual `warpkit reset` remains an explicit user action
  for WARP route maintenance and is not a quota reset.
- `warpkit network`/`warpkit egress` are configuration + read-only audit only;
  they do not configure proxies, routes, DNS, or NetworkManager profiles, and
  unverified expectations are reported as `unverified`, not success.
- InstaBox.sh public docs (checked December 2026) do not document a
  dedicated/static public IPv4 feature for standard plans: they state
  residential IPs are not sold/included, mention a user-supplied proxy, and
  list "Dedicated pool or BYOC" only in Enterprise material. Do not assume a
  dedicated egress IP exists without verifying with the provider.
- Provider fallback is allowlist/advisory only; the plugin does not
  autonomously switch OpenCode models.
- WARP Kit ships no separate systemd daemon. The installer enables only the
  upstream `warp-svc` service for boot; guardian/orchestration runs inside the
  OpenCode plugin process, so OpenCode must be running for in-process
  auto-reset/guardian behavior.
- The experimental GUI/TUI host contracts are tested with fakes; TSX is not
  compiled in tests and live desktop rendering needs real-host validation.
- Real installation, sudo/pkexec prompts, WARP network routes, and uninstaller
  purge of real packages require manual validation on a disposable VM.
- No Windows/macOS support (Linux backend intentionally uses `warp-cli`,
  `systemctl`, and apt-based installer paths).
- Full reset/apply/restore operations requiring root depend on sudo/pkexec or
  manual command execution; non-root actions are clearly reported.

## 8. Security and performance findings

### Security

- Installed/persisted state, snapshots, backups, config writes, and manifests
  use owner-only modes (`0600`, backup dirs `0700`) and atomic rename to avoid
  partial/truncated files.
- Secrets (`License` lines, proxy userinfo) are redacted from status, dry-run,
  logs, returned text, and elevated argv display; existing tests cover proxy
  credential non-leakage.
- Preemption of stale reset locks verifies the holder is a WARP Kit helper
  before sending signals; PID reuse is handled with `/proc` start ticks.
- Uninstaller validates destructive environment overrides before any edit/
  deletion, preventing accidental root/homedir deletion from bad env values.
- Provider error classification, `Retry-After` parsing, and fallback validation
  prevent malformed model IDs; fallback is opt-in and advisory only.
  `provider-health.json` stores only non-secret metadata (provider/model key,
  timestamps, classification, retry-after) with mode `0600` and locking.
- Network audit output and `--json` sanitize proxy URLs (userinfo redacted);
  `egress` config validation accepts only http(s)/socks5 URLs, validated
  gateway identifiers, and real IPv4/IPv6 addresses. No credentials are
  written to provider health; proxy URLs are stored in `state.json` because
  they are configuration, and are redacted in displayed/audited output.
- Remaining operational note: root helper commands and sudo/pkexec still
  require user authentication; never run the installer/uninstaller from
  untrusted overrides. No credentials are logged/committed by this repository.

### Performance

- Guardian polling is bounded (default 30s health interval, configurable) with
  reconnect cooldown/backoff; no aggressive tight loops.
- Usage rotations are capped (3 in-place auto, 20 full) and use bounded
  exponential-like sleeps; bad exit buckets expire after 6 hours.
- `NO_PROXY`/proxy operations are pure in-memory; file operations are bounded
  and lock waits have finite timeouts.
- Prompt-pack store caps active packs and entities; output/log payloads are
  clipped/redacted.
- Atomic writes add one fsync per state/config change, an intentional
  durability trade-off for low-frequency operations.
- The provider cooldown engine uses a single timer for the earliest pending
  session and one health poll interval (30s); quota handling performs no
  network rotation and no extra background daemon/polling loop.

## 9. Release assessment (historical baseline; superseded by §12)

> **Superseded:** this assessment predates the full audit findings and
> remediation. See §12 for the post-remediation assessment, release gates, and
> residual limitations. No release/tag was created during remediation.

**Historical status: suitable for controlled local/desktop use after
mock/static validation; requires a real-network smoke pass before broad
release claims.**

Strengths:
- Backward-compatible CLI/plugin/GUI/RPC interfaces and pinned runtime
  dependency.
- Explicit bounded recovery state machine, UNKNOWN-as-failure, single-flight
  rescue, and safe atomic persistence.
- Truthful quota/limitations documentation and safe installer/uninstaller
  path handling.

Open items before a broader stable release:
1. Execute the real-network checklist on disposable Kali/Debian/Ubuntu VMs
   (including real `warp-svc` reconnect, OpenCode relaunch, sudo/pkexec, and
   provider 429 behavior).
2. Decide whether provider fallback should remain advisory-only or gain a
   user-approved automatic switch mechanism; current implementation is
   intentionally advisory/allowlist-only.
3. Add/refresh CI automation if desired: at the historical baseline the
   workflow only ran tests on Node 18/20/22 plus shell syntax/ShellCheck. The
   remediation adds static/package/coverage gates and a manual tag-only release
   workflow (§12).
4. Validate experimental GUI/TUI host rendering on a real OpenCode desktop
   build.


## 10. Master-task audit: provider cooldown, egress intelligence, live evidence

### 10.1 Confirmed production facts (read-only, Debian 13 VPS)

Observed on the production VPS without modifying its config, systemd, state,
or OpenCode processes:

- OS/kernel: Debian 13 (trixie), kernel `6.18.60-instabox`; Node `v22.23.5`,
  npm `10.9.9`; `/usr/bin/warp-cli`, `/usr/local/bin/opencode`.
- Network: `eth0` `172.16.0.2/30`, default route via `172.16.0.1`, no visible
  global IPv6 on `eth0`; DNS `1.1.1.1` / `8.8.8.8`; Docker bridges/veth
  interfaces present. Direct Cloudflare trace `ip=173.201.47.210 loc=US
  warp=off`; WARP proxy trace `ip=2a09:bac5:a6f1:1973::289:82 loc=US warp=on`.
- WARP: installed `2026-12-26 18:11:52 UTC`; service active/enabled; local
  proxy mode `127.0.0.1:40000`.
- OpenCode: no `auth.json`/configured provider; sessions used free `$0` models
  (`deepseek-v4.1-flash-free`, `big-pickle`) on provider `opencode`. First
  successful assistant at `18:14:11`, first free-limit error at `18:22:07`.
  `opencode.db` contained ~286 assistant rows (~236 ok, ~50 errors mostly
  `provider.free-limit`); `opencode.log` had 97 `Free usage limit reached`
  error lines.
- Quota evidence: direct and WARP-proxy probes both returned HTTP 429
  `FreeUsageLimitError`; a single proxy probe at `2026-12-27 22:25:39 UTC`
  returned `retry-after: 4175` (~69.6 minutes, reset ~`23:35 UTC`). The
  existing `warpkit-bad-ips.json` held 55 limited WARP `/64` prefixes; all 55
  tested exits were limited. This confirms a server-side/upstream provider
  quota, not a WARP connectivity failure and not something a new local exit IP
  legitimately fixes.

### 10.2 Root-cause decision and policy

- `FreeUsageLimitError`/HTTP 429 is an upstream provider quota/cooldown issue.
  It is not a WARP/network/VPS failure and must not be answered by rotating
  WARP or cycling IPs to chase a fresh quota. That would be quota evasion and
  is unreliable because WARP exits are shared Cloudflare infrastructure and
  quota is enforced server-side.
- Safe behavior implemented: classify provider errors; record per
  provider/model cooldown in owner-only locked JSON honoring `Retry-After`
  (capped, never shortened by later errors without Retry-After); delay bounded
  hidden retries; at the retry cap or on `session.step.failed`, schedule a
  guardian synthetic resume at the cooldown reset time with original task
  context; never rotate WARP or kill/close OpenCode on quota errors.
- Manual `warpkit reset`/`rpc runReset` remains available as an explicit user
  action for route maintenance; it is not invoked automatically on quota
  errors.
- Provider fallback remains explicit opt-in allowlist and advisory-only; no
  credentials are invented or silently switched.
- InstaBox.sh official docs: machine reaches the internet from a datacenter
  address; residential IPs are not sold/included and users supply their own
  proxy for a fixed site-facing address; outbound network policy can restrict
  domains/ranges (default allows public addresses); Enterprise material
  mentions "Dedicated pool or BYOC". No official dedicated/static public IPv4
  feature was found for standard plans, so WARP Kit does not assume one and
  only validates user-supplied expectations.

### 10.3 Implemented master-task changes

- `lib/provider-policy.mjs`: expanded classification (quota/auth/billing/
  rate-limit/timeout/server/network-DNS-TLS/client/unknown), conservative
  `Retry-After` extraction/parsing from headers/body/message/error fields
  (delta-seconds + HTTP-date, 7-day cap), `retryDelayMs`, status helper;
  preserved `isQuotaError` and fallback allowlist APIs.
- `lib/provider-health.mjs` (new): locked/atomic `provider-health.json`
  (`0600`, bounded/pruned, 24h post-expiry retention, max 50 entries) keyed by
  provider+model; list/get/record/clear/clear-all/format; unknown errors
  create no fabricated cooldown; no secrets or exit IP stored.
- `lib/store.mjs`: backward-compatible `network`, `egress`, and `warp` config
  defaults + migration + strict validated setters (proxy mode requires proxy
  URL; gateway mode requires gateway or expected exit IP; IP/URL/gateway
  validation; boolean/unknown-key rejection).
- `lib/network-audit.mjs` (new): read-only interface/route/DNS/proxy audit,
  NetworkManager/`nmcli`/D-Bus detection with iproute2 fallback, bounded
  direct/WARP/egress trace probes, expected-exit/gateway/proxy verification,
  `unverified` vs `failed` vs `ok` outcomes, proxy credential redaction in
  text and JSON, no host changes.
- `lib/warpkit-cli.mjs`: added `network [--probe] [--json]`,
  `egress [show|set|reset]`, `provider [show|clear]`; `status`/`doctor` show
  active provider cooldowns and egress config; existing commands preserved.
- `lib/warp-linux-guardian.mjs`: added provider cooldown session queue/timer
  and resume callback (`requestCooldownRecovery`) without any WARP rotation;
  integrated clear/cancel/stop/status/stats.
- `index.mjs`: retry hook and `session.step.failed` now classify all provider
  errors; quota records cooldown and delays bounded hidden retry by
  `Retry-After`/cooldown; cap/event queues guardian cooldown resume; removed
  quota-triggered WARP rotation; advisory allowlist fallback preserved;
  comments/help text updated.
- Tests: rewrote legacy plugin tests to assert no WARP rotation on quota and
  added unit/mocked coverage for provider policy, provider health, store
  config, guardian cooldown, read-only network audit/egress/redaction, and
  new CLI commands; total suite now 124 tests.
- Documentation: README, this AUDIT, OPERATIONS and TESTING updated for new
  commands/modules, cooldown semantics, InstaBox findings, mocked-vs-real
  validation, limitations, and security/performance notes.

### 10.4 Validation and results

- Local mocked/static suite: `npm test` → **124 passed, 0 failed** (11 files);
  `npm run check` → passed (ShellCheck not installed locally, skipped).
- Isolated VPS baseline (pre-master-task, commit `ec5a5ca`): `npm test` →
  **117 passed, 0 failed**; `npm run check` passed.
- Isolated VPS current working tree (copied to `/tmp`, separate HOME/XDG/TMP,
  deleted afterwards): `npm test` → **124 passed, 0 failed**; `npm run check`
  passed (ShellCheck not installed, skipped). The first remote run exposed a
  test-ordering race: two quota tests asserted "no fake `warp-cli` calls at
  all" while the guardian's initial health tick could legitimately run
  `warp-cli status`; fixed by asserting specifically that no
  `tunnel rotate-keys` call occurred. Re-run passed 124/124. Production files,
  config, state, and processes were untouched.
- Live read-only audit from the isolated copy with a temporary state dir:
  `warpkit network --probe --json` exited 0 with `readOnly: true`,
  `status: unverified`, `ok: true`, backend `iproute2` (no NetworkManager/
  D-Bus detected), DNS `1.1.1.1`/`8.8.8.8`, direct trace
  `173.201.47.210 warp=off`, and WARP proxy trace
  `2a09:bac1:76e0:518::58e:43 warp=on`; warnings were only "no proxy env in
  this SSH shell" and "no expected exit IP pinned". The WARP exit IP differs
  from earlier observations (shared rotating WARP egress), which is not used
  as a quota reset.
- Real-network read-only checks on VPS: WARP Connected/healthy, proxy
  `127.0.0.1:40000`, direct `warp=off`, WARP proxy `warp=on`; HTTP 429
  `FreeUsageLimitError` with route-dependent `retry-after` observed both
  direct and via WARP; no production config/state/files/processes changed by
  the audit. No WARP rotation was performed for quota.
- Not validated live: post-cooldown provider success/session resume inside the
  running OpenCode host (blocked by exhausted free quota/need for an
  authorized provider or reset window), real WARP disconnect/reconnect/rotation,
  OpenCode restart/relaunch, interactive sudo/pkexec, and GUI/TUI rendering.
  Remaining issues/blockers: production rollout of the master-task changes
  requires explicit approval and an installer/upgrade run; InstaBox standard
  dedicated/static egress IP remains unverified because official docs do not
  document it; provider fallback automatic switching remains intentionally
  unimplemented pending a documented safe OpenCode mechanism.


## 11. QA review (post-master-task): defects fixed and verification

> **Historical iteration:** test counts and findings below reflect the QA pass
> before the full audit remediation; see §12 for current state.

A source review of the master-task implementation and remaining Linux/GUI/CLI
modules found and fixed the following defects (all covered by regression tests
in `test/hardening.test.mjs`; test count 124 -> 126):

1. **Egress probe false success (gateway/direct/proxy).** With
   `mode=gateway` and only `dedicatedGateway` (no `expectedExitIp`), a failed
   direct probe produced no verification check, so `evaluateEgress` could
   return `ok`/`status: ok`; a present local interface also counted as
   "verified". Now a failed probe always fails, a successful probe without an
   expected IP leaves the result `unverified` (when verification is required),
   and only an actual exit-IP match or successful dedicated-proxy probe can set
   `verified: true`. Direct-mode success without `expectedExitIp` no longer
   emits the misleading "run with --probe" warning.
2. **WARP probe accepted `warp=off`.** `auditNetwork()` called `probeTrace()`
   with a proxy URL, which previously bypassed `classifyTraceRoute`; a trace
   with `warp=off` could be reported as WARP route `ok`. WARP proxy probes now
   require `warp=on` via `requireWarp: true`; the live-mocked test asserts
   `probes.warp.ok === false` and a failed `WARP route` check.
3. **Proxy credential leaks in edge cases.** `sanitizeProxyUrl()` only
   redacted URLs with a scheme and stopped at the first `@`, leaking
   scheme-less `user:pass@host` values and passwords containing `@`.
   `redact()` had the same limitation. Redaction now handles multi-`@`
   userinfo, scheme-less proxy values, and path/query boundaries, ignores
   whitespace-only proxy env values, and `evaluateEgress()` returns a
   sanitized `config` itself (not only the `auditNetwork()` wrapper).
4. **Provider error classification precedence and nested shapes.**
   `classifyProviderError()` matched `timeout` text before HTTP 429/5xx, so a
   rate-limit/server error mentioning a timeout was misclassified. Order is now
   explicit status/billing -> quota -> auth -> 429/rate-limit -> 5xx ->
   408/timeout -> DNS/TLS/network -> 4xx client -> unknown. `providerType()`
   and `providerErrorText()` now read nested `data.error`, `response.data`,
   and `cause` shapes; `isQuotaError()` and `classifyProviderError()` use the
   shared nested status/type helpers. The redundant `retryAfterSeconds`
   ternary was removed.
5. **Corrupt `provider-health.json` was silently overwritten.** Corrupt JSON
   now produces a `0600` `provider-health.json.corrupt-<stamp>-<pid>` backup
   before replacement (matching `state.json`); unreadable-but-existing files
   raise instead of being overwritten.
6. **D-Bus detection never matched a real socket.** `detectNetworkBackend()`
   used `statSync(path).isFile()`, which is false for Unix sockets such as
   `/run/dbus/system_bus_socket`. That baseline QA fix accepted sockets and
   regular files; **remediation tightens this to actual Unix sockets only**
   (`isSocket()`) and verifies NetworkManager through bounded
   `nmcli`/`systemctl` checks (§12).
7. **Proxy/guardian consistency.** `hasForeignProxy()` now also inspects
   `WARP_KIT_PROXY` (a foreign value there is respected/warned about rather
   than overwritten), and whitespace-only proxy env values are treated as
   unset in `isLocalProxyUrl()`.
8. **Stale quota-rotation wording.** Installer next-step text, the V2 command
   description, and GUI/TUI auto-reset tooltips still implied automatic WARP
   rotation on quota limit. They now describe cooldown-aware provider recovery
   without WARP rotation; manual reset remains explicitly for route
   maintenance.

### QA validation (mocked/local)

- Local Node `v22.22.2` / npm `9.2.0`: `npm test` -> **126 passed, 0 failed**
  (11 files); `npm run check` -> passed (ShellCheck unavailable locally,
  skipped); `npm run test:coverage` -> 126/126 pass, overall line 89.69%,
  branch 69.14%, funcs 94.22%.
- Isolated VPS (Debian 13, Node `v22.23.5`, npm `10.9.9`) copy of this tree in
  a temporary `/tmp/warpkit-qa-*` directory with isolated HOME/XDG/TMP:
  `npm test` -> **126 passed, 0 failed**; `npm run check` -> passed (ShellCheck
  skipped). Temporary directory and isolated HOME/state were deleted.
- Fresh read-only live audit from an isolated copy on the VPS
  (`warpkit network --probe --json`, exit 0): `readOnly: true`,
  `status: unverified`, `ok: true`, backend `iproute2`,
  `dbusSocket: true`, DNS `1.1.1.1`/`8.8.8.8`, direct probe
  `173.201.47.210 warp=off`, WARP proxy probe
  `2a09:bac5:a6f2:37b9::58d:49 warp=on`. No production config/state/process
  was modified; the WARP exit IP differs from earlier observations (shared
  rotating WARP egress) and is not treated as a quota reset.
- Remaining blockers are unchanged: live post-cooldown provider/session resume
  is blocked by exhausted free quota (needs reset window or authorized
  provider/API key/paid plan); real WARP reconnect/rotation, OpenCode
  restart/relaunch, interactive sudo/pkexec, and GUI/TUI rendering still need
  a disposable real-host pass; production rollout requires explicit approval.


## 12. Remediation addendum — 2026-12-28

This section supersedes the historical claims above for the remediation commit
(recorded in git history; installer pin updated in the follow-up commit).
Findings from the full audit (`CRIT-01..03`, `HIGH-01..11`, `MED-01..04`,
`LOW-01/02`) were addressed in code, tests, packaging, CI workflows, and docs.
No git tag or release was created by remediation.

### 12.1 Policy and recovery guarantees (current)

- **No quota evasion:** provider quota errors (`FreeUsageLimitError`, HTTP 429)
  are recorded per provider/model in private `provider-health.json` (mode
  `0600`, locked/atomic), honor `Retry-After` without shortening, wait for the
  documented cooldown, and resume sessions without rotating WARP. There is no
  provider usage probe, force-rotation flag, limited-bucket bookkeeping,
  limited-exit chasing, or dormant legacy recovery API (`forceRotate`,
  `requestRecovery`, `lib/recovery-state.mjs` removed).
- **Manual route maintenance only:** `warpkit reset` / quick GUI action /
  `warpkit-warp-maintain` performs one bounded key-refresh and reconnect
  attempt (`maintainRouteOnce`), requires trace verification with `warp=on`,
  never closes OpenCode, and reports explicit `MAINTAINED` / `BUSY` / `FAILED`
  outcomes where `UNKNOWN` is never success. Full registered reset remains an
  explicit user action (`warpkit reset --full`, apply/restore).
- **Scoped restart:** `WARPKIT_RESTART_PID` targets only verified current-user
  OpenCode PIDs with executable/start-time checks; unrelated OpenCode instances
  and unrelated processes are never killed. Missing/unverified PID refuses
  termination. Plugin-led restarts pass the calling OpenCode PID; detached
  relaunch uses a terminal emulator or private `opencode-launch.log` fallback.

### 12.2 Security guarantees and residual limitations (current)

- **Root helper validation:** non-root elevation validates and executes only
  the root-owned installed helper under `/usr/local/lib/warp-kit-linux/lib`
  (canonical path, ownership, modes, symlink refusal, complete module set).
  The installer runs as the regular user, refuses root execution, copies that
  helper as root-owned data, and elevates only fixed commands.
- **Credentials:** proxy userinfo is never placed in process argv. Elevated
  apply receives authenticated proxies through stdin (`--proxy-stdin`); curl
  receives proxy config through stdin (`--config -`). Output/logs redact proxy
  URLs and license/identity values. Residual exposure: children still inherit
  configured proxy environment variables, and a same-user process that can
  read `/proc/<pid>/environ` can observe environment values; do not use
  credentialed proxy env on shared/untrusted accounts. Proxy URLs stored in
  `state.json` are configuration and are mode-protected/redacted in display.
- **Supply chain:** the installer fetches/checks out only the pinned immutable
  40-hex commit (detached; remote and dirty-tree checks), and the Cloudflare
  WARP apt key must match fingerprint
  `C068A2B5771775193CBE1F2F6E2DD2174FA1C3BA` before repository/keyring install.
  A wrong/multiple key is refused. Rotation requires a reviewed fingerprint
  update and tests.
- **Uninstaller:** public destructive path overrides are rejected with exit 2.
  Test overrides require `WARPKIT_UNINSTALL_TEST_MODE=1` plus an existing
  non-symlink sandbox root and remain confined inside it. Removal checks
  canonical paths, symlink refusal, ownership, and install markers. Only
  installer-manifest-recorded config backups, marked `.profile`, and marked
  plugin folders are removed; unrelated files and unmarked empty `.profile`
  survive. Malformed `opencode.json` is recorded as a failure, config bytes
  remain untouched, safe non-config cleanup continues, and the exit status is 1.
- **Logs:** private log directory
  `${XDG_STATE_HOME:-$HOME/.local/state}/opencode/warpkit-logs` is `0700`; log
  files are opened with `O_NOFOLLOW`/append, fstat-validated as regular files
  owned by the user, and forced to `0600`. No new predictable `/tmp` logs are
  written; uninstaller removes only legacy `/tmp/warpkit-*` paths owned by the
  current user. `warpkit logs` reads private log dirs and rejects symlinks/
  non-regular files.
- **Restore transactions:** backup manifests have schema/status/file/hash
  validation before live mutation; restore requires a clean `warp-svc` stop;
  files are staged and swapped transactionally with byte-for-byte rollback on
  failure; `restore last` skips `in_progress`/malformed/hash-mismatched backups.
  Residual limitation: restore still depends on systemctl stopping the service
  and root privileges; live root restore was not exercised locally.
- **Locks and writes:** atomic writes/copies fsync the file and parent
  directory; file locks fsync parent directories, unlink failed own lock
  creation, and reclaim stale locks only after revalidating the observed
  token/inode/content and preserving a raced live replacement.
- **Corrupt evidence:** `clearAllProviderHealth` preserves corrupt
  `provider-health.json` bytes as a `0600` `.corrupt-*` backup before clearing,
  matching other write paths.
- **Network detection:** D-Bus presence requires an actual Unix socket
  (`isSocket()` only). NetworkManager activation is verified with bounded
  `nmcli`/`systemctl` queries; stale PID files or regular files do not produce
  a false positive. Audit remains read-only.

### 12.3 Packaging, GUI/TUI, CI, and docs (current)

- Supported GUI surface is `gui/plugin.toml` + `gui/init.js`, with `rpc.cjs` as
  the sole RPC/result schema source (`RunResetResult` with `outcome` =
  `MAINTAINED`/`BUSY`/`FAILED`). Legacy `gui-experimental.cjs` and export
  `./gui-experimental` were removed from source/package/files/docs/tests.
  GUI validates required host services, surfaces errors, rolls back optimistic
  toggles on RPC failure, and uses explicit reset outcomes with safe fallback.
- `package.json` exports only `.`/`./rpc`/`./tui`; files include runtime
  modules/scripts/`gui/plugin.toml`/`gui/init.js`/locales/icons/`CHANGELOG.md`/
  docs and exclude tests/CI/removed files. Package and `gui/plugin.toml`
  versions match (`1.3.2`), and `CHANGELOG.md` claims no automatic tag/release.
- CI (`.github/workflows/test.yml`): tests Node 18/20/22; static/package job
  installs ShellCheck, runs `WARPKIT_REQUIRE_SHELLCHECK=1 npm run check`,
  enforces coverage thresholds, packs/extracts/tests the tarball, and uploads
  coverage; contract job installs pinned `@opencode/plugin` and runs
  `npm run contract`.
- Release workflow (`.github/workflows/release.yml`) is manual dispatch only,
  requires an existing annotated immutable `vMAJOR.MINOR.PATCH` tag and explicit
  `confirm: publish`, uses protected `release` environment approval, verifies
  tag/version/GUI/CHANGELOG consistency, reruns checks/tests, builds/checks the
  tarball, attests build provenance, and publishes that existing tag. It never
  creates tags or runs on push.
- README/TESTING/OPERATIONS were corrected for pinned install/helper/backup/
  marker behavior, private log paths, scoped restart semantics, route-
  maintenance/cooldown labels, current CI/release workflow, documented residual
  limitations, and the release evidence/sign-off gate.

### 12.4 Verification and remaining limitations (current)

- Latest local mocked suite: 11 test files, all tests passing (see the run log
  attached to the remediation commit/PR for the exact count). New regression
  coverage includes private-log symlink/mode enforcement, corrupt clear-all
  backup, lock cleanup/fsync, stale-lock race preservation, privileged helper
  rejection, transactional restore rollback and `last` selection, uninstaller
  override/sandbox/profile/manifest/scoping, installer pin/dirty/remote/helper/
  symlink/atomic-rc failures, scoped PID restart safety, GUI error/rollback/
  outcome behavior, and package/export/tarball/docs/workflow consistency.
- Static validation: `npm run check` (with ShellCheck explicitly required in CI;
  locally skipped only when unavailable unless `WARPKIT_REQUIRE_SHELLCHECK=1`),
  `node --check`, `bash -n`, `npm pack --dry-run`/extracted tarball CLI smoke.
- **Not verified locally / residual limitations:**
  - Real `@opencode/plugin@2.6.7`, `@opentui/core`, `@opentui/solid`, and
    `solid-js` are absent locally; `npm run contract`, TSX compile/render, and
    real OpenCode GUI/TUI host verification require CI/real-host runs.
  - ShellCheck was unavailable locally; CI installs and requires it.
  - Local tests run as non-root uid 1000 and cannot create real root-owned
    helper success fixtures; root behavior is covered by negative/rejection
    tests and must be validated on a disposable VM.
  - No live WARP install/reconnect/rotation, interactive sudo/pkexec, or
    provider post-cooldown resume was executed during remediation; prior live
    read-only VPS observations in §10 remain historical evidence only.
  - No real desktop/OpenCode restart test, root-owned helper execution test, or
    real network egress/subscription behavior was performed; use the manual
    checklist and release sign-off record in `docs/OPERATIONS.md`.
- **Release assessment (current):** audit remediation is code/test complete
  for the tracked issues, but public/broad production release is **not
  approved** until the real-host checklist in `docs/OPERATIONS.md` is executed
  and signed off, the pinned dependency contract/CI job passes, and a
  maintainer explicitly creates an annotated immutable tag and dispatches the
  manual release workflow. No tag or release was created automatically.
