// Public Linux implementation of the WARP helpers expected by index.mjs.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  MAX_OUTPUT,
  clip,
  commandPath,
  errMsg,
  execCmd,
  findNode,
  getPaths,
  modeArg,
  redact,
  resolveProxy,
  restoreIdArg,
  resultText,
  sleepSync,
  validateInstalledHelper,
} from './warp-linux-common.mjs';
import { runApplySync, runDry, runRestoreSync, runStatus } from './warp-linux-reset.mjs';
import { runRestartCommand, runRotateCommand } from './warp-linux-usage.mjs';

// Package-local helper is used only for unprivileged child work (status/dry,
// detached restart, in-place route maintenance). Root elevation executes only
// the validated root-owned installed helper copy.
const CLI_SCRIPT = fileURLToPath(new URL('./warp-linux-cli.mjs', import.meta.url));
const SYNC_TIMEOUT = 960000;

const clipText = (text) => clip(redact(text == null ? '' : text));
const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const firstLine = (s) => String(s || '').split(/\r?\n/).find((l) => l.trim()) || '';

export function warpStatus() {
  try {
    return runStatus();
  } catch (e) {
    return { ok: false, text: `warpkit: ${errMsg(e)}` };
  }
}

function guarded(fn) {
  return (...args) => {
    try {
      return fn(...args);
    } catch (e) {
      return { ok: false, text: `warpkit: ${errMsg(e)}` };
    }
  };
}

export const warpDry = guarded((opts = {}) => {
  const r = runDry({ mode: opts.mode, proxy: opts.proxy });
  return { ok: r.ok, text: r.text };
});

function elevatedFailure(manualArgs, lastErrors, opts = {}) {
  const lines = [];
  lines.push('warpkit: this WARP action needs root privileges.');
  if (lastErrors.length) lines.push(...lastErrors.map((l) => `  ${l}`));
  if (opts.untrustedHelper) {
    lines.push(`  ${opts.untrustedHelper}`);
    lines.push('Root elevation only runs the root-owned helper installed by the WARP Kit installer');
    lines.push('(under /usr/local/lib/warp-kit-linux/lib, mode 0755/0644, owned by root), never a user checkout.');
    lines.push('Re-run the quick installer (or install the root-owned helper) before using elevated actions.');
    return { ok: false, text: clipText(lines.join('\n')) };
  }
  const node = opts.node || findNode(process.env) || 'node';
  const helper = opts.helper || '<installed-helper>';
  const cmd = ['sudo', node, helper, ...manualArgs].map((a) => {
    const s = String(a);
    return /^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : shellQuote(s);
  }).join(' ');
  lines.push('Run this in a terminal and authenticate when prompted:');
  lines.push(`  ${cmd}`);
  if (opts.secretStdin) {
    lines.push('  (the proxy credential is read from stdin; pipe it without putting it on the command line)');
  }
  lines.push('(status and dry-run do not need root)');
  return { ok: false, text: clipText(lines.join('\n')) };
}

// Re-run the same helper under root: sudo -n first (works with NOPASSWD),
// then pkexec (shows the desktop polkit prompt) when a display is available.
// The helper must be root-owned and non-writable by group/others; never
// execute user-owned checkout code as root.
function runElevated(args, manualArgs, opts = {}) {
  const env = process.env;
  const trust = validateInstalledHelper(env);
  if (!trust.ok) {
    return elevatedFailure(manualArgs, [], { untrustedHelper: trust.reason });
  }
  const node = trust.node;
  if (!node) return { ok: false, text: 'warpkit: node executable not found for the WARP helper.' };
  const helper = trust.script;
  const errors = [];
  const run = (file, argv) => {
    try {
      return execCmd(file, argv, {
        env,
        timeout: SYNC_TIMEOUT,
        maxBuffer: MAX_OUTPUT * 8,
        input: opts.input,
      });
    } catch (e) {
      return { ok: false, missing: false, stdout: '', stderr: errMsg(e), error: e };
    }
  };
  const failureText = (res, stdout, stderr, fallback) =>
    clipText(
      [stdout, stderr].filter(Boolean).join('\n') ||
        (res.timedOut ? `${fallback}: timed out` : res.missing ? `${fallback}: command not found` : res.error ? `${fallback}: ${errMsg(res.error)}` : 'warpkit: action failed'),
    );

  const sudo = commandPath('sudo', env);
  if (sudo) {
    const res = run(sudo, ['-n', '--', node, helper, ...args]);
    if (!res.missing) {
      const stdout = String(res.stdout || '').trim();
      const stderr = String(res.stderr || '').trim();
      if (res.ok) return { ok: true, text: clipText(stdout || 'warpkit: done') };
      const authFailure =
        !stdout &&
        /password is required|a terminal is required|no tty present|not allowed to execute|askpass/i.test(stderr);
      if (!authFailure) {
        return { ok: false, text: failureText(res, stdout, stderr, 'sudo helper') };
      }
      if (stderr) errors.push(`sudo -n: ${firstLine(stderr)}`);
    }
  }

  const pkexec = commandPath('pkexec', env);
  if (pkexec && (env.DISPLAY || env.WAYLAND_DISPLAY)) {
    const res = run(pkexec, [node, helper, ...args]);
    const stdout = String(res.stdout || '').trim();
    const stderr = String(res.stderr || '').trim();
    if (!res.missing && res.ok) return { ok: true, text: clipText(stdout || 'warpkit: done') };
    if (res.missing) {
      errors.push('pkexec: command not found');
    } else if (stderr || stdout) {
      errors.push(`pkexec: ${firstLine(stderr || stdout)}`);
    } else if (res.timedOut) {
      errors.push('pkexec: timed out');
    }
  }
  return elevatedFailure(manualArgs, errors, { secretStdin: Boolean(opts.input), node, helper });
}

