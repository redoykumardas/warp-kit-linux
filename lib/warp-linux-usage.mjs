// Linux route-maintenance flow (explicit user action).
//
// IMPORTANT POLICY: this module never probes provider usage quotas and never
// rotates WARP to escape a provider limit. A fresh exit IP is not a quota
// reset. Provider quota handling lives in provider-health / guardian cooldown
// recovery and only waits for the documented reset window.
//
// `warpkit reset` / the GUI reset action run one bounded, reversible route
// maintenance pass: rotate WARP tunnel keys and reconnect through the local
// proxy/tunnel. OpenCode stays open for the in-place entry point.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  MAX_OUTPUT,
  TRACE_URL,
  appendLogLine,
  commandPath,
  createOutput,
  curlName,
  curlProxyConfig,
  curlTraceArgs,
  deadlineMs,
  detectWarpProxyPort,
  ensurePrivateDir,
  errMsg,
  execCmd,
  fastTiming,
  findOpencode,
  getPaths,
  modeArg,
  openPrivateAppendLog,
  privateLogPath,
  redact,
  resolveProxy,
  sleepSync,
  timeMs,
  waitDaemon,
  waitFreshTunnel,
  warpCall,
  warpCliName,
} from './warp-linux-common.mjs';
import {
  applyWarpProxyEnv,
  classifyTraceRoute,
  clearProxyEnv,
  parseCloudflareTrace,
} from './network-intelligence.mjs';
import { fsyncDirSync } from './fs-safe.mjs';

const stampNow = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

export function autoLog(line, env = process.env) {
  try {
    appendLogLine(privateLogPath(env, 'auto.log'), `${new Date().toISOString()} ${line}`);
  } catch (_) {}
}

// ---------------------------------------------------------------------------
// Reset/maintenance lock
// ---------------------------------------------------------------------------

function lockPath(env = process.env) {
  return path.join(getPaths(env).xdgState, 'opencode', 'warpkit-reset.lock');
}

function readLock(env = process.env) {
  try {
    return JSON.parse(fs.readFileSync(lockPath(env), 'utf8'));
  } catch (_) {
    return null;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

let heldLockToken = null;

function procStartTicks(pid, procRoot = '/proc') {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return null;
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    return fields[19] || null;
  } catch (_) {
    return null;
  }
}

function lockHolderAlive(holder, procRoot = '/proc') {
  if (!holder || !pidAlive(holder.pid)) return false;
  if (holder.procStart) {
    const current = procStartTicks(holder.pid, procRoot);
    if (current && String(current) !== String(holder.procStart)) return false;
  }
  return true;
}

function lockSnapshot(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return { exists: true, unsafe: true };
    const raw = fs.readFileSync(file, 'utf8');
    let holder = null;
    try { holder = JSON.parse(raw); } catch (_) {}
    return { exists: true, unsafe: false, ino: st.ino, dev: st.dev, raw, holder, mtimeMs: st.mtimeMs };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false };
    return { exists: true, unsafe: true };
  }
}

function reclaimDeadLock(file, env) {
  const snap = lockSnapshot(file);
  if (!snap.exists) return true;
  const holder = snap.holder;
  const alive = holder ? lockHolderAlive(holder, env.WARPKIT_PROC_ROOT || '/proc') : false;
  const oldPartial = !holder && Date.now() - snap.mtimeMs > 30000;
  if (snap.unsafe || (holder && alive) || (!holder && !oldPartial)) return false;
  // Atomically move the lock aside, then verify we moved the exact stale
  // object. A replacement lock that raced in is restored and never deleted.
  const aside = `${file}.stale-${process.pid}-${randomBytes(6).toString('hex')}`;
  try { fs.renameSync(file, aside); } catch (_) { return false; }
  fsyncDirSync(path.dirname(file));
  let moved;
  try {
    const st = fs.lstatSync(aside);
    const raw = fs.readFileSync(aside, 'utf8');
    let h = null;
    try { h = JSON.parse(raw); } catch (_) {}
    moved = { ino: st.ino, dev: st.dev, raw, holder: h };
  } catch (_) {
    return false;
  }
  const same = moved.ino === snap.ino && moved.dev === snap.dev && moved.raw === snap.raw;
  const stillDead = !moved.holder || !lockHolderAlive(moved.holder, env.WARPKIT_PROC_ROOT || '/proc');
  if (same && stillDead) {
    try { fs.unlinkSync(aside); } catch (_) {}
    fsyncDirSync(path.dirname(file));
    return true;
  }
  try {
    if (!lockSnapshot(file).exists) {
      fs.linkSync(aside, file);
      fs.unlinkSync(aside);
    } else {
      fs.unlinkSync(aside);
    }
  } catch (_) {
    try { fs.unlinkSync(aside); } catch (_) {}
  }
  fsyncDirSync(path.dirname(file));
  return false;
}

