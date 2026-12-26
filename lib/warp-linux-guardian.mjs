// Always-on background guardian for the WARP route.
//
// Two jobs, both fully automatic and invisible while it works:
//   1. Health watchdog: periodically check warp-svc / warp-cli status and the
//      local proxy route. If WARP dropped or the proxy stopped answering, try
//      to reconnect. Also repair this OpenCode process's proxy environment so
//      an app started from an old terminal still uses the WARP proxy.
//   2. Background recovery: when an in-place rotation could not find a free
//      route right now, keep retrying with exponential backoff and report any
//      sessions that were waiting so the plugin can resume them with context.
//      OpenCode is never closed and no terminal is restarted here.
//
// Everything is async (spawn, not spawnSync) so the plugin's event loop stays
// responsive. Timers are unref'd so they never keep the process alive.

import { spawn } from 'node:child_process';

import {
  TRACE_URL,
  curlName,
  errMsg,
  parseJsonText,
  parseProxyPortText,
  systemctlName,
  warpCliName,
} from './warp-linux-common.mjs';
import { readLock } from './warp-linux-usage.mjs';

export const DEFAULT_HEALTH_INTERVAL_MS = 30000;
// 2 min, 5 min, 10 min, 15 min, 20 min (then pause until the next user action).
export const DEFAULT_RECOVERY_DELAYS_MS = [120000, 300000, 600000, 900000, 1200000];
const MAX_CAPTURE = 20000;

const isFast = (env) => Boolean(env && env.WARPKIT_FAST_TIMING);
const delay = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

function positiveInt(value, fallback, min = 1) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

function parseDelayList(value, fallback) {
  if (Array.isArray(value)) {
    const list = value.map(Number).filter((n) => Number.isFinite(n) && n >= 0);
    return list.length ? list : fallback.slice();
  }
  if (typeof value === 'string' && value.trim()) {
    const list = value.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n >= 0);
    if (list.length) return list;
  }
  return fallback.slice();
}

function appendCapped(current, chunk) {
  if (current.length >= MAX_CAPTURE) return current;
  const next = current + String(chunk);
  return next.length > MAX_CAPTURE ? next.slice(0, MAX_CAPTURE) : next;
}

// True while any reset (guardian's own, the plugin's, or a terminal command)
// holds the shared reset lock, so the health probe never races a rotation's
// disconnect/connect cycle.
function resetLockActive(env) {
  try {
    const holder = readLock(env);
    if (!holder || !Number.isInteger(holder.pid) || holder.pid <= 0) return false;
    if (holder.pid === process.pid) return false;
    try {
      process.kill(holder.pid, 0);
      return true;
    } catch (e) {
      return Boolean(e && e.code === 'EPERM');
    }
  } catch (_) {
    return false;
  }
}

// Async child command with bounded output and timeout. Never throws.
export function runCommandAsync(file, args = [], opts = {}) {
  const env = opts.env || process.env;
  const timeout = positiveInt(opts.timeout, 8000);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      resolve({
        ok: false,
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        error: e,
        missing: Boolean(e && e.code === 'ENOENT'),
        timedOut: false,
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        ok: false,
        code: null,
        signal: null,
        stdout,
        stderr,
        error: null,
        missing: false,
        timedOut: false,
        ...extra,
      });
    };

    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => { stdout = appendCapped(stdout, chunk); });
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => { stderr = appendCapped(stderr, chunk); });
    }
    child.on('error', (e) => finish({ error: e, missing: Boolean(e && e.code === 'ENOENT') }));
    child.on('close', (code, signal) => finish({ ok: code === 0, code, signal }));

    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      finish({ code: null, timedOut: true });
    }, timeout);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

async function warpCliAsync(env, args, timeout) {
  return runCommandAsync(
    warpCliName(env),
    ['--accept-tos', '--no-ansi', ...args],
    { env, timeout },
  );
}

