# ⚡ WARP Kit for OpenCode (Linux)

[![Release](https://img.shields.io/github/v/release/redoykumardas/warp-kit-linux?label=release&color=blueviolet)](https://github.com/redoykumardas/warp-kit-linux/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/redoykumardas/warp-kit-linux/test.yml?branch=main&label=CI)](https://github.com/redoykumardas/warp-kit-linux/actions/workflows/test.yml)
[![License](https://img.shields.io/github/license/redoykumardas/warp-kit-linux?color=green)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Linux%20(Kali%20%7C%20Debian%20%7C%20Ubuntu)-blue)

**Respect provider quotas. Recover broken WARP routes safely.**

WARP Kit is a local health, provider-cooldown and recovery companion for
OpenCode on Linux. It watches Cloudflare WARP / proxy health, performs bounded
in-place WARP route recovery when the route itself is broken, and treats
provider quota errors (`Free usage limit reached` / `FreeUsageLimitError` /
HTTP 429) as **provider cooldowns**: it records per provider/model health,
honors `Retry-After`, waits for the documented reset window, and resumes the
session without rotating WARP to evade quota. It also provides a read-only
network/egress audit and validated expectations for a user-supplied dedicated
proxy, gateway, or exit IP.

It is bounded and reversible and does **not** bypass provider quotas, promise
unlimited free usage, create identities, or guarantee that a network change
resets an upstream quota.

Control it from inside OpenCode or from any terminal with the `warpkit`
command (`warpkit status`, `warpkit reset`, `warpkit on|off`).

| Before | After |
| --- | --- |
| Limited or broken WARP/proxy state | Bounded recovery, explicit outcomes, verified status |

No API keys. No accounts. Linux (Kali, Debian, Ubuntu).

---

## 🧠 How it works (10-second version)

```
You → OpenCode → authorized provider path → AI provider
                 ↑
         WARP Kit checks/repairs the WARP route,
         records provider cooldown/Retry-After, audits
         egress read-only, and resumes after reset
```

Health checks, bounded retry, verified outcomes. Provider quota handling never
rotates the network route. `UNKNOWN` / unverified results are never reported as
success.

### Important limitations & provider quotas

- WARP Kit cannot remove or bypass provider quotas or upstream policy
  enforcement. `FreeUsageLimitError` / HTTP 429 is recorded as a provider/model
  cooldown with `Retry-After` when provided; WARP is **not** rotated in response
  to quota errors because a different exit IP is not a quota reset.
- Manual `warpkit reset` remains for actual WARP route maintenance. It is
  bounded, verifies each route, and does not reset or evade upstream quota.
- Provider/model fallback is **off by default** and requires an explicit
  allowlist (`warpkit fallback on <exact-model-id>`). The plugin integration
  currently logs an advisory suggestion for allowlisted models; it does not
  silently switch OpenCode models or invent credentials.
- Dedicated egress support is configuration + read-only verification only:
  `warpkit egress` validates expected proxy/gateway/exit-IP settings and
  `warpkit network [--probe]` audits local state and optionally verifies the
  exit; neither command rewrites host routes or NetworkManager profiles.
  InstaBox.sh's public docs do not document a dedicated/static public IPv4
  feature for standard plans (they say residential IPs are not sold/included
  and Enterprise offers a dedicated pool or BYOC); do not assume one exists
  without checking current provider documentation.
- WARP Kit does not ship a separate systemd daemon. The installer enables only
  the upstream `warp-svc` for boot; the guardian/orchestrator runs inside the
  OpenCode plugin process while OpenCode is open, and auto-reset stays bounded.

---

## ✅ Before you start

- [ ] Linux — **Kali, Debian, or Ubuntu** (the auto-installer uses `apt`)
- [ ] OpenCode installed and signed in
- [ ] Node.js 18+ available as `node` (the installer checks this first)
- [ ] An internet connection
- [ ] Your sudo password, once (for installing Cloudflare WARP)

That's it. No technical skills needed.

---

## 🚀 Quick install — one command

```bash
curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/quick-install-linux.sh | bash
```

Run the installer as your regular user (not with `sudo`/root); it asks for
sudo only for fixed system commands, so you may be prompted for your password.

### What the installer does

1. Installs Cloudflare WARP (if it wasn't already there), verifying the pinned
   Cloudflare apt key fingerprint
2. Connects WARP in local proxy mode on `127.0.0.1:40000`
3. Checks out the **pinned immutable plugin commit** into
   `~/.local/share/warp-kit-linux` (an existing checkout with a different
   remote or local changes is refused, never overwritten)
4. Installs the root-owned privileged helper under
   `/usr/local/lib/warp-kit-linux/lib` as data files
5. Adds the plugin to `~/.config/opencode/opencode.json` after saving a
   timestamped `opencode.json.warpkit-bak.<timestamp>` backup; the backup is
   recorded so uninstall removes only installer-created backups
6. Adds WARP proxy settings and the `warpkit` PATH block to shell startup files
   atomically (merging existing `NO_PROXY`/`no_proxy` entries; creates
   `~/.profile` when no shell rc file exists; symlinked rc files are left
   unchanged)
7. Installs the `warpkit` command in `~/.local/bin` (refusing to overwrite a
   foreign symlink or non-symlink)
8. Verifies WARP is **Connected** ✅, and only then turns **cooldown-aware
   auto-reset ON** (provider quota waits for reset; no quota evasion)

Then **restart OpenCode completely** and open a **new terminal**.

### Upgrading

Rerun the same quick-install command. The installer fetches and checks out the
pinned immutable commit (detached HEAD); it refuses to update a checkout with a
different git remote or local changes instead of overwriting them. Config is
backed up before edits and state is preserved. See
[docs/OPERATIONS.md](docs/OPERATIONS.md) for manual upgrade steps and the full
install/upgrade/uninstall/troubleshooting guide.

---

## 🎉 Did it work?

At the end of install you should see:

```text
--- warp-cli status ---
Status update: Connected
Network: healthy
...
Auto-reset: ON
```

You can also check from a **new terminal**:

```bash
warpkit status
```

Or ask OpenCode anytime:

```text
Use warpkit_reset action=status
```

If it says `Status update: Connected` and `Auto-reset: ON`, you're good to go.

---

## 🕹️ How to use it (the everyday part)

### 💻 From any terminal — `warpkit`

Open a new terminal after installing and run `warpkit`:

| Command | What it does |
| --- | --- |
| `warpkit status` | Show WARP connection, service, auto-reset, provider cooldowns, and egress mode |
| `warpkit reset` | **Quick reset** — manual single bounded WARP key/route maintenance in place; OpenCode stays open; never probes provider quotas or chases limited routes |
| `warpkit off` / `warpkit on` | Turn automatic cooldown/recovery handling off / on (takes effect immediately) |
| `warpkit toggle` | Flip automatic recovery; `warpkit auto` shows the current value |
| `warpkit reset --full` | **Full reset** — explicit WARP registration refresh for route maintenance (asks for sudo) |
| `warpkit dry-run` | Preview what a full reset would do; changes nothing |
| `warpkit apply --mode KeysOnly` | Apply a reset manually (`Full`, `KeysOnly`, `IdentityOnly`; needs sudo; proxy credentials are passed on stdin, never argv) |
| `warpkit restore last` | Restore the latest completed, hash-valid WARP backup (or a backup id; transactional with rollback; needs sudo) |
| `warpkit restart` | Refresh the WARP route, close only the OpenCode process that launched it (verified target PID; no PID supplied leaves other instances running), then reopen it (asks for confirmation; `--yes` skips) |
| `warpkit fallback [on <model...>\|off]` | Show/configure the explicit provider fallback allowlist (advisory only) |
| `warpkit provider [clear <key\|all>]` | Show active provider/model cooldowns or clear recorded cooldown entries |
| `warpkit network [--probe] [--json]` | Read-only interfaces/routes/DNS/proxy/egress audit; `--probe` verifies routes/exit IPs with bounded traces |
| `warpkit egress [set ...]` | Show or configure validated dedicated-egress expectations (`direct`, `gateway`, or `proxy`) |
| `warpkit doctor` | Check Node, WARP, OpenCode config, provider cooldown, egress config, and plugin setup |
| `warpkit logs` | Show recent private reset and auto-reset log lines (`--lines N`) |
| `warpkit help` | Show all commands and options |

```bash
warpkit status                              # connected? auto-reset on? any provider cooldown?
warpkit reset                               # manual in-place WARP route maintenance
warpkit off                                 # stop automatic cooldown/recovery handling
warpkit on                                  # enable automatic handling again
warpkit provider                            # show active provider/model cooldowns
warpkit network --probe                     # read-only route/DNS/proxy/egress audit
warpkit egress set --mode proxy --proxy http://proxy.example:8080 --expect-ip 203.0.113.10
```

> `warpkit on|off` only controls **automatic cooldown/recovery handling**. Prompt-pack injection has its own `/warpkit-auto` toggle inside OpenCode. `warpkit egress` stores expectations in `state.json`; `warpkit network` never edits host networking.

### 😴 The lazy way — recommended

**You don't have to do anything.** Auto-reset is already ON. When the provider
reports a free-usage quota error, WARP Kit records a provider/model cooldown,
honors `Retry-After` when supplied, keeps hidden retries bounded, and resumes
your session once the cooldown passes — without rotating WARP.

While auto-reset is on, a **background guardian** runs inside OpenCode:

- Every 30 seconds it checks `warp-svc`, `warp-cli status`, and the local WARP
  proxy. If WARP dropped or the proxy stopped answering, it reconnects and
  verifies the route automatically.
- If OpenCode was started from an old terminal without the WARP proxy
  environment, it repairs the process proxy settings in place.
- On a provider quota error it persists provider health in
  `provider-health.json`, delays hidden retries until the cooldown (bounded),
  and at the retry cap or on `session.step.failed` queues a resume for the
  documented reset time. The cooldown timer never rotates WARP.
- A quota error is never treated as a WARP failure. Manual `warpkit reset` and
  WARP health recovery remain separate, bounded actions for broken routes and
  use `UNKNOWN`-as-failure verification.
- It never closes OpenCode or your terminal. Only `/warpkit-warp-restart` /
  `warpkit restart` refreshes the route and closes/reopens the explicitly
  targeted OpenCode process; unrelated OpenCode instances are left running.
- The guardian runs inside OpenCode; there is no separate WARP Kit systemd
  daemon. `systemctl enable --now warp-svc` only ensures Cloudflare WARP starts
  at boot.

Want to switch it off or on? From a terminal:

```bash
warpkit off
warpkit on
```

Or type inside OpenCode:

```text
/warpkit-autoreset off
/warpkit-autoreset on
```

### 🎮 The manual way — when you want control

Just ask OpenCode in plain language — or run the equivalent `warpkit` command
from a terminal:

| Say this to OpenCode | Terminal equivalent | What it does | When to use it |
| --- | --- | --- | --- |
| `Use warpkit_reset action=status` | `warpkit status` | Shows WARP status and registration | "Am I connected?" |
| `Use warpkit_reset action=keys` | `warpkit reset` | Manual quick WARP route maintenance (OpenCode stays open) | When the WARP route itself is broken |
| `Use warpkit_reset action=apply mode=Full` | `warpkit reset --full` | Full WARP registration reset for route maintenance | Only if you need a fresh WARP registration |
| `Use warpkit_reset action=dry-run` | `warpkit dry-run` | Shows what a reset would do, changes nothing | "Let me peek first" |
| `Use warpkit_reset action=restore restoreId=last` | `warpkit restore last` | Restores files from the last backup | "Undo that" |

Diagnostics live in the terminal: `warpkit provider` shows active provider
cooldowns, `warpkit network --probe` checks the route/exit IP read-only, and
`warpkit egress` stores validated dedicated-egress expectations.

### 🎬 3 everyday situations

1. **"Free usage limit reached" just appeared**
   → Do nothing (auto-reset waits for the provider cooldown and resumes), or
   run `warpkit provider` to see the reset time. Do not rotate WARP to chase a
   fresh quota; wait, or use an authorized provider/API key or allowlisted
   fallback model.

2. **"Did WARP actually connect?"**
   → Say `Use warpkit_reset action=status` or run `warpkit network --probe`.

3. **"I want to undo the last reset"**
   → Say `Use warpkit_reset action=restore restoreId=last`.

---

## 🛠️ Troubleshooting — when things go sideways

| Problem | Friendly fix |
| --- | --- |
| `warpkit: command not found` | Open a new terminal so PATH reloads, or run `export PATH="$HOME/.local/bin:$PATH"` (rerun the installer if `~/.local/bin/warpkit` is missing). |
| `warp-cli: command not found` | Run the installer again — WARP didn't finish installing. |
| OpenCode doesn't show the `warpkit_reset` tool | Restart OpenCode. Check that `~/.config/opencode/opencode.json` lists `~/.local/share/warp-kit-linux` in `plugin` (or `plugins` on newer OpenCode builds). |
| Still limited after `keys` | Quota refusal is upstream/provider policy, not a WARP fault. `warpkit provider` shows `LIMITED until ...`; wait for that reset window, configure an authorized API key/provider, or enable an explicit fallback model. Use a full reset only for genuine WARP route/registration problems. |
| Need to check network/egress | Run `warpkit network --probe` (read-only). For a user-supplied dedicated proxy/gateway or expected exit IP, configure `warpkit egress set ...` and verify with `warpkit network --probe --json`. |
| A reset asks for a password | Run the exact command the tool prints, or approve the desktop password prompt. |
| Automatic reset feels risky | Turn it off with `/warpkit-autoreset off`. |

---

## 🧹 Quick uninstall — one command

Close OpenCode and any running `warpkit` command first, then run:

```bash
curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/uninstall-linux.sh | bash
```

This removes only WARP Kit-owned artifacts: the marked plugin folder, the
root-owned helper, the `warpkit` command symlink, OpenCode config entries and
only installer-recorded config backups, state/snapshots, runtime and private
logs (plus legacy `/tmp/warpkit-*` files owned by you), WARP Kit shell blocks,
the marked `.profile` created by the installer, and `/var/lib/warpkit`. It also
removes Cloudflare WARP if WARP Kit installed it. Unrelated files and unmarked
empty profiles are preserved; public destructive environment overrides are
rejected. If `opencode.json` cannot be parsed, the uninstaller reports the
failure, continues safe non-config cleanup, and exits non-zero.

If Cloudflare WARP was already installed before WARP Kit, it is kept by default. To remove pre-existing Cloudflare WARP too (purges `cloudflare-mesh` and removes its apt repo, keyring, state, and logs):

```bash
curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/uninstall-linux.sh | bash -s -- --remove-warp
```

To keep Cloudflare WARP even if WARP Kit installed it:

```bash
curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/uninstall-linux.sh | bash -s -- --keep-warp
```

---

## 📂 Where everything lives

| What | Path |
| --- | --- |
| Plugin files | `~/.local/share/warp-kit-linux` |
| Terminal command | `~/.local/bin/warpkit` → `~/.local/share/warp-kit-linux/bin/warpkit.mjs` |
| OpenCode config | `~/.config/opencode/opencode.json` |
| Config backups | `~/.config/opencode/opencode.json.warpkit-bak.<timestamp>`; recorded in `<install>/.warpkit-config-backups` and removed on uninstall only when recorded |
| Tool state and snapshots | `~/.config/opencode/warp-kit/` |
| Runtime state | `~/.local/state/opencode/warpkit-*` (locks, snapshots, markers) |
| Private logs | `${XDG_STATE_HOME:-$HOME/.local/state}/opencode/warpkit-logs/` (`0700` directory, `0600` log files; no new `/tmp` logs) |
| Root-owned helper | `/usr/local/lib/warp-kit-linux/lib/` (root-owned modules; elevated actions validate and run only this helper) |
| WARP backups and logs | `/var/lib/warpkit/` |
| Install markers | `~/.local/share/warp-kit-linux/.warpkit-*` (removed with folder) |

---

## ❓ Quick FAQ

**What is WARP Kit for OpenCode?**
An open-source Linux plugin that monitors WARP health, performs bounded,
reversible local WARP route recovery, and handles provider quota/rate-limit
errors as cooldowns that wait for `Retry-After`/reset and resume sessions. It
cannot bypass provider quotas and treats upstream `FreeUsageLimitError` as
policy, not as a bug to evade.

**Does WARP Kit work on Windows or macOS?**
This project is built and tested for **Linux** — Kali, Debian, and Ubuntu. It
uses `warp-cli`, `systemctl`, and `apt` directly (no PowerShell).

**Do I need an API key or a paid account?**
No. WARP Kit uses the free Cloudflare WARP client and your existing OpenCode
install. No API keys, no sign-ups, no accounts.

**Is WARP Kit free?**
Yes — MIT licensed. It helps recover local WARP/proxy state and verify routes,
but it does not grant unlimited or additional provider quota.

**Can I use WARP Kit from the terminal?**
Yes. After install, run `warpkit status`, `warpkit reset`, `warpkit on` or
`warpkit off`; run `warpkit help` to see all commands.

**How do I handle OpenCode's "Free usage limit reached" error?**
Install WARP Kit and let cooldown-aware auto-reset record the provider/model
limit and resume when the documented reset passes — no WARP rotation is used
to evade quota. Check `warpkit provider` for `LIMITED until ...`; if you have an
authorized API key/paid provider configure it in OpenCode, or enable the
explicit fallback allowlist (`warpkit fallback on <exact-model-id>`). WARP
routes only need `warpkit reset` if `warpkit status`/`warpkit network` shows a
real route failure.

---

## 🧪 Testing & CI/CD

The automated suite runs with Node's built-in test runner and fully mocks
WARP, systemd, OpenCode, sudo, apt, and the network in temporary directories.
Real-network validation is a separate manual checklist documented in
[docs/OPERATIONS.md](docs/OPERATIONS.md). See
[docs/TESTING.md](docs/TESTING.md) for the feature matrix and
[docs/AUDIT.md](docs/AUDIT.md) for the audit remediation report and limitations.

```bash
npm test              # complete mocked suite (no root or real network needed)
npm run check         # JS/CJS/Bash syntax, package/tarball/metadata/docs consistency, ShellCheck
npm run test:coverage # Node 22+ coverage with enforced thresholds
npm run contract      # after npm install: checks pinned @opencode/plugin contracts
```

CI in `.github/workflows/test.yml` runs three jobs:

| Job | What it does |
| --- | --- |
| **Tests (Node 18 / 20 / 22)** | Runs `npm test` on each supported Node version |
| **Static checks, coverage, package smoke** | Installs ShellCheck, runs `npm run check` with ShellCheck required, runs coverage with thresholds, builds/extracts the npm tarball and verifies the packed CLI |
| **Host dependency contract** | Installs the pinned `@opencode/plugin` dependency and verifies the loadable GUI/RPC contract surface (`npm run contract`) |

Release publishing is a **manual workflow only**
(`.github/workflows/release.yml`, `workflow_dispatch`). It never creates git
tags or publishes an untagged commit. A maintainer must first create and push
an annotated immutable `v<version>` tag, configure required reviewers on the
`release` GitHub environment, then dispatch the workflow with the existing tag
and explicit confirmation. The workflow verifies tag/version/CHANGELOG
consistency, reruns checks/tests, builds the tarball, attests build provenance,
and creates the GitHub release for that existing tag. No release/tag is
created automatically by CI; coverage reports and tarball smoke run in CI.

### Known limitations

See [docs/AUDIT.md](docs/AUDIT.md) for the complete limitations, security and
performance findings, and release assessment. Highlights: no quota bypass and
no WARP rotation on quota errors; `Retry-After`-aware provider cooldowns;
advisory-only fallback allowlist; read-only network/egress audit; no dedicated
InstaBox standard-plan egress IP assumption; no separate daemon; proxy
credentials/PAT secrets are kept out of argv and logs (redacted in output);
transactional restore still requires the service to stop cleanly; the root
helper must be root-owned; and real OpenCode GUI/TUI host rendering plus live
WARP/sudo/network behavior require the manual real-host checklist (mocked tests
and CI contract checks do not replace it).

---

**Install once. Verify with `warpkit doctor`. Use bounded recovery. ⚡**