function acquireLock(mode, env = process.env) {
  const file = lockPath(env);
  const dir = path.dirname(file);
  try { ensurePrivateDir(path.dirname(dir)); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (_) {}
  const token = randomBytes(8).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    mode,
    startedAt: Date.now(),
    token,
    procStart: procStartTicks(process.pid, env.WARPKIT_PROC_ROOT || '/proc'),
  });
  for (let attempt = 0; attempt < 5; attempt++) {
    let fd = null;
    let created = false;
    try {
      fd = fs.openSync(file, 'wx', 0o600);
      created = true;
      fs.writeSync(fd, payload);
      try { fs.fsyncSync(fd); } catch (_) {}
      fs.closeSync(fd);
      fd = null;
      fsyncDirSync(dir);
      heldLockToken = token;
      return true;
    } catch (e) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (_) {}
      }
      if (created) {
        try { fs.unlinkSync(file); } catch (_) {}
        fsyncDirSync(dir);
        return false;
      }
      if (!e || e.code !== 'EEXIST') return false;
      const snap = lockSnapshot(file);
      const holder = snap.holder;
      if (holder && holder.pid !== process.pid && lockHolderAlive(holder, env.WARPKIT_PROC_ROOT || '/proc')) return false;
      if (!reclaimDeadLock(file, env)) return false;
    }
  }
  return false;
}

