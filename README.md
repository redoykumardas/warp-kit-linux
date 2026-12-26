# WARP Kit for OpenCode (Linux) ⚡

## What is this?

WARP Kit is a **plug-and-play plugin for OpenCode on Linux**.

When OpenCode hits the free model usage limit, WARP Kit gives you a fresh start by
switching your Cloudflare WARP connection to a new route. You keep working without
waiting for the daily reset.

No PowerShell. No API keys. No accounts. Just one install.

---

## Why use it?

- **Keep going** after the "Free usage limit reached" message.
- **One-command reset** — rotate WARP keys and get a new exit route.
- **Automatic mode** — WARP Kit can reset by itself when the limit appears.
- **Backup included** — every reset saves a backup you can restore.
- **Private** — runs locally using Cloudflare WARP and your own OpenCode.
- **Keeps your sessions alive** — the quick reset does not close OpenCode.
- **Native Linux** — uses `warp-cli`, `systemctl`, and `curl` directly.

## When do I use it?

Use it when OpenCode says something like:

> Free usage limit reached
> `FreeUsageLimitError`

Most of the time you don't need to do anything: after install, automatic reset is
turned on and tries to fix it for you. If you prefer manual control, just ask
OpenCode to run a reset command (shown below).

---

## What you need

- Linux machine (**Kali, Debian, or Ubuntu** for the automatic WARP installer)
- OpenCode installed and signed in
- Internet connection
- Your sudo password once (to install Cloudflare WARP)

---

## Install — easiest way (with an AI agent)

Copy and paste this prompt into OpenCode (or any AI coding agent that can run
terminal commands):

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

## Install — one command

```bash
curl -fsSL https://raw.githubusercontent.com/redoykumardas/warp-kit-linux/main/scripts/quick-install-linux.sh | bash
```

The installer automatically:

1. Installs Cloudflare WARP if it is missing.
2. Starts `warp-svc` and connects WARP in local proxy mode (port `40000`).
3. Installs the plugin into `~/.local/share/warp-kit-linux`.
4. Adds the plugin to `~/.config/opencode/opencode.json` (backs up your config first).
5. Turns on automatic reset.
6. Adds WARP proxy settings to your shell startup files.
7. Verifies that WARP is connected.

**After install:** close and reopen OpenCode, and open a **new terminal** so the
proxy settings are loaded.

---

## How to use it

Inside OpenCode, just ask in normal language. For example:

| You say | What happens |
| --- | --- |
| `Use warpkit_reset action=status` | Shows whether WARP is connected |
| `Use warpkit_reset action=keys` | Quick reset — rotates tunnel keys (try this first) |
| `Use warpkit_reset action=apply mode=Full` | Full reset — creates a fresh WARP registration |
| `Use warpkit_reset action=dry-run` | Shows what a reset would do, without changing anything |
| `Use warpkit_reset action=restore restoreId=last` | Restores the files from the last backup |

### Automatic reset

Automatic reset is **ON** after the quick install. When a free-limit error appears,
WARP Kit tries to rotate WARP in the background and continue your session.

Turn it off/on inside OpenCode:

```text
/warpkit-autoreset off
/warpkit-autoreset on
```

---

## Simple troubleshooting

| Problem | Fix |
| --- | --- |
| Status says `warp-cli: command not found` | Run the installer again; WARP did not install. |
| OpenCode does not show the tool | Restart OpenCode. Make sure `~/.config/opencode/opencode.json` lists `~/.local/share/warp-kit-linux` in `plugins`. |
| Still limited after `keys` | Try `apply mode=Full`. If every WARP route is limited, wait for the daily reset (around 00:00 UTC). |
| A reset asks for a password | Run the exact command the tool prints, or use the desktop password prompt. |

---

## Where things are stored

- Plugin files: `~/.local/share/warp-kit-linux`
- OpenCode config: `~/.config/opencode/opencode.json` (backup is created next to it)
- WARP backups: `/var/lib/warpkit/backups`
- Tool state: `~/.config/opencode/warp-kit/state.json`

That's it — install once, restart OpenCode, and keep working.