export const warpApply = guarded((opts = {}) => {
  const mode = modeArg(opts.mode);
  const proxy = resolveProxy(opts.proxy, process.env);
  const isRoot = typeof process.getuid !== 'function' || process.getuid() === 0;
  if (isRoot) {
    const r = runApplySync({ mode, proxy: proxy.raw, env: process.env, requireRoot: true });
    return { ok: r.ok, text: clipText(r.text) };
  }
  // Never place proxy credentials in argv or the environment. Authenticated
  // proxies are handed to the root helper through stdin (--proxy-stdin).
  const hasCredentials = Boolean(proxy.url.username || proxy.url.password);
  if (hasCredentials) {
    const args = ['apply', '--mode', mode, '--proxy-stdin'];
    return runElevated(args, args, { input: `${proxy.raw}\n` });
  }
  const args = ['apply', '--mode', mode, '--proxy', proxy.display];
  return runElevated(args, args);
});

export const warpRestore = guarded((opts = {}) => {
  const id = restoreIdArg(opts.restoreId);
  const isRoot = typeof process.getuid !== 'function' || process.getuid() === 0;
  if (isRoot) {
    const r = runRestoreSync({ restoreId: id, env: process.env, requireRoot: true });
    return { ok: r.ok, text: clipText(r.text) };
  }
  return runElevated(['restore', '--id', id], ['restore', '--id', id]);
});

// Fire-and-forget reset launcher. Detached + own session + ignored stdio so
// it survives the OpenCode process it is about to close.
export function spawnAutoReset(mode = 'Full') {
  const modeValue = modeArg(mode);
  const node = findNode(process.env);
  if (!node) return { ok: false, text: 'warpkit: node executable not found for the reset launcher.' };
  try {
    const child = spawn(node, [CLI_SCRIPT, 'restart', '--mode', modeValue], {
      detached: true,
      stdio: 'ignore',
      cwd: process.cwd(),
      // Scope the optional app restart to the calling OpenCode instance.
      env: {
        ...process.env,
        WARPKIT_RESTART_PID: process.env.WARPKIT_RESTART_PID || String(process.pid),
      },
    });
    child.unref();
    return { ok: true, text: 'auto-reset triggered' };
  } catch (e) {
    return { ok: false, text: `warpkit: ${errMsg(e)}` };
  }
}

export const warpRestart = guarded((opts = {}) => {
  const mode = modeArg(opts && typeof opts === 'object' ? opts.mode : opts);
  return spawnAutoReset(mode);
});

export const warpCloseResetReopen = warpRestart;

// Explicit in-place route maintenance: refresh WARP keys/route WITHOUT
// closing OpenCode so running sessions survive. Runs in a child process so
// the plugin event loop is never blocked. Never probes provider quotas and
// never searches for a "free" exit route. Resolves { ok, busy, maintained,
// routeChanged, unknown, text }; ok is true only when the refreshed route was
// verified. busy is true when another maintenance operation holds the lock
// (exit code 3).
export function rotateInPlace(mode = 'KeysOnly', { timeoutMs = 420000 } = {}) {
  return new Promise((resolve) => {
    let modeValue;
    try {
      modeValue = modeArg(mode);
    } catch (e) {
      resolve({ ok: false, busy: false, text: `warpkit: ${errMsg(e)}` });
      return;
    }
    const node = findNode(process.env);
    if (!node) {
      resolve({ ok: false, busy: false, text: 'warpkit: node executable not found for in-place rotation.' });
      return;
    }
    let child;
    try {
      child = spawn(node, [CLI_SCRIPT, 'rotate', '--mode', modeValue], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      });
    } catch (e) {
      resolve({ ok: false, busy: false, text: `warpkit: ${errMsg(e)}` });
      return;
    }
    let out = '';
    let settled = false;
    const finish = (ok, text, code = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const routeChanged = /route refreshed: exit changed/.test(out);
      const busy = code === 3;
      resolve({
        ok,
        busy,
        code,
        outcome: ok ? 'MAINTAINED' : busy ? 'BUSY' : 'FAILED',
        maintained: ok,
        routeChanged,
        limited: false,
        unknown: !ok,
        text: clipText(text),
      });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      finish(false, out + '\nwarpkit: in-place rotation timed out');
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    const collect = (chunk) => {
      out += String(chunk);
      if (out.length > MAX_OUTPUT * 4) out = out.slice(-MAX_OUTPUT * 4);
    };
    if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', collect);
    if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', collect);
    child.on('error', (e) => finish(false, out + '\n' + errMsg(e)));
    child.on('close', (code) => finish(code === 0, out, code));
  });
}