function releaseLock(env = process.env) {
  const file = lockPath(env);
  const snap = lockSnapshot(file);
  if (
    snap.exists && !snap.unsafe && snap.holder &&
    snap.holder.pid === process.pid &&
    (!snap.holder.token || !heldLockToken || snap.holder.token === heldLockToken)
  ) {
    const aside = `${file}.release-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      fs.renameSync(file, aside);
      let movedHolder = null;
      try { movedHolder = JSON.parse(fs.readFileSync(aside, 'utf8')); } catch (_) {}
      if (movedHolder && movedHolder.token === snap.holder.token) {
        fs.unlinkSync(aside);
      } else if (!lockSnapshot(file).exists) {
        try { fs.renameSync(aside, file); } catch (_) {}
      } else {
        try { fs.unlinkSync(aside); } catch (_) {}
      }
      fsyncDirSync(path.dirname(file));
    } catch (_) {}
  }
  if (snap.exists && snap.holder && snap.holder.pid === process.pid) heldLockToken = null;
}

function isWarpKitProcess(pid, env = process.env) {
  try {
    const procRoot = env.WARPKIT_PROC_ROOT || '/proc';
    const cmdline = fs.readFileSync(path.join(procRoot, String(pid), 'cmdline'), 'utf8');
    return /warp-linux-cli\.mjs|\bwarpkit\b/.test(cmdline);
  } catch (_) {
    return false;
  }
}

function preemptInPlaceLock(env = process.env) {
  const file = lockPath(env);
  const holder = readLock(env);
  if (!holder) return true;
  if (holder.pid === process.pid) return true;
  if (!lockHolderAlive(holder, env.WARPKIT_PROC_ROOT || '/proc')) {
    return reclaimDeadLock(file, env) || !lockSnapshot(file).exists;
  }
  // Never signal an unrelated process that happens to have reused a stale
  // lock holder's PID. Only a verified WARP Kit helper may be preempted.
  if (holder.mode === 'inplace' && isWarpKitProcess(holder.pid, env)) {
    autoLog(`launcher: stopping stale in-place maintenance pid=${holder.pid}`, env);
    try { process.kill(holder.pid, 'SIGTERM'); } catch (_) {}
    const deadline = Date.now() + (fastTiming() ? 200 : 3000);
    while (Date.now() < deadline && pidAlive(holder.pid)) sleepSync(timeMs(100));
    if (pidAlive(holder.pid)) {
      try { process.kill(holder.pid, 'SIGKILL'); } catch (_) {}
      const killDeadline = Date.now() + (fastTiming() ? 100 : 1500);
      while (Date.now() < killDeadline && pidAlive(holder.pid)) sleepSync(timeMs(50));
    }
    return reclaimDeadLock(file, env) || !lockSnapshot(file).exists;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Scoped app handling (explicit PID only; never host-wide killing)
// ---------------------------------------------------------------------------

function readProcIdentity(pid, procRoot = '/proc') {
  try {
    const status = fs.readFileSync(path.join(procRoot, String(pid), 'status'), 'utf8');
    const uidMatch = status.match(/^Uid:\s+(\d+)/m);
    let exe = '';
    try { exe = fs.readlinkSync(path.join(procRoot, String(pid), 'exe')); } catch (_) {}
    let comm = '';
    try { comm = fs.readFileSync(path.join(procRoot, String(pid), 'comm'), 'utf8').trim(); } catch (_) {}
    let argv = [];
    try {
      argv = fs.readFileSync(path.join(procRoot, String(pid), 'cmdline'), 'utf8').split('\0').filter(Boolean);
    } catch (_) {}
    const start = procStartTicks(pid, procRoot);
    return { pid, uid: uidMatch ? Number(uidMatch[1]) : null, exe, comm, argv, start };
  } catch (_) {
    return null;
  }
}

function listAppPids(env = process.env, procRoot = env.WARPKIT_PROC_ROOT || '/proc') {
  const pids = [];
  let entries;
  try {
    entries = fs.readdirSync(procRoot);
  } catch (_) {
    return pids;
  }
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  let expectedExe = null;
  try {
    const found = findOpencode(env);
    if (found) expectedExe = fs.realpathSync(found);
  } catch (_) {}
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid || pid <= 1) continue;
    const info = readProcIdentity(pid, procRoot);
    if (!info) continue;
    // Only the current user's processes may ever be considered.
    if (myUid != null && info.uid !== myUid) continue;
    const cmdline = info.argv.join(' ');
    if (/warp-linux-cli\.mjs/.test(cmdline)) continue;
    let realExe = '';
    try { realExe = info.exe ? fs.realpathSync(info.exe) : ''; } catch (_) {}
    let scriptMatch = false;
    if (expectedExe) {
      // OpenCode can be either a native executable or a shebang script (for
      // example a Node entrypoint). Verify the resolved executable or script
      // argument against the configured OpenCode path instead of trusting a
      // process name alone when that path is known.
      for (const arg of info.argv.slice(0, 4)) {
        if (!arg || arg.startsWith('-')) continue;
        try {
          if (fs.realpathSync(arg) === expectedExe) { scriptMatch = true; break; }
        } catch (_) {}
      }
      if (realExe !== expectedExe && !scriptMatch) continue;
    } else {
      const exeBase = info.exe ? path.basename(info.exe) : '';
      const firstBase = info.argv.length ? path.basename(info.argv[0]) : '';
      const nameMatch = /^opencode(?:-desktop|-cli)?$/.test(exeBase) ||
        /^opencode(?:-desktop|-cli)?$/.test(info.comm) ||
        /^opencode(?:-desktop|-cli)?$/.test(firstBase);
      if (!nameMatch) continue;
    }
    pids.push(pid);
  }
  return pids;
}

function stopAppStack(env = process.env, opts = {}) {
  if (env.WARPKIT_NO_APP_KILL === '1') return { skipped: true, pids: [] };
  const raw = opts.pids != null ? opts.pids : (env.WARPKIT_RESTART_PID || '');
  const requested = (Array.isArray(raw) ? raw : String(raw).split(','))
    .map((v) => Number(String(v).trim()))
    .filter((v) => Number.isInteger(v) && v > 0);
  if (!requested.length) {
    return {
      skipped: true,
      pids: [],
      note: 'No explicit OpenCode PID was supplied; unrelated OpenCode instances were left running.',
    };
  }
  const procRoot = env.WARPKIT_PROC_ROOT || '/proc';
  const allowed = new Set(listAppPids(env, procRoot));
  const targets = [];
  for (const pid of [...new Set(requested)]) {
    if (pid === process.pid) continue;
    if (!allowed.has(pid)) {
      throw new Error(`Refusing to terminate PID ${pid}: not the current user's verified OpenCode process.`);
    }
    const info = readProcIdentity(pid, procRoot);
    if (!info) continue;
    targets.push({ pid, start: info.start });
  }
  if (!targets.length) return { skipped: false, pids: [] };
  for (const t of targets) {
    try { process.kill(t.pid, 'SIGTERM'); } catch (_) {}
  }
  const deadline = Date.now() + (fastTiming() ? 150 : 6000);
  while (Date.now() < deadline && targets.some((t) => pidAlive(t.pid) && procStartTicks(t.pid, procRoot) === t.start)) {
    sleepSync(timeMs(200));
  }
  for (const t of targets) {
    if (pidAlive(t.pid) && procStartTicks(t.pid, procRoot) === t.start) {
      try { process.kill(t.pid, 'SIGKILL'); } catch (_) {}
    }
  }
  if (!fastTiming()) sleepSync(timeMs(500));
  return { skipped: false, pids: targets.map((t) => t.pid) };
}