async function readStatus(env, timeout) {
  const res = await warpCliAsync(env, ['-j', 'status'], timeout);
  if (res.missing) return { state: null, missing: true };
  const parsed = parseJsonText(`${res.stdout}\n${res.stderr}`);
  if (parsed && typeof parsed === 'object' && parsed.status) {
    return { state: String(parsed.status), missing: false };
  }
  const text = `${res.stdout}\n${res.stderr}`;
  const m = text.match(/Status update:\s*([A-Za-z]+)/i) || text.match(/\b(Connected|Disconnected|Connecting|Reconnecting)\b/i);
  return { state: m ? m[1] : null, missing: false };
}

async function waitForConnected(env, waitMs, timeout) {
  const end = Date.now() + Math.max(0, waitMs);
  let state = null;
  do {
    const st = await readStatus(env, timeout);
    state = st.state;
    if (state === 'Connected') return true;
    if (Date.now() >= end) break;
    await delay(isFast(env) ? 10 : 400);
  } while (Date.now() < end);
  return state === 'Connected';
}

async function probeRoute(env, useProxy, proxyUrl, timeout) {
  const args = ['-sS', '--max-time', String(Math.max(1, Math.round(timeout / 1000)))];
  if (useProxy) args.push('-x', proxyUrl);
  args.push(TRACE_URL);
  const res = await runCommandAsync(curlName(env), args, { env, timeout: timeout + 1500 });
  if (!res.ok) return { ok: false, ip: null, warp: null };
  const text = `${res.stdout}\n${res.stderr}`;
  const ip = (text.match(/^ip=(.+)$/m) || [])[1];
  const warp = (text.match(/^warp=(.+)$/m) || [])[1];
  return { ok: Boolean(ip), ip: ip ? ip.trim() : null, warp: warp ? warp.trim() : null };
}

// One health pass. Returns:
//   { ok, status, proxyPort, ip, issue, healed: [..] }
export async function checkWarpHealth(opts = {}) {
  const env = opts.env || process.env;
  const timeout = positiveInt(opts.timeout, 8000);
  const waitMs = opts.waitMs == null
    ? (isFast(env) ? 60 : 10000)
    : positiveInt(opts.waitMs, 0, 0);
  const probeTimeout = positiveInt(opts.probeTimeout, 6000);
  const paused = isFast(env) ? 10 : 1000;
  const result = { ok: false, status: null, proxyPort: null, ip: null, issue: null, healed: [] };

  const initial = await readStatus(env, timeout);
  if (initial.missing) {
    result.issue = 'warp-cli not found';
    return result;
  }

  let state = initial.state;
  if (state !== 'Connected') {
    // A stopped warp-svc needs root to start; don't attempt a reconnect loop
    // against a dead daemon every tick.
    const svc = await runCommandAsync(systemctlName(env), ['is-active', 'warp-svc'], { env, timeout });
    const svcState = String(svc.stdout || svc.stderr || '').trim().split(/\r?\n/)[0];
    if (!svc.missing && svcState && !/^(active|activating|reloading)$/i.test(svcState)) {
      result.status = state;
      result.issue = `warp-svc is ${svcState}`;
      return result;
    }
    await warpCliAsync(env, ['connect'], timeout);
    if (await waitForConnected(env, waitMs, timeout)) {
      state = 'Connected';
      result.healed.push('reconnected WARP');
    } else {
      result.status = state;
      result.issue = `WARP is ${state || 'not connected'}`;
      return result;
    }
  }
  result.status = 'Connected';
  result.statusReached = true;

  const settings = await warpCliAsync(env, ['settings', 'list'], timeout);
  const port = parseProxyPortText(`${settings.stdout}\n${settings.stderr}`);
  if (port) {
    result.proxyPort = port;
    const proxyUrl = `http://127.0.0.1:${port}`;
    let probe = await probeRoute(env, true, proxyUrl, probeTimeout);
    if (!probe.ok) {
      // Proxy stopped answering even though status says Connected: one
      // reconnect usually re-establishes the local listener.
      await warpCliAsync(env, ['disconnect'], timeout);
      await delay(paused);
      await warpCliAsync(env, ['connect'], timeout);
      if (await waitForConnected(env, waitMs, timeout)) {
        probe = await probeRoute(env, true, proxyUrl, probeTimeout);
        if (probe.ok) result.healed.push('reconnected WARP proxy');
      }
      if (!probe.ok) {
        result.issue = `local WARP proxy on port ${port} did not answer`;
        return result;
      }
    }
    result.ok = true;
    result.ip = probe.ip;
    return result;
  }

  // Tunnel mode (or no proxy port reported): verify the route answers.
  let probe = await probeRoute(env, false, null, probeTimeout);
  if (!probe.ok) {
    await warpCliAsync(env, ['connect'], timeout);
    await waitForConnected(env, waitMs, timeout);
    probe = await probeRoute(env, false, null, probeTimeout);
    if (probe.ok) result.healed.push('reconnected WARP route');
    if (!probe.ok) {
      result.issue = 'WARP route did not answer';
      return result;
    }
  }
  result.ok = true;
  result.ip = probe.ip;
  return result;
}

