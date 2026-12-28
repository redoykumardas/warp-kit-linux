// Always-on background guardian for the WARP route.
//
// Two jobs, both fully automatic and invisible while it works:
//   1. Health watchdog: periodically check warp-svc / warp-cli status and the
//      local proxy route. If WARP dropped or the proxy stopped answering, try
//      to reconnect. Also repair this OpenCode process's proxy environment so
//      an app started from an old terminal still uses the WARP proxy.
//   2. Provider cooldown recovery: wait for the documented provider reset
//      window and notify the plugin so waiting sessions can resume. It never
//      rotates WARP and never treats an exit-IP change as a quota reset.
//      OpenCode is never closed and no terminal is restarted here.
//
// Everything is async (spawn, not spawnSync) so the plugin's event loop stays
// responsive. Timers are unref'd so they never keep the process alive.

import { spawn } from 'node:child_process';

import {
  TRACE_URL,
  curlName,
  curlProxyConfig,
  curlTraceArgs,
  errMsg,
  parseJsonText,
  parseProxyPortText,
  systemctlName,
  warpCliName,
} from './warp-linux-common.mjs';
import { readLock } from './warp-linux-usage.mjs';
import {
  applyWarpProxyEnv,
  classifyTraceRoute,
  hasForeignProxy,
  mergeNoProxy as mergeNoProxyList,
  parseCloudflareTrace,
} from './network-intelligence.mjs';

export const DEFAULT_HEALTH_INTERVAL_MS = 30000;
const MAX_CAPTURE = 20000;

const isFast = (env) => Boolean(env && env.WARPKIT_FAST_TIMING);
const delay = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