function launchOpenCode(launchEnv, baseEnv) {
  if (baseEnv.WARPKIT_NO_LAUNCH === '1') {
    return { ok: true, message: 'OpenCode relaunched (launch skipped by WARPKIT_NO_LAUNCH).' };
  }
  const bin = findOpencode(baseEnv);
  if (!bin) {
    return {
      ok: false,
      error: 'Executable not found: opencode (install it on PATH or set WARPKIT_OPENCODE).',
    };
  }
  const cwd = baseEnv.WARPKIT_LAUNCH_CWD || process.cwd();
  const hasDisplay = Boolean(launchEnv.DISPLAY || launchEnv.WAYLAND_DISPLAY);
  const terminals = [
    ['x-terminal-emulator', ['-e', bin]],
    ['gnome-terminal', ['--', bin]],
    ['konsole', ['-e', bin]],
    ['xfce4-terminal', ['-x', bin]],
    ['xterm', ['-e', bin]],
    ['kitty', [bin]],
    ['alacritty', ['-e', bin]],
    ['wezterm', ['start', '--', bin]],
  ];
  if (hasDisplay) {
    for (const [name, args] of terminals) {
      const found = commandPath(name, baseEnv);
      if (!found) continue;
      try {
        const child = spawn(found, args, { cwd, env: launchEnv, detached: true, stdio: 'ignore' });
        child.unref();
        if (child.pid) return { ok: true, message: 'OpenCode launcher started independently.' };
      } catch (_) {}
    }
  }

  const logPath = privateLogPath(baseEnv, 'opencode-launch.log');
  let fd = null;
  try {
    fd = openPrivateAppendLog(logPath);
    const child = spawn(bin, [], { cwd, env: launchEnv, detached: true, stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    fd = null;
    child.unref();
    if (child.pid) {
      return { ok: true, message: `OpenCode relaunched detached (output: ${logPath}).` };
    }
  } catch (e) {
    return { ok: false, error: `Launch failed: ${errMsg(e)}` };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
  return { ok: false, error: 'Launch failed: could not start OpenCode.' };
}

// ---------------------------------------------------------------------------
// Route probing (trace only; never provider usage probes)
// ---------------------------------------------------------------------------

function traceOnce(useProxy, proxyUrl, env) {
  const args = curlTraceArgs(8, useProxy ? proxyUrl : null);
  const r = execCmd(curlName(env), args, {
    env,
    timeout: 12000,
    input: useProxy ? curlProxyConfig(proxyUrl) : undefined,
  });
  if (!r.ok) return null;
  const trace = parseCloudflareTrace(r.stdout);
  const route = classifyTraceRoute(trace);
  return route.ok ? { ip: route.ip, warp: route.warp } : null;
}

function getTraceIp(useProxy, proxyUrl, env) {
  for (let i = 0; i < 3; i++) {
    const route = traceOnce(useProxy, proxyUrl, env);
    if (route) return route.ip;
    sleepSync(timeMs(700));
  }
  return null;
}

function waitForChangedRoute(away, useProxy, proxyUrl, env) {
  const end = Date.now() + deadlineMs(75000);
  let latest = null;
  while (Date.now() < end) {
    const ip = getTraceIp(useProxy, proxyUrl, env);
    if (ip) {
      latest = ip;
      if (!away || ip !== away) return ip;
    }
    sleepSync(timeMs(1500));
  }
  return latest;
}

// One bounded route-maintenance cycle. No provider usage probe, no exit
// hunting, no force flag: it refreshes tunnel keys and reconnects once.
function maintainRouteOnce(away, useProxy, proxyUrl, env, step) {
  step('refreshing WARP tunnel keys and reconnecting (single bounded attempt)...');
  const results = [];
  results.push(warpCall(['connect'], { env, timeout: 15000 }));
  try { waitFreshTunnel(30, env); } catch (_) {}
  results.push(warpCall(['tunnel', 'rotate-keys'], { env, timeout: 40000 }));
  results.push(warpCall(['disconnect'], { env, timeout: 15000 }));
  sleepSync(timeMs(1500));
  results.push(warpCall(['connect'], { env, timeout: 15000 }));
  try { waitFreshTunnel(30, env); } catch (_) {}
  const failedCmd = results.find((r) => r.missing || r.timedOut || !r.ok);
  if (failedCmd) {
    throw new Error(`warp-cli route maintenance failed: ${(failedCmd.stderr || failedCmd.stdout || '').trim() || 'command error'}`);
  }
  const after = waitForChangedRoute(away, useProxy, proxyUrl, env);
  return after;
}

// ---------------------------------------------------------------------------
// Route maintenance entry points
// ---------------------------------------------------------------------------

export function runUsageReset(opts = {}) {
  const env = opts.env || process.env;
  const noClose = Boolean(opts.noClose);
  const useLocalProxy = Boolean(opts.useLocalProxy);
  const out = createOutput(opts.onLine);
  const logFile = privateLogPath(env, `reset-${stampNow()}.log`);
  const print = (s = '') => {
    out.emit(String(s));
    appendLogLine(logFile, String(s));
  };
  let stepNo = 0;
  const step = (text) => {
    stepNo++;
    print(`  [${String(stepNo).padStart(2, '0')}] ${text}`);
  };
  const ok = (text) => print(`  + ${text}`);
  const bad = (text) => print(`  x ${text}`);

  let finalCode = 1;
  try {
    const mode = modeArg(opts.mode);
    const paths = getPaths(env);
    let warpPort = 40000;
    if (opts.proxy != null && opts.proxy !== '') {
      warpPort = resolveProxy(opts.proxy, env).port;
    }
    let proxyUrl = `http://127.0.0.1:${warpPort}`;

    print('WARP KIT - ROUTE MAINTENANCE (Linux)');
    print(`  mode=${mode} ${noClose ? 'in-place (OpenCode stays open)' : 'with optional OpenCode restart'}`);
    print('  explicit route maintenance only: no provider quota probe, no limited-route chasing');

    let failure = null;
    let maintained = false;
    let routeChanged = false;
    let beforeIp = null;
    let afterIp = null;

    step('waiting for the WARP daemon...');
    const cliPath = commandPath(warpCliName(env), env);
    let daemonReady = false;
    if (cliPath) {
      daemonReady = waitDaemon(30, env);
      if (!daemonReady) {
        failure = 'WARP daemon did not become ready.';
      }
    } else {
      failure = 'warp-cli was not found.';
    }

    if (useLocalProxy && cliPath && daemonReady) {
      step(`switching WARP to local proxy mode on port ${warpPort}...`);
      try {
        warpCall(['disconnect'], { env, timeout: 15000 });
        warpCall(['mode', 'proxy'], { env, timeout: 15000 });
        warpCall(['proxy', 'port', String(warpPort)], { env, timeout: 15000 });
        warpCall(['connect'], { env, timeout: 15000 });
        const end = Date.now() + deadlineMs(30000);
        let listening = false;
        while (Date.now() < end) {
          const route = traceOnce(true, proxyUrl, env);
          if (route && String(route.warp || '').toLowerCase() === 'on') {
            listening = true;
            break;
          }
          sleepSync(timeMs(800));
        }
        if (listening) ok('local proxy is listening.');
        else {
          bad('local proxy did not answer; staying on the tunnel.');
          if (!failure) failure = 'local WARP proxy did not answer.';
        }
      } catch (e) {
        bad(`proxy mode failed: ${errMsg(e)}`);
        if (!failure) failure = `proxy mode failed: ${errMsg(e)}`;
      }
    }

    let useProxy = false;
    if (cliPath && daemonReady) {
      const port = detectWarpProxyPort(env);
      if (port) {
        useProxy = true;
        warpPort = port;
        proxyUrl = `http://127.0.0.1:${warpPort}`;
        step(`WARP is in proxy mode (port ${warpPort}); routing via the local proxy.`);
        if (noClose) {
          const inherited = `${env.HTTPS_PROXY || ''} ${env.HTTP_PROXY || ''}`.trim();
          if (!inherited.includes(`127.0.0.1:${warpPort}`)) {
            bad(`this OpenCode was started without the WARP proxy env (expected HTTPS_PROXY=${proxyUrl}); reopen it from a shell that loaded the warp-kit block.`);
          }
        }
      } else {
        step('WARP is in tunnel mode; routing directly through the WARP tunnel.');
      }
    }

    if (cliPath && daemonReady) {
      try {
        beforeIp = getTraceIp(useProxy, proxyUrl, env);
        if (beforeIp) step(`current exit IP observed: ${beforeIp}`);
        else step('could not read a baseline exit IP');
        afterIp = maintainRouteOnce(beforeIp, useProxy, proxyUrl, env, step);
        if (!afterIp) {
          failure = 'could not verify the route after key refresh.';
          bad(failure);
        } else {
          routeChanged = Boolean(beforeIp && afterIp !== beforeIp);
          if (beforeIp) {
            ok(routeChanged
              ? `route refreshed: exit changed ${beforeIp} -> ${afterIp}`
              : `route refreshed; exit remains ${afterIp}`);
          } else {
            ok(`route refreshed; exit is ${afterIp}`);
          }
          maintained = true;
        }
      } catch (e) {
        failure = errMsg(e);
        bad(failure);
      }
    } else if (failure) {
      bad(failure);
    }

    const resetMarker = path.join(paths.xdgState, 'opencode', 'warpkit-usage-reset');
    try { fs.rmSync(resetMarker, { force: true }); } catch (_) {}

    if (maintained) ok('route maintenance complete.');
    else if (failure) bad(failure);
    print('');

    const launchEnv = { ...env };
    if (useProxy) {
      applyWarpProxyEnv(launchEnv, proxyUrl);
      step('pointing OpenCode at the local WARP proxy...');
    } else {
      clearProxyEnv(launchEnv);
    }

    let launchFailed = false;
    const appBin = findOpencode(env);
    if (noClose) {
      step('keeping OpenCode open (NoClose): no relaunch.');
    } else if (!appBin) {
      step('opencode CLI not found; keeping OpenCode open instead of restarting it.');
      if (!failure) failure = 'opencode CLI not found; keeping OpenCode open instead of restarting it.';
    } else if (maintained) {
      step('closing only explicitly targeted OpenCode PID (if supplied)...');
      try {
        const stopped = stopAppStack(env);
        if (stopped.skipped) {
          ok(stopped.note || 'No explicit OpenCode PID supplied; leaving OpenCode running.');
          step('reopen OpenCode manually from a new terminal to pick up proxy env changes.');
        } else {
          ok('targeted OpenCode process closed.');
          step('reopening OpenCode on the refreshed route...');
          const launch = launchOpenCode(launchEnv, env);
          if (launch.ok) ok(launch.message);
          else {
            launchFailed = true;
            bad(launch.error);
          }
        }
      } catch (e) {
        launchFailed = true;
        bad(errMsg(e));
      }
    }

    print('');
    print('================================================================');
    print(' Finished. Check the messages above.');
    print('================================================================');

    finalCode = !launchFailed && !failure && maintained ? 0 : 1;
    print(`log: ${logFile}`);
    return {
      ok: finalCode === 0,
      code: finalCode,
      text: out.text(),
      logFile,
      outcome: maintained ? 'MAINTAINED' : 'UNKNOWN',
      maintained,
      routeChanged,
      beforeIp,
      afterIp,
      limited: false,
      unknown: !maintained,
    };
  } catch (e) {
    bad(errMsg(e));
    print(`log: ${logFile}`);
    return {
      ok: false,
      code: 1,
      text: out.text(),
      logFile,
      outcome: 'UNKNOWN',
      maintained: false,
      routeChanged: false,
      limited: false,
      unknown: true,
    };
  }
}

const BUSY_TEXT = 'A WARP route maintenance operation is already running; ignoring this request.';

export function runRotateCommand(opts = {}) {
  const env = opts.env || process.env;
  let mode;
  try {
    mode = modeArg(opts.mode);
  } catch (e) {
    return { ok: false, code: 2, text: `warpkit: ${errMsg(e)}` };
  }
  autoLog(`child: started in-place route maintenance pid=${process.pid}`, env);
  if (!acquireLock('inplace', env)) {
    autoLog('child: refused, another route maintenance operation is running', env);
    return { ok: false, code: 3, busy: true, text: BUSY_TEXT };
  }
  try {
    const result = runUsageReset({
      mode,
      noClose: true,
      useLocalProxy: Boolean(opts.useLocalProxy),
      proxy: opts.proxy,
      env,
      onLine: opts.onLine,
    });
    autoLog(`child: done code=${result.code}`, env);
    return result;
  } finally {
    releaseLock(env);
  }
}

export function runRestartCommand(opts = {}) {
  const env = opts.env || process.env;
  let mode;
  try {
    mode = modeArg(opts.mode);
  } catch (e) {
    return { ok: false, code: 2, text: `warpkit: ${errMsg(e)}` };
  }
  autoLog(`launcher: start route maintenance mode=${mode}`, env);
  if (!preemptInPlaceLock(env)) {
    autoLog('refused: another route maintenance operation is running', env);
    return { ok: false, code: 3, busy: true, text: BUSY_TEXT };
  }
  if (!acquireLock('full', env)) {
    autoLog('refused: another route maintenance operation is running', env);
    return { ok: false, code: 3, busy: true, text: BUSY_TEXT };
  }
  try {
    const result = runUsageReset({
      mode,
      noClose: false,
      useLocalProxy: Boolean(opts.useLocalProxy),
      proxy: opts.proxy,
      env,
      onLine: opts.onLine,
    });
    autoLog(`launcher: done code=${result.code}`, env);
    return result;
  } finally {
    releaseLock(env);
  }
}

export { lockPath, readLock, listAppPids };
