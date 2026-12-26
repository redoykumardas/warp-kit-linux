// Linux usage-reset flow: in-place WARP key rotation + free-usage probe, plus
// the full close-reset-reopen helper used by the auto-reset escalation path.
//
// Mirrors warp-reset/usage-reset.ps1 without PowerShell:
//   - probe a metered model through an isolated opencode CLI (XDG dirs)
//   - rotate connect -> rotate-keys -> disconnect -> connect, wait fresh tunnel
//   - trace IP via https://cloudflare.com/cdn-cgi/trace, remember limited
//     exit buckets for 6 hours, verify free usage with 2 of 3 FC_OK probes.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_PROXY,
  MAX_OUTPUT,
  PROBE_MODEL,
  TRACE_URL,
  appendLogLine,
  commandPath,
  createOutput,
  curlName,
  deadlineMs,
  detectWarpProxyPort,
  errMsg,
  execCmd,
  fastTiming,
  findOpencode,
  getPaths,
  modeArg,
  redact,
  sleepSync,
  timeMs,
  waitDaemon,
  waitFreshTunnel,
  warpCall,
  warpCliName,
  warpStatusJson,
} from './warp-linux-common.mjs';

const LIMIT_RE =
  /Free usage limit|FreeUsageLimitError|Workspace usage limit|usage limit reached|spend limit for this model|BudgetLimitError|GoUsageLimitError/i;

const stripAnsi = (text) =>
  String(text == null ? '' : text)
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

const stampNow = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

export function autoLog(line, env = process.env) {
  appendLogLine(path.join(os.tmpdir(), 'warpkit-auto.log'), `${new Date().toISOString()} ${line}`);
}

// ---------------------------------------------------------------------------
// Reset lock (replaces the Windows named mutex)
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

function acquireLock(mode, env = process.env) {
  const file = lockPath(env);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch (_) {}
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, mode, startedAt: Date.now() }));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') return false;
      const holder = readLock(env);
      if (holder && holder.pid !== process.pid && pidAlive(holder.pid)) return false;
      try { fs.unlinkSync(file); } catch (_) {}
    }
  }
  return false;
}

function releaseLock(env = process.env) {
  const holder = readLock(env);
  if (holder && holder.pid === process.pid) {
    try { fs.unlinkSync(lockPath(env)); } catch (_) {}
  }
}

