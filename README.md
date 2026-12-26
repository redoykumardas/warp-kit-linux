# ⚡ WARP Kit for OpenCode (Linux)

[![Release](https://img.shields.io/github/v/release/redoykumardas/warp-kit-linux?label=release&color=blueviolet)](https://github.com/redoykumardas/warp-kit-linux/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/redoykumardas/warp-kit-linux/test.yml?branch=main&label=CI)](https://github.com/redoykumardas/warp-kit-linux/actions/workflows/test.yml)
[![Release workflow](https://img.shields.io/github/actions/workflow/status/redoykumardas/warp-kit-linux/release.yml?label=release%20workflow)](https://github.com/redoykumardas/warp-kit-linux/actions/workflows/release.yml)
[![License](https://img.shields.io/github/license/redoykumardas/warp-kit-linux?color=green)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Linux%20(Kali%20%7C%20Debian%20%7C%20Ubuntu)-blue)

**Stop waiting for the free limit. Take a fresh route instead.**

WARP Kit is a plug-and-play OpenCode plugin for Linux that resets free AI model
usage limits. When OpenCode says `Free usage limit reached`
(`FreeUsageLimitError`), WARP Kit resets your Cloudflare WARP connection and
gets you a fresh route — without closing OpenCode and without waiting for the
daily reset. Works on Kali, Debian, and Ubuntu.

Control it from inside OpenCode or from any terminal with the `warpkit`
command (`warpkit status`, `warpkit reset`, `warpkit on|off`).

| 😩 Before | ⚡ After |
| --- | --- |
| `Free usage limit reached` → stop and wait | Fresh WARP route → keep working |

No PowerShell. No API keys. No accounts. One install.

---

## 🧠 How it works (10-second version)

```
You → OpenCode → Cloudflare WARP → AI provider
                         ↑
                WARP Kit rotates this
                route when the free
                limit shows up
```

New route. Fresh limit. Keep typing.

---

## ✅ Before you start

- [ ] Linux — **Kali, Debian, or Ubuntu** (the auto-installer uses `apt`)
- [ ] OpenCode installed and signed in
- [ ] An internet connection
- [ ] Your sudo password, once (for installing Cloudflare WARP)

That's it. No technical skills needed.

---

## 🚀 Install — 3 easy steps (~2 minutes)

### Step 1 — Copy this prompt into OpenCode 🤖

Paste it as a normal message. OpenCode (or any AI agent that can run terminal
commands) does the heavy lifting for you:

```text
Install WARP Kit for OpenCode on this Linux machine.

Project: https://github.com/redoykumardas/warp-kit-linux

Run this command in the terminal:
curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/quick-install-linux.sh | bash

If sudo asks for a password, tell me to enter it in the terminal.
When it finishes, verify the install with:
node --input-type=module -e "import { pathToFileURL } from 'node:url'; const m = await import(pathToFileURL(process.env.HOME + '/.local/share/warp-kit-linux/lib/warp.mjs').href); console.log(m.warpStatus().text)"

Then tell me to restart OpenCode. If anything fails, diagnose it and fix it.
```

> **Prefer doing it yourself?** Open a terminal and run the one-liner directly:
>
> ```bash
> curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/quick-install-linux.sh | bash
> ```
>
> **Safety first?** Read the script before running it:
>
> ```bash
> curl -fsSL -o /tmp/quick-install-linux.sh https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/quick-install-linux.sh
> less /tmp/quick-install-linux.sh   # read it, press q to quit
> bash /tmp/quick-install-linux.sh
> ```
>
> Run `bash /tmp/quick-install-linux.sh --help` to see all options.

### Step 2 — Type your sudo password if asked 🔑

The installer may ask for your password once to install Cloudflare WARP.
Type it in the terminal (characters stay hidden — that's normal) and press Enter.

### Step 3 — Restart OpenCode & open a new terminal ♻️

Close OpenCode completely and open it again. Open a **new terminal** too, so the
proxy settings load.

### What the installer did for you 👀

1. Installed Cloudflare WARP (if it wasn't already there)
2. Connected WARP in local proxy mode on `127.0.0.1:40000`
3. Installed the plugin into `~/.local/share/warp-kit-linux`
4. Added the plugin to `~/.config/opencode/opencode.json` — and backed up your config first
5. Turned **auto-reset ON**
6. Added WARP proxy settings to your shell startup files
7. Installed the `warpkit` command in `~/.local/bin` (and added it to your shell PATH)
8. Checked that WARP is **Connected** ✅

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
| `warpkit status` | Show WARP connection, service and auto-reset state |
| `warpkit reset` | **Quick reset** — rotates WARP keys/route in place; OpenCode stays open |
| `warpkit off` / `warpkit on` | Turn automatic reset off / on (takes effect immediately) |
| `warpkit toggle` | Flip automatic reset; `warpkit auto` shows the current value |
| `warpkit reset --full` | **Full reset** — fresh WARP registration (asks for sudo) |
| `warpkit dry-run` | Preview what a full reset would do; changes nothing |
| `warpkit apply --mode KeysOnly` | Apply a reset manually (`Full`, `KeysOnly`, `IdentityOnly`; needs sudo) |
| `warpkit restore last` | Restore the latest WARP backup (or a backup id; needs sudo) |
| `warpkit restart` | Close OpenCode, reset WARP, then reopen it (asks for confirmation; `--yes` skips) |
| `warpkit doctor` | Check Node, WARP, OpenCode config and plugin setup |
| `warpkit logs` | Show recent reset and auto-reset log lines (`--lines N`) |
| `warpkit help` | Show all commands and options |

```bash
warpkit status      # connected? auto-reset on?
warpkit reset       # quick in-place reset while OpenCode stays open
warpkit off         # stop automatic resets
warpkit on          # enable automatic resets again
```

> `warpkit on|off` only controls **auto-reset**. Prompt-pack injection has its own `/warpkit-auto` toggle inside OpenCode.

### 😴 The lazy way — recommended

**You don't have to do anything.** Auto-reset is already ON. When the free-limit
error appears, WARP Kit rotates WARP in the background and tries to keep your
session going.

While auto-reset is on, a **background guardian** runs inside OpenCode:

- Every 30 seconds it checks `warp-svc`, `warp-cli status`, and the local WARP
  proxy. If WARP dropped or the proxy stopped answering, it reconnects and
  verifies the route automatically.
- If OpenCode was started from an old terminal without the WARP proxy
  environment, it repairs the process proxy settings in place.
- When a hidden retry finds no free route yet, it keeps retrying in the
  background with bounded backoff (2, 5, 10, 15, then 20 minutes), then pauses
  until you retry or send a new message. When a route frees up, the waiting
  session is resumed automatically with its original task context.
- It never closes OpenCode or your terminal. Only `/warpkit-warp-restart` /
  `warpkit restart` does a full close-reset-reopen.
- It remembers recently limited exits for 6 hours and skips them on later
  rotations.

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
| `Use warpkit_reset action=keys` | `warpkit reset` | Quick reset — rotates tunnel keys (OpenCode stays open) | First thing to try when limited |
| `Use warpkit_reset action=apply mode=Full` | `warpkit reset --full` | Full reset — fresh WARP registration | If `keys` didn't help |
| `Use warpkit_reset action=dry-run` | `warpkit dry-run` | Shows what a reset would do, changes nothing | "Let me peek first" |
| `Use warpkit_reset action=restore restoreId=last` | `warpkit restore last` | Restores files from the last backup | "Undo that" |

### 🎬 3 everyday situations

1. **"Free usage limit reached" just appeared**
   → Do nothing (auto-reset handles it), or say `Use warpkit_reset action=keys`.

2. **"Did it actually switch?"**
   → Say `Use warpkit_reset action=status`.

3. **"I want to undo the last reset"**
   → Say `Use warpkit_reset action=restore restoreId=last`.

---

## 🛠️ Troubleshooting — when things go sideways

| Problem | Friendly fix |
| --- | --- |
| `warpkit: command not found` | Open a new terminal so PATH reloads, or run `export PATH="$HOME/.local/bin:$PATH"` (rerun the installer if `~/.local/bin/warpkit` is missing). |
| `warp-cli: command not found` | Run the installer again — WARP didn't finish installing. |
| OpenCode doesn't show the `warpkit_reset` tool | Restart OpenCode. Check that `~/.config/opencode/opencode.json` lists `~/.local/share/warp-kit-linux` in `plugin` (or `plugins` on newer OpenCode builds). |
| Still limited after `keys` | Try `Use warpkit_reset action=apply mode=Full`. If every route is limited, wait for the daily reset (around 00:00 UTC). |
| A reset asks for a password | Run the exact command the tool prints, or approve the desktop password prompt. |
| Automatic reset feels risky | Turn it off with `/warpkit-autoreset off`. |

---

## 🧹 Uninstall (if you ever want to)

**One command — removes the plugin, its OpenCode config entry (with a backup), and shell proxy settings:**

```bash
curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/uninstall-linux.sh | bash
```

Want to remove **Cloudflare WARP too**?

```bash
curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/uninstall-linux.sh | bash -s -- --remove-warp
```

<details>
<summary>Or do it manually</summary>

1. Remove `~/.local/share/warp-kit-linux` from the `plugin` (or `plugins`) list in `~/.config/opencode/opencode.json`.
2. Delete the plugin folder: `rm -rf ~/.local/share/warp-kit-linux`
3. Remove the terminal command symlink: `rm -f ~/.local/bin/warpkit`
4. Remove the `# >>> warp-kit proxy >>>` and `# >>> warp-kit path >>>` blocks from `~/.bashrc`, `~/.zshrc`, and `~/.profile`.
5. Optional — remove WARP too: `sudo apt-get remove cloudflare-mesh`
6. Restart OpenCode.

</details>

---

## 📂 Where everything lives

| What | Path |
| --- | --- |
| Plugin files | `~/.local/share/warp-kit-linux` |
| Terminal command | `~/.local/bin/warpkit` → `~/.local/share/warp-kit-linux/bin/warpkit.mjs` |
| OpenCode config | `~/.config/opencode/opencode.json` (a backup sits next to it) |
| WARP backups | `/var/lib/warpkit/backups` |
| Tool state | `~/.config/opencode/warp-kit/state.json` |

---

## ❓ Quick FAQ

**What is WARP Kit for OpenCode?**
A free, open-source OpenCode plugin for Linux that fixes the "Free usage limit
reached" error by rotating your Cloudflare WARP route.

**Does WARP Kit work on Windows or macOS?**
This project is built and tested for **Linux** — Kali, Debian, and Ubuntu. It
uses `warp-cli`, `systemctl`, and `apt` directly (no PowerShell).

**Do I need an API key or a paid account?**
No. WARP Kit uses the free Cloudflare WARP client and your existing OpenCode
install. No API keys, no sign-ups, no accounts.

**Is WARP Kit free?**
Yes — MIT licensed. Install it, use it, and keep working through the free limit.

**Can I use WARP Kit from the terminal?**
Yes. After install, run `warpkit status`, `warpkit reset`, `warpkit on` or
`warpkit off`; run `warpkit help` to see all commands.

**How do I fix OpenCode's "Free usage limit reached" error?**
Install WARP Kit with the one command above, restart OpenCode, and let
auto-reset handle it — or run `warpkit reset` in a terminal / ask OpenCode:
`Use warpkit_reset action=keys`.

---

## 🧪 Testing & CI/CD

Every feature is covered by automated tests, and every push / pull request runs
the same suite on **Node 18, 20, and 22**. See [docs/TESTING.md](docs/TESTING.md)
for the full feature-to-test matrix.

```bash
npm test              # complete feature suite (mocked WARP/OpenCode, no root needed)
npm run check         # syntax, package metadata, Bash syntax, ShellCheck (if installed)
npm run test:coverage # Node 22 built-in coverage report
```

CI runs these jobs in `.github/workflows/test.yml`:

| Job | What it proves |
| --- | --- |
| **Tests (Node 18 / 20 / 22)** | All plugin, guardian, rescue, CLI, installer, uninstaller, and packaging tests pass |
| **Static checks & package validation** | JS/CJS syntax, Bash syntax, ShellCheck, and package metadata are valid |
| **Coverage (Node 22)** | Full suite passes with a published coverage report artifact |
| **Package tarball** | `npm pack` contains runtime files only, the CLI is executable, and `warpkit version/help` work from the extracted tarball |
| **CI status** | Writes a pass/fail summary table and fails if any job did not succeed |

### Releasing

Releases use unprefixed semver tags such as `1.4.0` that match `package.json`:

```bash
# bump "version" in package.json, commit, then:
git tag -a 1.4.0 -m "v1.4.0"
git push origin main 1.4.0
```

Pushing the tag triggers `.github/workflows/release.yml`, which re-runs the full
test suite, verifies the tag matches `package.json`, builds the npm tarball plus
`SHA256SUMS.txt`, and creates (or updates) the GitHub Release with those assets.
npm registry publishing is not configured; the release tarball is the
downloadable package artifact.

---

**Install once. Restart OpenCode. Keep building. ⚡**