function positiveInt(value, fallback, min = 1) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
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
      child = spawn(file, args, {
        env,
        stdio: [opts.input != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      if (opts.input != null && child.stdin && typeof child.stdin.end === 'function') {
        child.stdin.end(String(opts.input));
      }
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
  const secs = Math.max(1, Math.round(timeout / 1000));
  const args = curlTraceArgs(secs, useProxy ? proxyUrl : null);
  const res = await runCommandAsync(curlName(env), args, {
    env,
    timeout: timeout + 1500,
    input: useProxy ? curlProxyConfig(proxyUrl) : undefined,
  });
  if (!res.ok) {
    return { ok: false, ip: null, warp: null, reason: res.timedOut ? 'trace timed out' : 'trace request failed' };
  }
  const trace = parseCloudflareTrace(`${res.stdout}\n${res.stderr}`);
  const route = classifyTraceRoute(trace);
  if (!route.ok) return { ok: false, ip: null, warp: trace.warp || null, reason: route.reason };
  return { ok: true, ip: route.ip, warp: route.warp, reason: null };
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
  const reconnectAllowed = opts.reconnect !== false;
  const result = {
    ok: false,
    status: null,
    proxyPort: null,
    ip: null,
    issue: null,
    healed: [],
    reconnectAttempted: false,
  };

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
    result.status = state;
    if (!reconnectAllowed) {
      result.issue = `WARP is ${state || 'not connected'} (reconnect deferred)`;
      return result;
    }
    result.reconnectAttempted = true;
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
      if (reconnectAllowed) {
        // Proxy stopped answering even though status says Connected: one
        // reconnect usually re-establishes the local listener.
        result.reconnectAttempted = true;
        await warpCliAsync(env, ['disconnect'], timeout);
        await delay(paused);
        await warpCliAsync(env, ['connect'], timeout);
        if (await waitForConnected(env, waitMs, timeout)) {
          probe = await probeRoute(env, true, proxyUrl, probeTimeout);
          if (probe.ok) result.healed.push('reconnected WARP proxy');
        }
      }
      if (!probe.ok) {
        result.issue = `local WARP proxy on port ${port} did not answer` +
          (probe.reason ? ` (${probe.reason})` : '') +
          (reconnectAllowed ? '' : ' (reconnect deferred)');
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
    if (reconnectAllowed) {
      result.reconnectAttempted = true;
      await warpCliAsync(env, ['connect'], timeout);
      await waitForConnected(env, waitMs, timeout);
      probe = await probeRoute(env, false, null, probeTimeout);
      if (probe.ok) result.healed.push('reconnected WARP route');
    }
    if (!probe.ok) {
      result.issue = 'WARP route did not answer' +
        (probe.reason ? ` (${probe.reason})` : '') +
        (reconnectAllowed ? '' : ' (reconnect deferred)');
      return result;
    }
  }
  result.ok = true;
  result.ip = probe.ip;
  return result;
}

export function mergeNoProxy(value) {
  return mergeNoProxyList(value);
}

// Make this process (and children it spawns later) route through the WARP
// proxy. Respects an explicitly configured non-local upstream proxy.
export function ensureProcessProxy(env = process.env, port) {
  const value = positiveInt(port, 0, 0);
  if (!value) return { changed: false, proxyUrl: null, reason: 'no proxy port' };
  const proxyUrl = `http://127.0.0.1:${value}`;
  if (hasForeignProxy(env)) {
    return { changed: false, proxyUrl, reason: 'non-WARP proxy already configured' };
  }
  const res = applyWarpProxyEnv(env, proxyUrl);
  return { changed: res.changed, proxyUrl };
}

// Background guardian instance. All collaborators are injectable for tests.
export function createGuardian(opts = {}) {
  const env = opts.env || process.env;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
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
  const state = {
    started: false,
    stopped: false,
    healthTimer: null,
    healthRunning: false,
    lastHealth: null,
    lastHealthKey: '',
    cooldownTimer: null,
    cooldownRunning: false,
    cooldownSessions: new Map(),
    reconnectAfter: 0,
    stats: { healthChecks: 0, healed: 0, reconnectBackoffs: 0, cooldownRecoveries: 0 },
  };
  const reconnectCooldownMs = positiveInt(
    opts.reconnectCooldownMs,
    positiveInt(env.WARPKIT_RECONNECT_COOLDOWN_MS, 5 * 60 * 1000, 0),
    0,
  );

  async function healthTick() {
    if (state.stopped || !enabledFn() || state.healthRunning) return state.lastHealth;
    let busy = false;
    try { busy = Boolean(busyFn()); } catch (_) {}
    if (busy) return state.lastHealth;
    state.healthRunning = true;
    try {
      const canReconnect = Date.now() >= state.reconnectAfter;
      if (!canReconnect) state.stats.reconnectBackoffs++;
      const res = await checkHealth({ env, reconnect: canReconnect });
      state.stats.healthChecks++;
      state.lastHealth = res || null;
      if (res && res.reconnectAttempted) {
        state.reconnectAfter = res.ok ? 0 : Date.now() + reconnectCooldownMs;
      }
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
    const hadPending = state.cooldownSessions.size > 0 || Boolean(state.cooldownTimer);
    if (state.cooldownTimer) {
      clearTimeout(state.cooldownTimer);
      state.cooldownTimer = null;
    }
    state.cooldownSessions.clear();
    if (hadPending && reason) log(`guardian: provider cooldown wait cleared (${reason})`);
    return hadPending;
  }

  // Provider quota/rate-limit recovery only waits for the documented reset
  // time. It never rotates WARP: an exit IP change is not a quota reset.
  function scheduleCooldownTick() {
    if (state.stopped || state.cooldownRunning || !state.cooldownSessions.size) return;
    if (state.cooldownTimer) {
      clearTimeout(state.cooldownTimer);
      state.cooldownTimer = null;
    }
    const earliest = Math.min(...[...state.cooldownSessions.values()].map((entry) => entry.until));
    const ms = Math.max(0, earliest - Date.now());
    state.cooldownTimer = setTimeout(() => {
      state.cooldownTimer = null;
      void cooldownTick();
    }, ms);
    if (state.cooldownTimer && typeof state.cooldownTimer.unref === 'function') state.cooldownTimer.unref();
  }

  async function cooldownTick() {
    if (state.stopped) return;
    if (!enabledFn()) {
      clearPendingState('auto-reset is off');
      return;
    }
    if (state.cooldownRunning || !state.cooldownSessions.size) return;
    state.cooldownRunning = true;
    try {
      const now = Date.now();
      const due = [];
      for (const [sid, entry] of state.cooldownSessions) {
        if (entry.until <= now) {
          due.push(sid);
          state.cooldownSessions.delete(sid);
        }
      }
      if (!due.length) return;
      state.stats.cooldownRecoveries++;
      const recovered = due.filter(Boolean);
      log(`guardian: provider cooldown ended; resuming ${recovered.length} session(s) without rotating WARP`);
      if (recovered.length) {
        try {
          await onRecovered({ sessionIDs: recovered, source: 'provider-cooldown' });
        } catch (e) {
          log(`guardian: resume callback failed: ${errMsg(e)}`);
        }
      }
    } finally {
      state.cooldownRunning = false;
      if (state.cooldownSessions.size && !state.stopped) scheduleCooldownTick();
    }
  }

  function requestCooldownRecovery(sessionID, opts = {}) {
    if (state.stopped || !enabledFn()) return false;
    const rawUntil = Number(opts.until);
    if (!Number.isFinite(rawUntil)) return false;
    const until = Math.max(Date.now(), rawUntil);
    const sid = sessionID ? String(sessionID) : '';
    const source = String(opts.source || 'provider-cooldown');
    if (sid) {
      state.cooldownSessions.set(sid, { source, until });
    } else if (!state.cooldownSessions.size) {
      state.cooldownSessions.set('', { source, until });
    }
    if (!state.cooldownRunning) {
      scheduleCooldownTick();
      const waitMs = Math.max(0, until - Date.now());
      log(`guardian: waiting ${Math.round(waitMs / 1000)}s for provider cooldown before resuming ${state.cooldownSessions.size} session(s) (no WARP rotation)`);
    }
    return true;
  }

  function clearPending(sessionID) {
    const sid = sessionID ? String(sessionID) : '';
    if (!sid) return false;
    const hadCooldown = state.cooldownSessions.delete(sid);
    if (hadCooldown && !state.cooldownSessions.size && !state.cooldownRunning && state.cooldownTimer) {
      clearTimeout(state.cooldownTimer);
      state.cooldownTimer = null;
      log(`guardian: provider cooldown recovery for ${sid} no longer needed`);
    }
    return hadCooldown;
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
    if (state.cooldownTimer) {
      clearTimeout(state.cooldownTimer);
      state.cooldownTimer = null;
    }
    state.cooldownSessions.clear();
  }

  function status() {
    return {
      running: state.started && !state.stopped,
      intervalMs,
      lastHealth: state.lastHealth,
      pendingCooldownSessions: [...state.cooldownSessions.keys()].filter(Boolean),
      stats: { ...state.stats },
    };
  }

  return {
    start,
    stop,
    tick: healthTick,
    requestCooldownRecovery,
    clearPending,
    cancelAll,
    status,
  };
}