function preemptInPlaceLock(env = process.env) {
  const holder = readLock(env);
  if (!holder) return true;
  if (holder.pid === process.pid) return true;
  if (!pidAlive(holder.pid)) {
    try { fs.unlinkSync(lockPath(env)); } catch (_) {}
    return true;
  }
  if (holder.mode === 'inplace') {
    autoLog(`launcher: stopping stale in-place rotation pid=${holder.pid}`, env);
    try { process.kill(holder.pid, 'SIGTERM'); } catch (_) {}
    const deadline = Date.now() + (fastTiming() ? 200 : 3000);
    while (Date.now() < deadline && pidAlive(holder.pid)) sleepSync(timeMs(100));
    if (pidAlive(holder.pid)) {
      try { process.kill(holder.pid, 'SIGKILL'); } catch (_) {}
      const killDeadline = Date.now() + (fastTiming() ? 100 : 1500);
      while (Date.now() < killDeadline && pidAlive(holder.pid)) sleepSync(timeMs(50));
    }
    try { fs.unlinkSync(lockPath(env)); } catch (_) {}
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// App stack handling (close-reset-reopen)
// ---------------------------------------------------------------------------

function listAppPids() {
  const pids = [];
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch (_) {
    return pids;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid || pid <= 1) continue;
    let exe = '';
    try { exe = fs.readlinkSync(`/proc/${pid}/exe`); } catch (_) {}
    let comm = '';
    try { comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch (_) {}
    let cmdline = '';
    try { cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' '); } catch (_) {}
    // Never kill our own helper, even if invoked via an odd wrapper.
    if (cmdline.includes('warp-linux-cli.mjs')) continue;
    const exeBase = path.basename(exe);
    const firstArg = cmdline ? path.basename(cmdline.split(/\s+/)[0]) : '';
    const isApp =
      /^opencode(?:-desktop|-cli)?$/.test(exeBase) ||
      /^opencode(?:-desktop|-cli)?$/.test(comm) ||
      /^opencode(?:-desktop|-cli)?$/.test(firstArg);
    if (isApp) pids.push(pid);
  }
  return pids;
}

function stopAppStack(env = process.env) {
  if (env.WARPKIT_NO_APP_KILL === '1') return;
  let pids = listAppPids();
  if (pids.length) {
    for (const pid of pids) {
      try { process.kill(pid, 'SIGTERM'); } catch (_) {}
    }
    const deadline = Date.now() + (fastTiming() ? 150 : 6000);
    while (Date.now() < deadline && listAppPids().length) sleepSync(timeMs(200));
    pids = listAppPids();
    if (pids.length) {
      for (const pid of pids) {
        try { process.kill(pid, 'SIGKILL'); } catch (_) {}
      }
      const killDeadline = Date.now() + (fastTiming() ? 150 : 10000);
      while (Date.now() < killDeadline && listAppPids().length) sleepSync(timeMs(250));
    }
    if (listAppPids().length) throw new Error('OpenCode stack did not stop.');
  }
  sleepSync(timeMs(1500));
}

function clearAuth(env, print) {
  const paths = getPaths(env);
  const roots = [path.join(paths.home, '.local', 'share', 'opencode'), path.join(paths.xdgData, 'opencode')];
  const seen = new Set();
  for (const root of roots) {
    const auth = path.join(root, 'auth.json');
    if (seen.has(auth)) continue;
    seen.add(auth);
    try {
      if (fs.statSync(auth).isFile()) {
        fs.rmSync(auth, { force: true });
        print(`  + removed ${auth}`);
      }
    } catch (_) {}
  }
  try {
    fs.mkdirSync(path.join(paths.xdgState, 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(paths.xdgState, 'opencode', 'warpkit-auth-reset'), '', {
      encoding: 'utf8',
      mode: 0o600,
    });
    print('  + queued an auth purge for the next engine start');
  } catch (_) {}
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

  // Headless / no terminal emulator: launch detached with output to a log.
  const logPath = path.join(getPaths(baseEnv).xdgState, 'opencode', 'warpkit-opencode-launch.log');
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const fd = fs.openSync(logPath, 'a', 0o600);
    const child = spawn(bin, [], { cwd, env: launchEnv, detached: true, stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    child.unref();
    if (child.pid) {
      return { ok: true, message: `OpenCode relaunched detached (output: ${logPath}).` };
    }
  } catch (e) {
    return { ok: false, error: `Launch failed: ${errMsg(e)}` };
  }
  return { ok: false, error: 'Launch failed: could not start OpenCode.' };
}

// ---------------------------------------------------------------------------
// Route / usage probing
// ---------------------------------------------------------------------------

function getTraceIp(useProxy, proxyUrl, env) {
  for (let i = 0; i < 3; i++) {
    const args = ['-sS', '--max-time', '8'];
    if (useProxy) args.push('-x', proxyUrl);
    args.push(TRACE_URL);
    const r = execCmd(curlName(env), args, { env, timeout: 12000 });
    if (r.ok) {
      let ip = null;
      for (const line of String(r.stdout || '').split(/\r?\n/)) {
        if (line.startsWith('ip=')) ip = line.slice(3).trim();
      }
      if (ip) return ip;
    }
    sleepSync(timeMs(700));
  }
  return null;
}

function probeUsage(useProxy, proxyUrl, probeBin, env) {
  if (!probeBin) return 'UNKNOWN';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `warpkit-probe-${process.pid}-`));
  try {
    for (const d of ['data', 'config', 'state', 'cache']) {
      fs.mkdirSync(path.join(root, d), { recursive: true });
    }
    const childEnv = { ...env };
    childEnv.XDG_DATA_HOME = path.join(root, 'data');
    childEnv.XDG_CONFIG_HOME = path.join(root, 'config');
    childEnv.XDG_STATE_HOME = path.join(root, 'state');
    childEnv.XDG_CACHE_HOME = path.join(root, 'cache');
    if (useProxy) {
      childEnv.HTTP_PROXY = proxyUrl;
      childEnv.HTTPS_PROXY = proxyUrl;
      childEnv.WARP_KIT_PROXY = proxyUrl;
      const merged = String(env.NO_PROXY || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .concat(['127.0.0.1', 'localhost', '::1']);
      childEnv.NO_PROXY = [...new Set(merged)].join(',');
    } else {
      for (const k of [
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'ALL_PROXY',
        'WARP_KIT_PROXY',
        'http_proxy',
        'https_proxy',
        'all_proxy',
      ]) {
        delete childEnv[k];
      }
    }
    const res = execCmd(
      probeBin,
      ['run', '--standalone', '--model', PROBE_MODEL, 'Reply with exactly FC_OK and nothing else.'],
      { env: childEnv, cwd: root, timeout: 90000, maxBuffer: MAX_OUTPUT * 8 },
    );
    if (res.missing || res.timedOut) return 'UNKNOWN';
    const raw = `${res.stdout || ''}\n${res.stderr || ''}`;
    const text = stripAnsi(raw);
    if (LIMIT_RE.test(text)) return 'LIMITED';
    if (res.ok && /^\s*FC_OK\s*$/m.test(text)) return 'FREE';
    return 'UNKNOWN';
  } catch (_) {
    return 'UNKNOWN';
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
  }
}

function confirmUsage(useProxy, proxyUrl, probeBin, env, step) {
  let successes = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const result = probeUsage(useProxy, proxyUrl, probeBin, env);
    if (result === 'UNKNOWN') {
      if (attempt < 3) {
        sleepSync(timeMs(2000));
        continue;
      }
      return null;
    }
    if (result === 'FREE') {
      successes++;
      if (successes >= 2) return true;
      continue;
    }
    step('still limited here...');
  }
  return false;
}

function getExitBucket(ip) {
  if (!ip) return '';
  if (String(ip).includes(':')) {
    const parts = String(ip).split(':');
    return parts.slice(0, 4).join(':') + '::/64';
  }
  return String(ip);
}

function badIpsPath(env) {
  return path.join(getPaths(env).xdgState, 'opencode', 'warpkit-bad-ips.json');
}

function readBadIps(env) {
  const map = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(badIpsPath(env), 'utf8'));
    if (raw && typeof raw === 'object') {
      const cutoff = Date.now() - 6 * 3600 * 1000;
      for (const [key, value] of Object.entries(raw)) {
        const ms = Number(value);
        if (Number.isFinite(ms) && ms > cutoff) map.set(key, ms);
      }
    }
  } catch (_) {}
  return map;
}