export function mergeNoProxy(value) {
  const base = ['127.0.0.1', 'localhost', '::1'];
  const existing = String(value == null ? '' : value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([...existing, ...base])].join(',');
}

const isLocalProxy = (value) =>
  !value || /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?$/i.test(String(value).trim());

// Make this process (and children it spawns later) route through the WARP
// proxy. Respects an explicitly configured non-local upstream proxy.
export function ensureProcessProxy(env = process.env, port) {
  const value = positiveInt(port, 0, 0);
  if (!value) return { changed: false, proxyUrl: null, reason: 'no proxy port' };
  const proxyUrl = `http://127.0.0.1:${value}`;
  const current = [env.HTTPS_PROXY, env.https_proxy, env.HTTP_PROXY, env.http_proxy].filter(Boolean);
  const foreign = current.find((v) => !isLocalProxy(v));
  if (foreign) return { changed: false, proxyUrl, reason: 'non-WARP proxy already configured' };

  let changed = false;
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
    if (env[key] !== proxyUrl) {
      env[key] = proxyUrl;
      changed = true;
    }
  }
  if (env.WARP_KIT_PROXY !== proxyUrl) {
    env.WARP_KIT_PROXY = proxyUrl;
    changed = true;
  }
  const noProxy = mergeNoProxy(env.NO_PROXY);
  if (env.NO_PROXY !== noProxy) {
    env.NO_PROXY = noProxy;
    changed = true;
  }
  if (env.no_proxy !== noProxy) {
    env.no_proxy = noProxy;
    changed = true;
  }
  return { changed, proxyUrl };
}

