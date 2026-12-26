// Shared helpers for the Linux WARP backend.
//
// Everything here is local: child_process calls to warp-cli / systemctl /
// curl / opencode, with output redaction and bounded sync timeouts.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MODES = new Set(['Full', 'KeysOnly', 'IdentityOnly']);
export const MAX_OUTPUT = 20000;
export const DEFAULT_PROXY = 'http://127.0.0.1:40000';
export const TRACE_URL = 'https://cloudflare.com/cdn-cgi/trace';
export const PROBE_MODEL = 'opencode/deepseek-v4.1-flash-free';
export const SYNC_TIMEOUT = 960000;

export const errMsg = (e) => (e && e.message ? e.message : String(e));
export const fastTiming = () => Boolean(process.env.WARPKIT_FAST_TIMING);
export const timeMs = (ms) => (fastTiming() ? Math.min(ms, 5) : ms);
export const deadlineMs = (ms) => (fastTiming() ? Math.min(ms, 300) : ms);

export function redact(text) {
  const cleaned = String(text == null ? '' : text)
    .split(/\r?\n/)
    .map((line) => {
      if (/\blicense["']?\s*[:=]/i.test(line)) return '[redacted: License]';
      return line.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1[redacted]@');
    })
    .join('\n');
  return cleaned.length > MAX_OUTPUT
    ? cleaned.slice(0, MAX_OUTPUT) + '\n[truncated]'
    : cleaned;
}

export function clip(text) {
  const s = String(text == null ? '' : text);
  return s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT) + '\n[truncated]' : s;
}

export function sleepSync(ms) {
  if (!ms || ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (_) {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

export function execCmd(file, args = [], opts = {}) {
  const timeout = opts.timeout == null ? 15000 : opts.timeout;
  const maxBuffer = opts.maxBuffer == null ? MAX_OUTPUT * 8 : opts.maxBuffer;
  let r;
  try {
    r = spawnSync(file, args, {
      encoding: 'utf8',
      timeout,
      maxBuffer,
      env: opts.env == null ? process.env : opts.env,
      cwd: opts.cwd,
      windowsHide: true,
    });
  } catch (e) {
    return {
      ok: false,
      code: null,
      signal: null,
      stdout: '',
      stderr: '',
      error: e,
      missing: false,
      timedOut: false,
    };
  }
  const stdout = r.stdout == null ? '' : String(r.stdout);
  const stderr = r.stderr == null ? '' : String(r.stderr);
  if (r.error) {
    return {
      ok: false,
      code: r.status == null ? null : r.status,
      signal: r.signal || null,
      stdout,
      stderr,
      error: r.error,
      missing: r.error.code === 'ENOENT',
      timedOut: r.error.code === 'ETIMEDOUT',
    };
  }
  return {
    ok: r.status === 0,
    code: r.status,
    signal: r.signal || null,
    stdout,
    stderr,
    error: null,
    missing: false,
    timedOut: false,
  };
}

export function resultText(res) {
  return [res.stdout, res.stderr]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join('\n');
}

export function errorSummary(res, label) {
  if (res.missing) return `${label}: command not found (is it installed and on PATH?)`;
  if (res.timedOut) return `${label}: timed out`;
  const text = resultText(res);
  if (text) return text;
  if (res.error) return `${label}: ${errMsg(res.error)}`;
  return `${label}: exited with code ${res.code == null ? '?' : res.code}`;
}

export function commandPath(name, env = process.env) {
  if (!name) return null;
  if (name.includes('/')) {
    try {
      fs.accessSync(name, fs.constants.X_OK);
      return name;
    } catch (_) {
      return null;
    }
  }
  const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const st = fs.statSync(candidate);
      if (st.isFile()) return candidate;
    } catch (_) {}
  }
  return null;
}

export function getPaths(env = process.env) {
  const home = env.HOME || os.homedir();
  const xdgState = env.XDG_STATE_HOME || path.join(home, '.local', 'state');
  const xdgData = env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  const warpStateDir = env.WARPKIT_WARP_STATE_DIR || '/var/lib/cloudflare-warp';
  const systemRoot = env.WARPKIT_SYSTEM_ROOT || '/var/lib/warpkit';
  return {
    home,
    xdgState,
    xdgData,
    warpStateDir,
    systemRoot,
    backupsDir: path.join(systemRoot, 'backups'),
    logsDir: path.join(systemRoot, 'logs'),
    warpLogsDir: env.WARPKIT_WARP_LOG_DIR || '/var/log/cloudflare-warp',
  };
}

export const warpCliName = (env = process.env) => env.WARPKIT_WARP_CLI || 'warp-cli';
export const systemctlName = (env = process.env) => env.WARPKIT_SYSTEMCTL || 'systemctl';
export const curlName = (env = process.env) => env.WARPKIT_CURL || 'curl';

export function findNode(env = process.env) {
  if (env.WARPKIT_NODE && commandPath(env.WARPKIT_NODE, env)) return commandPath(env.WARPKIT_NODE, env);
  const exe = process.execPath;
  if (exe && /^node(?:js)?(?:\d+)?$/i.test(path.basename(exe)) && commandPath(exe, env)) return exe;
  for (const candidate of ['node', 'nodejs', '/usr/bin/node', '/usr/local/bin/node']) {
    const found = commandPath(candidate, env);
    if (found) return found;
  }
  return null;
}

export function findOpencode(env = process.env) {
  const override = env.WARPKIT_OPENCODE;
  if (override && commandPath(override, env)) return commandPath(override, env);
  const fromPath = commandPath('opencode', env);
  if (fromPath) return fromPath;
  const home = env.HOME || os.homedir();
  for (const candidate of [
    path.join(home, '.opencode', 'bin', 'opencode'),
    path.join(home, '.local', 'bin', 'opencode'),
    '/usr/local/bin/opencode',
    '/usr/bin/opencode',
  ]) {
    if (commandPath(candidate, env)) return candidate;
  }
  return null;
}

export function modeArg(value) {
  const mode = value == null || value === '' ? 'Full' : String(value);
  if (!MODES.has(mode)) throw new TypeError(`invalid WARP mode: ${mode}`);
  return mode;
}

export function proxyInput(value) {
  if (value == null || value === '') return null;
  const proxy = String(value);
  if (!/^(?:[a-z][a-z0-9+.-]*:\/\/)?[^\s"'&|<>;]+$/i.test(proxy)) {
    throw new TypeError('invalid WARP proxy');
  }
  return proxy;
}

export function resolveProxy(value, env = process.env) {
  const provided = proxyInput(value);
  const raw = provided == null ? (env.HTTPS_PROXY || DEFAULT_PROXY) : provided;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || !/^(?:[a-z][a-z0-9+.-]*:\/\/)?[^\s"'&|<>;]+$/i.test(raw)) {
    throw new TypeError('invalid WARP proxy');
  }
  let url;
  try {
    url = new URL(raw);
  } catch (_) {
    throw new TypeError('invalid WARP proxy');
  }
  if (!url.hostname) throw new TypeError('invalid WARP proxy');
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new TypeError('invalid WARP proxy');
  }
  return { raw, url, port, host: url.hostname, display: redact(raw) };
}

export function restoreIdArg(value) {
  const id = value == null || value === '' ? 'last' : String(value);
  if (!/^(?:last|[A-Za-z0-9][A-Za-z0-9_-]*)$/i.test(id)) {
    throw new TypeError('invalid WARP restore id');
  }
  return id;
}

export function warpCall(args, opts = {}) {
  const env = opts.env || process.env;
  const full = ['--accept-tos', '--no-ansi'];
  if (opts.json) full.push('-j');
  full.push(...args);
  return execCmd(warpCliName(env), full, {
    timeout: opts.timeout == null ? 15000 : opts.timeout,
    env,
    maxBuffer: opts.maxBuffer,
  });
}

export function parseJsonText(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (_) {}
  const starts = [raw.indexOf('{'), raw.indexOf('[')].filter((i) => i >= 0);
  if (!starts.length) return null;
  const start = Math.min(...starts);
  const end = Math.max(raw.lastIndexOf('}'), raw.lastIndexOf(']'));
  if (end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch (_) {
    return null;
  }
}

export function warpStatusJson(opts = {}) {
  const res = warpCall(['status'], { ...opts, json: true, timeout: opts.timeout == null ? 10000 : opts.timeout });
  const parsed = parseJsonText(resultText(res));
  if (parsed && typeof parsed === 'object' && !parsed.code && parsed.status) {
    return { ok: true, status: parsed, raw: res };
  }
  return { ok: false, status: null, raw: res, error: errorSummary(res, 'warp-cli status') };
}

export function serviceActive(env = process.env) {
  const res = execCmd(systemctlName(env), ['is-active', 'warp-svc'], { timeout: 5000, env });
  if (res.missing) return { known: false, active: null, text: errorSummary(res, 'systemctl') };
  const state = resultText(res).split(/\r?\n/)[0].trim();
  const active = res.ok && !/^(inactive|failed|activating|deactivating|unknown|maintenance)$/i.test(state);
  return { known: true, active, text: state || (res.ok ? 'active' : 'inactive') };
}

export function waitDaemon(timeoutSec = 30, env = process.env) {
  const end = Date.now() + (fastTiming() ? 300 : timeoutSec * 1000);
  while (Date.now() < end) {
    const svc = serviceActive(env);
    if (svc.known && !svc.active) {
      sleepSync(timeMs(500));
      continue;
    }
    const st = warpStatusJson({ env, timeout: 10000 });
    if (st.ok) return true;
    sleepSync(timeMs(500));
  }
  return false;
}

export function waitState(wanted, timeoutSec = 30, env = process.env) {
  const end = Date.now() + (fastTiming() ? 300 : timeoutSec * 1000);
  while (Date.now() < end) {
    const st = warpStatusJson({ env, timeout: 10000 });
    if (st.ok && st.status && st.status.status === wanted) return st.status;
    sleepSync(timeMs(500));
  }
  throw new Error(`WARP state ${wanted} not reached.`);
}

export function waitFreshTunnel(timeoutSec = 45, env = process.env) {
  const end = Date.now() + (fastTiming() ? 300 : timeoutSec * 1000);
  while (Date.now() < end) {
    const st = warpStatusJson({ env, timeout: 10000 });
    if (st.ok && st.status && st.status.status === 'Connected') {
      const raw = warpCall(['tunnel', 'stats'], { env, json: true, timeout: 10000 });
      const ts = parseJsonText(resultText(raw));
      if (!ts || typeof ts !== 'object' || !raw.ok) return true;
      const handshake = ts.secs_since_last_handshake;
      if (handshake == null || Number(handshake) < 10) return true;
    }
    sleepSync(timeMs(500));
  }
  return false;
}

export function parseProxyPortText(text) {
  const body = String(text == null ? '' : text);
  const m =
    body.match(/WarpProxy on port\s+(\d+)/i) ||
    (/WarpProxy|proxy/i.test(body) ? body.match(/proxy_port["']?\s*[:=]\s*(\d+)/i) : null);
  if (!m) return null;
  const port = Number(m[1]);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

export function detectWarpProxyPort(env = process.env) {
  for (const args of [['settings', 'list'], ['settings']]) {
    const res = warpCall(args, { env, timeout: 15000 });
    if (res.missing) return null;
    const text = resultText(res);
    const port = parseProxyPortText(text);
    if (port) return port;
    if (!/^error:/im.test(text) && text) {
      // The daemon answered; no proxy-port line means tunnel mode.
      if (res.ok) return null;
    }
  }
  return null;
}

export function createOutput(onLine) {
  const lines = [];
  const emit = (value) => {
    const text = value == null ? '' : String(value);
    lines.push(text);
    if (typeof onLine === 'function') {
      try {
        onLine(redact(text));
      } catch (_) {}
    }
  };
  return {
    emit,
    lines,
    text: () => clip(redact(lines.join('\n'))),
  };
}

export function appendLogLine(file, line) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, line + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch (_) {
    // Logging must never break a run.
  }
}