function saveBadIps(map, env) {
  try {
    const file = badIpsPath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(Object.fromEntries(map)), { encoding: 'utf8', mode: 0o600 });
  } catch (_) {}
}

function rotateOnce(away, useProxy, proxyUrl, env) {
  warpCall(['connect'], { env, timeout: 15000 });
  try { waitFreshTunnel(30, env); } catch (_) {}
  warpCall(['tunnel', 'rotate-keys'], { env, timeout: 40000 });
  warpCall(['disconnect'], { env, timeout: 15000 });
  sleepSync(timeMs(1500));
  warpCall(['connect'], { env, timeout: 15000 });
  try { waitFreshTunnel(30, env); } catch (_) {}
  const end = Date.now() + deadlineMs(75000);
  while (Date.now() < end) {
    const ip = getTraceIp(useProxy, proxyUrl, env);
    if (ip && ip !== away) return ip;
    sleepSync(timeMs(1500));
  }
  return null;
}

// ---------------------------------------------------------------------------
// Usage reset (in-place or full close-reset-reopen)
// ---------------------------------------------------------------------------

export function runUsageReset(opts = {}) {
  const env = opts.env || process.env;
  const noClose = Boolean(opts.noClose);
  const forceRotate = Boolean(opts.forceRotate);
  const useLocalProxy = Boolean(opts.useLocalProxy);
  const out = createOutput(opts.onLine);
  const logFile = path.join(os.tmpdir(), `warpkit-reset-${stampNow()}.log`);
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
    if (opts.proxy && /127\.0\.0\.1:(\d+)/.test(String(opts.proxy))) {
      warpPort = Number(String(opts.proxy).match(/127\.0\.0\.1:(\d+)/)[1]);
    }
    let proxyUrl = `http://127.0.0.1:${warpPort}`;

    print('WARP KIT - USAGE RESET (Linux)');
    print(`  mode=${mode} ${noClose ? 'in-place (OpenCode stays open)' : 'close-reset-reopen'}`);

    let failure = null;
    let success = false;
    let verified = false;
    let proxied = false;

    if (noClose) {
      step('keeping OpenCode open (NoClose): running subagents stay alive...');
      step('deferring the auth purge to the next natural restart (NoClose)...');
    } else {
      step('closing OpenCode...');
      stopAppStack(env);
      ok('OpenCode closed.');
      step('stopping the background engine so the fresh session starts clean...');
      stopAppStack(env);
      ok('background engine stopped.');
      if (mode !== 'KeysOnly') {
        step('clearing the stored auth identity so the next start reconnects fresh...');
        clearAuth(env, print);
      } else {
        step('keeping the stored identity (KeysOnly)...');
      }
    }

    step('waiting for the WARP daemon...');
    const cliPath = commandPath(warpCliName(env), env);
    let daemonReady = false;
    if (cliPath) {
      daemonReady = waitDaemon(30, env);
      if (!daemonReady) {
        step('WARP daemon not ready; continuing without route rotation');
        if (!failure) failure = 'WARP daemon did not become ready.';
      }
    } else {
      step('WARP CLI not found; continuing without route rotation');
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
          const r = execCmd(
            curlName(env),
            ['-sS', '--max-time', '5', '-x', proxyUrl, TRACE_URL],
            { env, timeout: 8000 },
          );
          if (r.ok && String(r.stdout || '').includes('ip=')) {
            listening = true;
            break;
          }
          sleepSync(timeMs(800));
        }
        if (listening) ok('local proxy is listening.');
        else bad('local proxy did not answer; staying on the tunnel.');
      } catch (e) {
        bad(`proxy mode failed: ${errMsg(e)}`);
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
      } else {
        step('WARP is in tunnel mode; routing directly through the WARP tunnel.');
      }
    }

    const probeBin = findOpencode(env);
    if (!probeBin) step('opencode CLI not found; usage probe cannot run.');

    const before = getTraceIp(useProxy, proxyUrl, env);
    if (!before) step('could not read a baseline route IP');

    step('checking whether the limit is still counted here...');
    const current = confirmUsage(useProxy, proxyUrl, probeBin, env, step);
    if (current === true) {
      if (forceRotate) {
        step('the limit was just hit, so a free probe is not trusted; rotating anyway...');
      } else {
        success = true;
        verified = true;
        ok('free usage still works here, so nothing changes.');
      }
    } else if (current === false) {
      step('the limit is counted here; resetting it on a fresh route...');
    } else {
      step('could not check the limit; resetting on a fresh route anyway...');
    }

    if (!verified && cliPath && daemonReady) {
      try {
        warpCall(['connect'], { env, timeout: 15000 });
        let unknownStreak = 0;
        const maxRotations = noClose ? 3 : 20;
        const badIps = readBadIps(env);
        if (badIps.size) step(`remembering ${badIps.size} recently limited exit(s).`);
        let currentBefore = before;

        for (let attempt = 1; attempt <= maxRotations && !verified; attempt++) {
          print('');
          step(`rotating the local proxy route (attempt ${attempt} of ${maxRotations})...`);
          let after = null;
          try {
            after = rotateOnce(currentBefore, useProxy, proxyUrl, env);
          } catch (e) {
            failure = errMsg(e);
          }
          if (!after) {
            step('the WARP route did not come up in time.');
            sleepSync(timeMs(Math.min(2 + attempt, 6) * 1000));
            continue;
          }
          if (currentBefore && after === currentBefore) {
            step('route did not change; trying another cycle...');
            currentBefore = after;
            sleepSync(timeMs(Math.min(2 + attempt, 6) * 1000));
            continue;
          }
          if (currentBefore) step(`exit changed: ${currentBefore} -> ${after}`);
          const bucket = getExitBucket(after);
          if (bucket && badIps.has(bucket)) {
            step(`this exit range was limited recently (${bucket}); rotating again...`);
            currentBefore = after;
            continue;
          }

          failure = null;
          proxied = true;
          currentBefore = after;
          print('');
          step('confirming the limit is gone...');
          const result = confirmUsage(useProxy, proxyUrl, probeBin, env, step);
          if (result === true) {
            success = true;
            verified = true;
            ok('free usage works again.');
            if (bucket && badIps.has(bucket)) {
              badIps.delete(bucket);
              saveBadIps(badIps, env);
            }
            break;
          }
          if (result === null) {
            unknownStreak++;
            if (unknownStreak >= 3) {
              success = true;
              ok('could not verify; keeping the fresh route.');
              break;
            }
            step('could not verify; rotating again...');
            continue;
          }
          unknownStreak = 0;
          failure = 'the limit was still counted after this route.';
          if (bucket) {
            badIps.set(bucket, Date.now());
            saveBadIps(badIps, env);
          }
        }
      } catch (e) {
        failure = errMsg(e);
        bad(failure);
      }
    }

    const resetMarker = path.join(paths.xdgState, 'opencode', 'warpkit-usage-reset');
    if (probeBin && !success) {
      try {
        fs.mkdirSync(path.dirname(resetMarker), { recursive: true });
        fs.writeFileSync(resetMarker, String(Date.now()), { encoding: 'utf8', mode: 0o600 });
      } catch (_) {}
      if (failure) bad(failure);
      if (noClose) {
        print(' The limit could not be reset in place. OpenCode stays open (subagents alive);');
        print(' the plugin escalates to the full close-reset-reopen only if needed.');
      } else {
        print(' The limit could not be reset. OpenCode restarts anyway; the interrupted prompt stays');
        print(' stopped so it cannot loop, and the next automatic reset waits before trying again.');
      }
      print(' If every exit was limited, the quota is shared server-side: wait for the daily reset');
      print(' (often UTC midnight) or switch to another network.');
    } else {
      try { fs.rmSync(resetMarker, { force: true }); } catch (_) {}
    }

    if (success && failure) bad(failure);
    if (success) ok('done. back to vibecoding.');
    print('');

    // Route env for the relaunched engine. In proxy mode the app only uses
    // WARP when it inherits the local proxy env; in tunnel mode env proxies
    // must be unset so traffic goes through the tunnel.
    const launchEnv = { ...env };
    if (useProxy) {
      step('pointing OpenCode at the fresh route...');
      launchEnv.HTTPS_PROXY = proxyUrl;
      launchEnv.HTTP_PROXY = proxyUrl;
      launchEnv.WARP_KIT_PROXY = proxyUrl;
      const merged = String(env.NO_PROXY || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .concat(['127.0.0.1', 'localhost', '::1']);
      launchEnv.NO_PROXY = [...new Set(merged)].join(',');
      print(' (the local proxy stays connected; the next reset picks a fresh route.)');
    } else {
      for (const k of [
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'ALL_PROXY',
        'WARP_KIT_PROXY',
        'http_proxy',
        'https_proxy',
        'all_proxy',
      ]) {
        delete launchEnv[k];
      }
      if (proxied) {
        print(' (WARP tunnel stays on with fresh keys: all traffic exits via the new Cloudflare route.)');
      }
    }

    let launchFailed = false;
    if (noClose) {
      step('keeping OpenCode open (NoClose): no final sweep, no relaunch; subagents were not closed.');
    } else {
      step('final sweep for processes spawned during the route change...');
      try {
        stopAppStack(env);
      } catch (e) {
        bad(errMsg(e));
        launchFailed = true;
      }
      if (!launchFailed) {
        step('detaching OpenCode from the terminal...');
        const launch = launchOpenCode(launchEnv, env);
        if (launch.ok) ok(launch.message);
        else {
          launchFailed = true;
          bad(launch.error);
        }
      }
    }

    print('');
    print('================================================================');
    print(' Finished. Check the messages above.');
    print('================================================================');

    finalCode = !launchFailed && !failure && probeBin && success ? 0 : 1;
    print(`log: ${logFile}`);
    return { ok: finalCode === 0, code: finalCode, text: out.text(), logFile };
  } catch (e) {
    bad(errMsg(e));
    print(`log: ${logFile}`);
    return { ok: false, code: 1, text: out.text(), logFile };
  }
}

// CLI command wrappers: acquire release the shared reset lock.
export function runRotateCommand(opts = {}) {
  const env = opts.env || process.env;
  let mode;
  try {
    mode = modeArg(opts.mode);
  } catch (e) {
    return { ok: false, code: 2, text: `warpkit: ${errMsg(e)}` };
  }
  autoLog(`child: started pid=${process.pid} forceRotate=true`, env);
  if (!acquireLock('inplace', env)) {
    autoLog('child: refused, another reset is running', env);
    return { ok: false, code: 3, text: 'A WARP reset is already running; ignoring this request.' };
  }
  try {
    const result = runUsageReset({
      mode,
      noClose: true,
      forceRotate: true,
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
  autoLog(`launcher: start mode=${mode} forceRotate=true`, env);
  if (!preemptInPlaceLock(env)) {
    autoLog('refused: another reset is running', env);
    return { ok: false, code: 3, text: 'A WARP reset is already running; ignoring this request.' };
  }
  if (!acquireLock('full', env)) {
    autoLog('refused: another reset is running', env);
    return { ok: false, code: 3, text: 'A WARP reset is already running; ignoring this request.' };
  }
  try {
    const result = runUsageReset({
      mode,
      noClose: false,
      forceRotate: true,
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
