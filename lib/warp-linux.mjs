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
} from './warp-linux-common.mjs';
import { runApplySync, runDry, runRestoreSync, runStatus } from './warp-linux-reset.mjs';
import { runRestartCommand, runRotateCommand } from './warp-linux-usage.mjs';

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

function elevatedFailure(manualArgs, lastErrors) {
  const node = findNode(process.env) || 'node';
  const cmd = ['sudo', node, CLI_SCRIPT, ...manualArgs].map((a) => {
    const s = String(a);
    return /^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : shellQuote(s);
  }).join(' ');
  const lines = [];
  lines.push('warpkit: this WARP action needs root privileges.');
  if (lastErrors.length) lines.push(...lastErrors.map((l) => `  ${l}`));
  lines.push('Run this in a terminal and authenticate when prompted:');
  lines.push(`  ${cmd}`);
  lines.push('(status and dry-run do not need root)');
  return { ok: false, text: clipText(lines.join('\n')) };
}

// Re-run the same helper under root: sudo -n first (works with NOPASSWD),
// then pkexec (shows the desktop polkit prompt) when a display is available.
function runElevated(args, manualArgs) {
  const env = process.env;
  const node = findNode(env);
  if (!node) return { ok: false, text: 'warpkit: node executable not found for the WARP helper.' };
  const errors = [];
  const run = (file, argv) => {
    try {
      return execCmd(file, argv, { env, timeout: SYNC_TIMEOUT, maxBuffer: MAX_OUTPUT * 8 });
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
    const res = run(sudo, ['-n', '--', node, CLI_SCRIPT, ...args]);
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
    const res = run(pkexec, [node, CLI_SCRIPT, ...args]);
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
  return elevatedFailure(manualArgs, errors);
}

export const warpApply = guarded((opts = {}) => {
  const mode = modeArg(opts.mode);
  const proxy = resolveProxy(opts.proxy, process.env);
  const isRoot = typeof process.getuid !== 'function' || process.getuid() === 0;
  if (isRoot) {
    const r = runApplySync({ mode, proxy: proxy.raw, env: process.env, requireRoot: true });
    return { ok: r.ok, text: clipText(r.text) };
  }
  // Only host/port are needed by warp-cli; never pass proxy credentials to
  // the elevated child's argv.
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
      env: process.env,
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

// In-place rotation: rotate WARP keys/route WITHOUT closing OpenCode so
// running child sessions survive. Runs in a child process so the plugin
// server event loop is never blocked. Resolves { ok, busy, text }; ok only
// when free usage was verified again (or the bounded unknown fallback fired).
// busy is true when another reset already holds the lock (exit code 3), so
// callers can skip cleanly instead of treating it as a rotation failure.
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
      const limited = /the limit was still counted after this route\.|this exit range was limited recently/.test(out);
      resolve({ ok, busy: code === 3, code, limited, text: clipText(text) });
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