// Background guardian instance. All collaborators are injectable for tests.
export function createGuardian(opts = {}) {
  const env = opts.env || process.env;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const rotate = typeof opts.rotate === 'function' ? opts.rotate : async () => ({ ok: false, text: 'no rotate callback' });
  const checkHealth = typeof opts.checkHealth === 'function'
    ? opts.checkHealth
    : (o) => checkWarpHealth({ env, ...o });
  const onRecovered = typeof opts.onRecovered === 'function' ? opts.onRecovered : async () => {};
  const enabledFn = typeof opts.enabled === 'function'
    ? opts.enabled
    : () => opts.enabled !== false;
  const busyFn = typeof opts.isBusy === 'function'
    ? opts.isBusy
    : () => resetLockActive(env);

  const intervalMs = positiveInt(
    opts.healthIntervalMs,
    positiveInt(env.WARPKIT_GUARDIAN_INTERVAL_MS, DEFAULT_HEALTH_INTERVAL_MS, 250),
    50,
  );
  const recoveryDelays = parseDelayList(
    opts.recoveryDelaysMs || env.WARPKIT_RECOVERY_DELAYS_MS,
    DEFAULT_RECOVERY_DELAYS_MS,
  );

  const state = {
    started: false,
    stopped: false,
    healthTimer: null,
    healthRunning: false,
    lastHealth: null,
    lastHealthKey: '',
    recoveryTimer: null,
    recoveryRunning: false,
    recoveryAttempts: 0,
    recoverySessions: new Map(),
    stats: { healthChecks: 0, healed: 0, recoveryAttempts: 0, recoveries: 0 },
  };

  async function healthTick() {
    if (state.stopped || !enabledFn() || state.healthRunning) return state.lastHealth;
    let busy = false;
    try { busy = Boolean(busyFn()); } catch (_) {}
    if (busy) return state.lastHealth;
    state.healthRunning = true;
    try {
      const res = await checkHealth({ env });
      state.stats.healthChecks++;
      state.lastHealth = res || null;
      if (res && res.ok && res.proxyPort) {
        const fixed = ensureProcessProxy(env, res.proxyPort);
        if (fixed.changed) log(`guardian: process proxy env set to http://127.0.0.1:${res.proxyPort}`);
      }
      for (const healed of (res && Array.isArray(res.healed) ? res.healed : [])) {
        state.stats.healed++;
        log(`guardian: self-healed WARP (${healed})`);
      }
      const ok = Boolean(res && res.ok);
      const key = ok
        ? `ok|${res.status || 'Connected'}|${res.proxyPort || 'tunnel'}`
        : `bad|${(res && (res.issue || res.status)) || 'unknown'}`;
      if (key !== state.lastHealthKey) {
        state.lastHealthKey = key;
        if (ok) {
          log(`guardian: WARP healthy (${res.status || 'Connected'}${res.proxyPort ? `, proxy port ${res.proxyPort}` : ', tunnel'})`);
        } else {
          log(`guardian: WARP check: ${key.slice(4)}; keeping OpenCode open and retrying`);
        }
      }
      return state.lastHealth;
    } catch (e) {
      log(`guardian: health check failed: ${errMsg(e)}`);
      return state.lastHealth;
    } finally {
      state.healthRunning = false;
    }
  }

  function clearPendingState(reason) {
    const hadPending = state.recoverySessions.size > 0 || Boolean(state.recoveryTimer);
    if (state.recoveryTimer) {
      clearTimeout(state.recoveryTimer);
      state.recoveryTimer = null;
    }
    state.recoverySessions.clear();
    state.recoveryAttempts = 0;
    if (hadPending && reason) log(`guardian: background recovery cleared (${reason})`);
    return hadPending;
  }

  function armRecoveryTimer(ms) {
    if (state.stopped || state.recoveryTimer || state.recoveryRunning) return;
    state.recoveryTimer = setTimeout(() => {
      state.recoveryTimer = null;
      void recoveryTick();
    }, Math.max(0, ms));
    if (state.recoveryTimer && typeof state.recoveryTimer.unref === 'function') state.recoveryTimer.unref();
  }

  async function recoveryTick() {
    if (state.stopped) return;
    if (!enabledFn()) {
      clearPendingState('auto-reset is off');
      return;
    }
    if (state.recoveryRunning || !state.recoverySessions.size) return;
    state.recoveryRunning = true;
    const attempt = state.recoveryAttempts + 1;
    const sessionIDs = [...state.recoverySessions.keys()].filter(Boolean);
    state.stats.recoveryAttempts++;
    log(`guardian: background recovery attempt ${attempt}/${recoveryDelays.length} for ${sessionIDs.length || 1} waiting session(s)`);
    let r;
    try {
      r = await rotate(`guardian:${attempt}`);
    } catch (e) {
      r = { ok: false, text: errMsg(e) };
    }
    state.recoveryRunning = false;
    if (state.stopped) return;
    if (!enabledFn()) {
      clearPendingState('auto-reset turned off');
      return;
    }
    if (r && r.ok) {
      state.stats.recoveries++;
      state.recoveryAttempts = 0;
      const recovered = [...state.recoverySessions.keys()].filter(Boolean);
      state.recoverySessions.clear();
      log(`guardian: background recovery succeeded; resuming ${recovered.length} session(s)`);
      try {
        await onRecovered({ sessionIDs: recovered, source: `guardian:${attempt}` });
      } catch (e) {
        log(`guardian: resume callback failed: ${errMsg(e)}`);
      }
      return;
    }
    if (r && r.busy) {
      // Another reset is running; do not burn an attempt on lock contention.
      log('guardian: another reset is running; waiting before retrying recovery');
      if (state.recoverySessions.size) armRecoveryTimer(Math.min(recoveryDelays[0] ?? 15000, 15000));
      return;
    }
    state.recoveryAttempts = attempt;
    log(`guardian: background recovery attempt ${attempt} found no free route`);
    if (attempt >= recoveryDelays.length) {
      log(`guardian: background recovery paused after ${attempt} attempts; OpenCode stays open and will continue when you retry or send a new message`);
      clearPendingState();
      return;
    }
    if (!state.recoverySessions.size) return;
    const nextDelay = recoveryDelays[Math.min(state.recoveryAttempts, recoveryDelays.length - 1)];
    armRecoveryTimer(nextDelay);
    log(`guardian: next background recovery in ${Math.round(nextDelay / 1000)}s`);
  }

  function requestRecovery(sessionID, source) {
    if (state.stopped || !enabledFn()) return false;
    const sid = sessionID ? String(sessionID) : '';
    if (sid) {
      state.recoverySessions.set(sid, String(source || 'guardian'));
      state.recoverySessions.delete('');
    } else if (!state.recoverySessions.size) {
      state.recoverySessions.set('', String(source || 'guardian'));
    }
    if (state.recoveryRunning || state.recoveryTimer) return true;
    const ms = recoveryDelays[Math.min(state.recoveryAttempts, recoveryDelays.length - 1)];
    armRecoveryTimer(ms);
    log(`guardian: background recovery scheduled in ${Math.round(ms / 1000)}s for ${state.recoverySessions.size} session(s)`);
    return true;
  }

  function clearPending(sessionID) {
    const sid = sessionID ? String(sessionID) : '';
    if (!sid) return false;
    const had = state.recoverySessions.delete(sid);
    if (had && !state.recoverySessions.size && !state.recoveryRunning) {
      if (state.recoveryTimer) {
        clearTimeout(state.recoveryTimer);
        state.recoveryTimer = null;
      }
      state.recoveryAttempts = 0;
      log(`guardian: background recovery for ${sid} no longer needed`);
    }
    return had;
  }

  function cancelAll(reason) {
    return clearPendingState(reason || 'cancelled');
  }

  function start() {
    if (state.started && !state.stopped) return;
    state.started = true;
    state.stopped = false;
    if (!state.healthTimer) {
      state.healthTimer = setInterval(() => { void healthTick(); }, intervalMs);
      if (state.healthTimer && typeof state.healthTimer.unref === 'function') state.healthTimer.unref();
    }
    void healthTick();
  }

  function stop() {
    state.stopped = true;
    if (state.healthTimer) {
      clearInterval(state.healthTimer);
      state.healthTimer = null;
    }
    if (state.recoveryTimer) {
      clearTimeout(state.recoveryTimer);
      state.recoveryTimer = null;
    }
    state.recoverySessions.clear();
    state.recoveryAttempts = 0;
  }

  function status() {
    return {
      running: state.started && !state.stopped,
      intervalMs,
      recoveryDelays: recoveryDelays.slice(),
      lastHealth: state.lastHealth,
      pendingSessions: [...state.recoverySessions.keys()].filter(Boolean),
      recoveryAttempts: state.recoveryAttempts,
      stats: { ...state.stats },
    };
  }

  return {
    start,
    stop,
    tick: healthTick,
    requestRecovery,
    clearPending,
    cancelAll,
    status,
  };
}
