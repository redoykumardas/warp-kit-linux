// Linux status / dry-run / apply / restore for the WARP reset utility.
//
// Apply mirrors the original reset flow:
//   preflight -> backup -> stop stack -> wipe auth (and conf unless KeysOnly)
//   -> start daemon -> reset identity (Full/IdentityOnly) + rotate keys
//   -> configure local proxy mode -> start/connect -> verify; restore on error.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { atomicCopyFileSync, atomicWriteFileSync } from './fs-safe.mjs';

import {
  DEFAULT_PROXY,
  appendLogLine,
  commandPath,
  createOutput,
  detectWarpProxyPort,
  errorSummary,
  errMsg,
  execCmd,
  getPaths,
  modeArg,
  redact,
  resolveProxy,
  restoreIdArg,
  resultText,
  serviceActive,
  sleepSync,
  systemctlName,
  timeMs,
  waitDaemon,
  warpCall,
  warpCliName,
  warpStatusJson,
} from './warp-linux-common.mjs';

const sha256FileSync = (file) =>
  createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const stampNow = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const newId = () => randomBytes(4).toString('hex');

function makeLogger(out, logFile) {
  const write = (level, step, message) => {
    const line = `[${new Date().toISOString()}] [${level}] [${step}] ${redact(String(message))}`;
    out.emit(line);
    appendLogLine(logFile, line);
  };
  return {
    info: (step, message) => write('INFO', step, message),
    warn: (step, message) => write('WARN', step, message),
    error: (step, message) => write('ERROR', step, message),
  };
}

function walkNamedFiles(root, leafName, acc = []) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (_) {
    return acc;
  }
  for (const ent of entries) {
    const full = path.join(root, String(ent.name));
    if (ent.isDirectory()) walkNamedFiles(full, leafName, acc);
    else if (ent.isFile() && String(ent.name) === leafName) acc.push(full);
  }
  return acc;
}

function backupTargets(paths) {
  const targets = [];
  const stateDir = paths.warpStateDir;
  for (const name of ['conf.json', 'settings.json', 'warp.db', 'warp.db-wal', 'warp.db-shm']) {
    const p = path.join(stateDir, name);
    try {
      if (fs.statSync(p).isFile()) targets.push(p);
    } catch (_) {}
  }
  for (const p of walkNamedFiles(stateDir, 'auth.json')) targets.push(p);
  const legacy = path.join(stateDir, 'auth.json');
  try {
    if (fs.statSync(legacy).isFile()) targets.push(legacy);
  } catch (_) {}
  return [...new Set(targets)];
}

function isWritablePath(target) {
  if (!target) return false;
  try {
    if (!fs.existsSync(target)) {
      const parent = path.dirname(target);
      if (!parent || parent === target) return false;
      return isWritablePath(parent);
    }
    const st = fs.statSync(target);
    if (!st.isDirectory()) return false;
    const probe = path.join(target, `.warpreset-probe-${randomBytes(6).toString('hex')}.tmp`);
    const fd = fs.openSync(probe, 'wx', 0o600);
    fs.closeSync(fd);
    try { fs.unlinkSync(probe); } catch (_) {}
    return true;
  } catch (_) {
    return false;
  }
}

function isRoot() {
  return typeof process.getuid !== 'function' || process.getuid() === 0;
}

function serviceUnitLoaded(env) {
  const res = execCmd(systemctlName(env), ['show', 'warp-svc', '--property=LoadState', '--value'], {
    timeout: 5000,
    env,
  });
  if (res.missing) return { ok: false, reason: 'systemctl was not found on PATH.' };
  const text = resultText(res).trim().toLowerCase();
  if (text.includes('not-found')) {
    return { ok: false, reason: 'Service warp-svc was not found. Install Cloudflare WARP (cloudflare-mesh) first.' };
  }
  return { ok: true, reason: '' };
}

function assertWarpOk(res, label) {
  if (res.missing || res.timedOut) {
    throw new Error(`${label} failed: ${errorSummary(res, label)}`);
  }
  const text = resultText(res);
  if (!res.ok) {
    throw new Error(`${label} failed (exit ${res.code == null ? '?' : res.code}): ${text || 'no output'}`);
  }
  if (/^error:|Unable to connect to the CloudflareWARP daemon|FailedToConnectToDaemon/im.test(text)) {
    throw new Error(`${label} failed: ${text}`);
  }
  return text;
}

export function runStatus(opts = {}) {
  const env = opts.env || process.env;
  const out = [];
  let ok = true;
  const push = (line) => out.push(String(line));

  push('--- warp-cli status ---');
  let r = warpCall(['status'], { env, timeout: 15000 });
  if (r.missing) {
    ok = false;
    push(errorSummary(r, 'warp-cli status'));
  } else {
    const text = resultText(r);
    if (!r.ok || !text || /Unable to connect|FailedToConnectToDaemon/i.test(text)) ok = false;
    push(text || `(no output, exit ${r.code == null ? '?' : r.code})`);
  }

  push('--- warp-cli registration show ---');
  r = warpCall(['registration', 'show'], { env, timeout: 15000 });
  if (r.missing) {
    ok = false;
    push(errorSummary(r, 'warp-cli registration show'));
  } else {
    const text = resultText(r);
    if (!r.ok || !text || /Unable to connect|FailedToConnectToDaemon/i.test(text)) ok = false;
    push(text || `(no output, exit ${r.code == null ? '?' : r.code})`);
  }

  push('--- service state ---');
  const active = execCmd(systemctlName(env), ['is-active', 'warp-svc'], { env, timeout: 5000 });
  const enabled = execCmd(systemctlName(env), ['is-enabled', 'warp-svc'], { env, timeout: 5000 });
  if (active.missing) {
    push('systemctl was not found on PATH.');
  } else {
    const a = resultText(active) || (active.ok ? 'active' : 'inactive');
    const e = enabled.missing ? 'unknown' : resultText(enabled) || (enabled.ok ? 'enabled' : 'disabled');
    push(`warp-svc: ${a.split(/\r?\n/)[0]} (${e.split(/\r?\n/)[0]})`);
  }

  return { ok, text: redact(out.join('\n')) };
}

export function runDry(opts = {}) {
  const env = opts.env || process.env;
  const mode = modeArg(opts.mode);
  const proxy = resolveProxy(opts.proxy, env);
  const paths = getPaths(env);
  const cli = commandPath(warpCliName(env), env);
  const svc = serviceActive(env);
  const root = isRoot();
  const lines = [];
  const p = (s) => lines.push(String(s));

  p('WARP KIT - Linux reset dry run');
  p(`  Mode: ${mode}`);
  p(`  Proxy: ${proxy.display} (local proxy port ${proxy.port})`);
  p(`  warp-cli: ${cli || 'NOT FOUND on PATH'}`);
  p(`  service warp-svc: ${svc.known ? (svc.active ? 'active' : `inactive (${svc.text})`) : 'systemctl not found'}`);
  p(`  root: ${root ? 'yes' : 'no'}`);
  p(`  state dir: ${paths.warpStateDir}`);
  p(`  backup target: ${paths.backupsDir}`);
  p('');
  p('Plan (dry-run, nothing is changed):');
  if (!root) p('  WOULD require root when applying a reset (sudo -n / pkexec / manual sudo).');
  if (!cli) p('  WOULD require warp-cli on PATH (install cloudflare-mesh or cloudflare-warp).');
  if (!svc.known) p('  WOULD require systemd and the warp-svc service.');
  p(`  WOULD create a backup of WARP state under ${paths.backupsDir}`);
  p('  WOULD disconnect WARP and stop warp-svc.');
  p(`  WOULD delete auth.json files under ${paths.warpStateDir}`);
  if (mode !== 'KeysOnly') p(`  WOULD delete ${path.join(paths.warpStateDir, 'conf.json')}`);
  if (mode === 'Full' || mode === 'IdentityOnly') {
    p('  WOULD run: warp-cli --accept-tos registration delete');
    p('  WOULD run: warp-cli --accept-tos registration new');
    p('  WOULD run: warp-cli --accept-tos registration show');
  }
  p('  WOULD run: warp-cli --accept-tos tunnel rotate-keys');
  p(`  WOULD run: warp-cli --accept-tos proxy port ${proxy.port}`);
  p('  WOULD run: warp-cli --accept-tos mode proxy');
  p('  WOULD start warp-svc, wait for the daemon, then warp-cli --accept-tos connect');
  p('  WOULD verify service, status, registration, proxy mode and changed conf/auth material.');
  p('');
  p('  Dry run only. Nothing was changed.');

  return { ok: true, code: 0, text: redact(lines.join('\n')) };
}

function writeManifest(backup, manifest) {
  // Manifest updates are part of the backup/restore contract: propagate
  // failures instead of silently leaving a stale or partial manifest.
  atomicWriteFileSync(backup.manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });
}

function createBackup({ env, paths, log }) {
  const id = newId();
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15).replace('T', '-');
  const dir = path.join(paths.backupsDir, `${stamp}-${id}`);
  log.info('Create-WarpBackup', `Creating backup at ${dir}`);
  fs.mkdirSync(paths.backupsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { recursive: false, mode: 0o700 });
  const manifestPath = path.join(dir, 'manifest.json');
  const svc = serviceActive(env);
  const manifest = {
    version: '1.0-linux',
    id,
    created: new Date().toISOString(),
    status: 'in_progress',
    serviceName: 'warp-svc',
    serviceActive: svc.known ? svc.active : null,
    serviceRunning: Boolean(svc.active),
    files: [],
  };
  const backup = { id, dir, manifest, manifestPath, files: manifest.files };
  // Record in_progress up front so a crash mid-copy leaves an identifiable
  // aborted backup that selection/validation will refuse.
  writeManifest(backup, manifest);
  try {
    for (const src of backupTargets(paths)) {
      let dest = path.join(dir, path.basename(src));
      let n = 1;
      while (fs.existsSync(dest)) {
        dest = path.join(dir, `${n}-${path.basename(src)}`);
        n++;
      }
      atomicCopyFileSync(src, dest, { mode: 0o600 });
      const hash = sha256FileSync(dest);
      manifest.files.push({ source: src, backup: dest, sha256: hash });
      log.info('Create-WarpBackup', `Backed up ${src}`);
    }
    try { fs.chmodSync(dir, 0o700); } catch (_) {}
    log.info('Create-WarpBackup', `Backup staged at ${dir}`);
    return backup;
  } catch (e) {
    manifest.status = 'failed';
    manifest.failed = new Date().toISOString();
    manifest.error = errMsg(e);
    try { writeManifest(backup, manifest); } catch (_) {}
    throw e;
  }
}

const SAFE_SOURCE_LEAVES = new Set(['conf.json', 'settings.json', 'warp.db', 'warp.db-wal', 'warp.db-shm', 'auth.json']);

function isPathInside(root, candidate) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function validateBackupManifest(dir, manifest, opts = {}) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`manifest.json is invalid in ${dir}`);
  }
  if (!manifest.id || typeof manifest.id !== 'string') {
    throw new Error(`manifest.json is missing id in ${dir}`);
  }
  const allowedStatuses = opts.allowedStatuses || ['completed'];
  if (!allowedStatuses.includes(manifest.status)) {
    throw new Error(`backup in ${dir} has status '${manifest.status || 'missing'}' (expected ${allowedStatuses.join('/')})`);
  }
  if (!Array.isArray(manifest.files)) throw new Error(`manifest.json has no files list in ${dir}`);
  const seen = new Set();
  const validated = [];
  for (const f of manifest.files) {
    if (!f || typeof f !== 'object') throw new Error(`manifest.json has a malformed file entry in ${dir}`);
    const source = String(f.source || '');
    const from = String(f.backup || '');
    if (!source || !from) throw new Error(`manifest.json has an incomplete file entry in ${dir}`);
    if (!path.isAbsolute(source)) throw new Error(`manifest source must be absolute: ${source}`);
    const resolvedSource = path.resolve(source);
    const leaf = path.basename(resolvedSource);
    if (!SAFE_SOURCE_LEAVES.has(leaf)) throw new Error(`backup source is not a WARP state file: ${source}`);
    if (seen.has(resolvedSource)) throw new Error(`duplicate backup source: ${source}`);
    seen.add(resolvedSource);
    const resolvedFrom = path.resolve(path.isAbsolute(from) ? from : path.join(dir, from));
    if (!isPathInside(dir, resolvedFrom) || path.basename(resolvedFrom) === 'manifest.json') {
      throw new Error(`backup file escapes backup directory: ${from}`);
    }
    let st;
    try { st = fs.lstatSync(resolvedFrom); } catch (_) { throw new Error(`Backup file missing: ${from}`); }
    if (!st.isFile() || st.isSymbolicLink()) throw new Error(`Backup file is not a regular file: ${from}`);
    const expected = String(f.sha256 || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error(`Backup hash missing/invalid for ${source}`);
    const actual = sha256FileSync(resolvedFrom).toLowerCase();
    if (actual !== expected) throw new Error(`Backup hash mismatch for ${source}`);
    validated.push({ source: resolvedSource, backup: resolvedFrom, sha256: expected });
  }
  return { id: manifest.id, status: manifest.status, files: validated };
}

function backupSourceAllowed(paths, source) {
  return isPathInside(paths.warpStateDir, source);
}

function stopServiceStrict(env, log) {
  log.info('Restore-WarpBackup', 'Stopping warp-svc before restore');
  const stop = execCmd(systemctlName(env), ['stop', 'warp-svc'], { env, timeout: 30000 });
  if (stop.missing) throw new Error(errorSummary(stop, 'systemctl stop warp-svc'));
  if (!stop.ok) {
    throw new Error(`systemctl stop warp-svc failed (exit ${stop.code == null ? '?' : stop.code}): ${resultText(stop) || 'no output'}; aborting restore before touching files`);
  }
  sleepSync(timeMs(300));
  for (let i = 0; i < 20; i++) {
    const svc = serviceActive(env);
    if (!svc.known || !svc.active) break;
    sleepSync(timeMs(300));
  }
  const svc = serviceActive(env);
  if (svc.known && svc.active) {
    throw new Error('warp-svc is still active after stop; aborting restore before touching files');
  }
}

function restoreFromBackup(backup, { env, paths, log, requireStatus = true } = {}) {
  const manifest = backup.manifest || {};
  const allowedStatuses = requireStatus ? ['completed', 'restored'] : ['in_progress', 'failed', 'completed', 'restored'];
  const validated = validateBackupManifest(backup.dir, manifest, { allowedStatuses });
  for (const f of validated.files) {
    if (!backupSourceAllowed(paths, f.source)) {
      throw new Error(`Backup source escapes the WARP state directory: ${f.source}`);
    }
  }

  // Validate all destination parents before stopping the service or creating
  // any staging files.
  for (const f of validated.files) {
    const parent = path.dirname(f.source);
    let st;
    try { st = fs.lstatSync(parent); } catch (_) { throw new Error(`Restore destination directory is missing: ${parent}`); }
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`Restore destination directory is unsafe: ${parent}`);
    try {
      const targetSt = fs.lstatSync(f.source);
      if (!targetSt.isFile() || targetSt.isSymbolicLink()) {
        throw new Error(`Restore target is not a regular file: ${f.source}`);
      }
    } catch (e) {
      if (e && e.code !== 'ENOENT') throw e;
    }
  }

  stopServiceStrict(env, log);

  const nonce = `${process.pid}-${randomBytes(6).toString('hex')}`;
  const staged = [];
  try {
    // Stage every validated copy and snapshot every previous live file before
    // any live target is replaced.
    for (const f of validated.files) {
      const tmpStage = `${f.source}.warpkit-restore-${nonce}.tmp`;
      atomicCopyFileSync(f.backup, tmpStage, { mode: 0o600 });
      if (sha256FileSync(tmpStage).toLowerCase() !== f.sha256) {
        throw new Error(`staged copy hash mismatch for ${f.source}`);
      }
      let live = null;
      try {
        const st = fs.lstatSync(f.source);
        if (!st.isFile() || st.isSymbolicLink()) throw new Error(`restore target changed to non-regular file: ${f.source}`);
        const tmpRollback = `${f.source}.warpkit-rollback-${nonce}.tmp`;
        atomicCopyFileSync(f.source, tmpRollback, { mode: 0o600 });
        live = tmpRollback;
      } catch (e) {
        if (e && e.code !== 'ENOENT') {
          try { fs.unlinkSync(tmpStage); } catch (_) {}
          throw e;
        }
      }
      staged.push({ f, tmpStage, live, installed: false });
    }

    const fsyncParents = new Set();
    try {
      for (const item of staged) {
        fs.renameSync(item.tmpStage, item.f.source);
        item.installed = true;
        fsyncParents.add(path.dirname(item.f.source));
      }
      for (const dir of fsyncParents) {
        try {
          const fd = fs.openSync(dir, 'r');
          try { fs.fsyncSync(fd); } catch (_) {}
          fs.closeSync(fd);
        } catch (_) {}
      }
    } catch (e) {
      // Roll back any file already switched, newest first.
      for (const item of [...staged].reverse()) {
        if (!item.installed) continue;
        try {
          if (item.live) {
            fs.renameSync(item.live, item.f.source);
            item.live = null;
          } else {
            fs.rmSync(item.f.source, { force: true });
          }
        } catch (_) {}
      }
      throw new Error(`restore swap failed and was rolled back: ${errMsg(e)}`);
    }

    const rollbackFiles = () => {
      for (const item of staged) {
        try {
          if (item.live) {
            fs.renameSync(item.live, item.f.source);
            item.live = null;
          } else {
            fs.rmSync(item.f.source, { force: true });
          }
        } catch (_) {}
      }
    };

    if (manifest.serviceRunning) {
      log.info('Restore-WarpBackup', 'Starting warp-svc after restore');
      const start = execCmd(systemctlName(env), ['start', 'warp-svc'], { env, timeout: 30000 });
      if (start.missing || !start.ok) {
        rollbackFiles();
        throw new Error(`systemctl start warp-svc failed (files rolled back): ${errorSummary(start, 'systemctl start warp-svc')}`);
      }
    } else {
      log.info('Restore-WarpBackup', 'Backup recorded the service as stopped; leaving it stopped.');
    }

    for (const item of staged) {
      try { if (item.tmpStage) fs.unlinkSync(item.tmpStage); } catch (_) {}
      try { if (item.live) fs.unlinkSync(item.live); } catch (_) {}
      log.info('Restore-WarpBackup', `Restored ${item.f.source}`);
    }
    log.info('Restore-WarpBackup', `Restore completed from ${backup.dir}`);
  } catch (e) {
    for (const item of staged) {
      try { if (item.tmpStage) fs.unlinkSync(item.tmpStage); } catch (_) {}
      try { if (item.live) fs.unlinkSync(item.live); } catch (_) {}
    }
    throw e;
  }
}

function listBackupDirs(paths) {
  try {
    return fs
      .readdirSync(paths.backupsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse();
  } catch (_) {
    return [];
  }
}

function loadBackup(paths, name, opts) {
  const dir = path.join(paths.backupsDir, name);
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`Backup entry is not a directory: ${dir}`);
  const manifestPath = path.join(dir, 'manifest.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    throw new Error(`manifest.json is invalid or missing in ${dir}: ${errMsg(e)}`);
  }
  validateBackupManifest(dir, manifest, opts);
  return { id: String(manifest.id), dir, manifest, manifestPath };
}

function selectBackup(paths, restoreId) {
  if (!fs.existsSync(paths.backupsDir)) {
    throw new Error(`No backups found under ${paths.backupsDir}`);
  }
  const names = listBackupDirs(paths);
  if (restoreId.toLowerCase() === 'last') {
    // Select the newest backup that is complete, valid, and hash-verified.
    for (const name of names) {
      try {
        return loadBackup(paths, name, { allowedStatuses: ['completed'] });
      } catch (_) {}
    }
    throw new Error(`No valid completed backup was found under ${paths.backupsDir}`);
  }
  let selected = names.find((name) => name.toLowerCase().endsWith(`-${restoreId.toLowerCase()}`)) || null;
  if (!selected) {
    for (const name of names) {
      try {
        const mf = path.join(paths.backupsDir, name, 'manifest.json');
        const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
        if (String(m.id) === restoreId) {
          selected = name;
          break;
        }
      } catch (_) {}
    }
  }
  if (!selected) throw new Error(`Backup '${restoreId}' was not found under ${paths.backupsDir}`);
  return loadBackup(paths, selected, { allowedStatuses: ['completed', 'restored'] });
}

function verifyReset({ backup, env, log }) {
  const checks = {};
  const svc = serviceActive(env);
  checks.ServiceRunning = Boolean(svc.known && svc.active);
  checks.ProcessAlive = checks.ServiceRunning;

  try {
    assertWarpOk(warpCall(['status'], { env, timeout: 15000 }), 'warp-cli status');
    checks.Status = true;
  } catch (_) {
    checks.Status = false;
  }
  try {
    assertWarpOk(warpCall(['registration', 'show'], { env, timeout: 15000 }), 'registration show');
    checks.Registration = true;
  } catch (_) {
    checks.Registration = false;
  }

  const port = detectWarpProxyPort(env);
  checks.ProxyEffective = Boolean(port);
  checks.ProxyPort = port || null;

  let changed = false;
  let compared = 0;
  for (const f of backup.files || []) {
    const leaf = path.basename(String(f.source));
    if (leaf !== 'conf.json' && leaf !== 'auth.json' && !/^warp\.db(?:\..*)?$/.test(leaf)) continue;
    compared++;
    let exists = false;
    try {
      exists = fs.statSync(f.source).isFile();
      if (exists && sha256FileSync(f.source).toLowerCase() !== String(f.sha256).toLowerCase()) {
        changed = true;
      }
    } catch (_) {
      // A missing/unreadable store counts as changed.
      changed = true;
    }
    if (!exists) changed = true;
  }
  if (compared === 0) changed = true;
  checks.MaterialChanged = changed;

  for (const key of Object.keys(checks)) {
    log.info('Verify-WarpReset', `${key} = ${checks[key]}`);
  }
  return Object.values(checks).every(Boolean);
}

export function runApplySync(opts = {}) {
  const env = opts.env || process.env;
  const out = createOutput(opts.onLine);
  const paths = getPaths(env);
  const logFile = path.join(paths.logsDir, `warp-reset-${stampNow()}.log`);
  const log = makeLogger(out, logFile);
  let backup = null;
  let preflightDone = false;
  let mode;
  let proxy;

  try {
    mode = modeArg(opts.mode);
    proxy = resolveProxy(opts.proxy, env);
  } catch (e) {
    return { ok: false, code: 2, text: out.text() || `warpkit: ${errMsg(e)}` };
  }

  try {
    // Preflight (mirrors Test-WarpPreflight).
    const root = isRoot();
    if (opts.requireRoot && !root) {
      throw new Error('root rights are required when applying a WARP reset.');
    }
    if (!commandPath(warpCliName(env), env)) {
      throw new Error('warp-cli was not found on PATH. Install Cloudflare WARP (cloudflare-mesh) first.');
    }
    const unit = serviceUnitLoaded(env);
    if (!unit.ok) throw new Error(unit.reason);
    if (!isWritablePath(paths.warpStateDir)) throw new Error(`Path is not writable: ${paths.warpStateDir}`);
    if (!isWritablePath(paths.systemRoot)) throw new Error(`Path is not writable: ${paths.systemRoot}`);
    preflightDone = true;

    backup = createBackup({ env, paths, log });

    // Stop warp-svc
    log.info('Stop-WarpService', 'disconnecting WARP and stopping warp-svc');
    const disc = warpCall(['disconnect'], { env, timeout: 15000 });
    if (disc.missing || disc.timedOut) throw new Error(`warp-cli disconnect failed: ${errorSummary(disc, 'disconnect')}`);
    const stop = execCmd(systemctlName(env), ['stop', 'warp-svc'], { env, timeout: 30000 });
    if (stop.missing || !stop.ok) {
      throw new Error(`systemctl stop warp-svc failed: ${errorSummary(stop, 'systemctl stop warp-svc')}`);
    }
    for (let i = 0; i < 20; i++) {
      const svc = serviceActive(env);
      if (svc.known && !svc.active) break;
      sleepSync(timeMs(300));
    }
    const stoppedSvc = serviceActive(env);
    if (stoppedSvc.known && stoppedSvc.active) throw new Error('warp-svc is still active after stop.');
    log.info('Stop-WarpService', 'WARP stack stopped.');

    // Remove WARP auth material
    const targets = [];
    for (const p of walkNamedFiles(paths.warpStateDir, 'auth.json')) targets.push(p);
    const legacyAuth = path.join(paths.warpStateDir, 'auth.json');
    try {
      if (fs.statSync(legacyAuth).isFile()) targets.push(legacyAuth);
    } catch (_) {}
    if (mode !== 'KeysOnly') {
      const conf = path.join(paths.warpStateDir, 'conf.json');
      if (fs.existsSync(conf)) targets.push(conf);
    }
    for (const target of [...new Set(targets)]) {
      try {
        fs.rmSync(target, { force: true });
        log.info('Remove-WarpAuth', `Deleted ${target}`);
      } catch (e) {
        throw new Error(`Could not delete ${target}: ${errMsg(e)}`);
      }
    }

    // Start warp-svc only
    log.info('Start-WarpService', 'starting warp-svc');
    const start = execCmd(systemctlName(env), ['start', 'warp-svc'], { env, timeout: 30000 });
    if (start.missing || !start.ok) {
      throw new Error(`systemctl start warp-svc failed: ${errorSummary(start, 'systemctl start warp-svc')}`);
    }
    log.info('wait for warp-cli daemon', 'waiting up to 30s for warp-cli status to answer');
    if (!waitDaemon(30, env)) throw new Error('WARP daemon did not become ready within 30 seconds.');

    // Reset WARP identity
    if (mode === 'Full' || mode === 'IdentityOnly') {
      log.info('registration delete', 'clearing the old daemon registration');
      try {
        const del = warpCall(['registration', 'delete'], { env, timeout: 30000 });
        if (del.missing || del.timedOut) throw new Error(errorSummary(del, 'registration delete'));
      } catch (e) {
        log.warn('Reset-WarpIdentity', `registration delete failed; continuing with registration new: ${errMsg(e)}`);
      }
      log.info('registration new', 'requesting a fresh WARP registration');
      assertWarpOk(warpCall(['registration', 'new'], { env, timeout: 60000 }), 'warp-cli registration new');
      log.info('registration show', 'reading the new registration');
      assertWarpOk(warpCall(['registration', 'show'], { env, timeout: 30000 }), 'warp-cli registration show');
    }
    log.info('tunnel rotate-keys', 'rotating tunnel keys');
    assertWarpOk(warpCall(['tunnel', 'rotate-keys'], { env, timeout: 40000 }), 'warp-cli tunnel rotate-keys');

    // Configure local proxy mode
    log.info('warp-cli proxy port', `setting proxy port ${proxy.port}`);
    assertWarpOk(warpCall(['proxy', 'port', String(proxy.port)], { env, timeout: 15000 }), 'warp-cli proxy port');
    log.info('warp-cli mode proxy', 'setting mode proxy');
    assertWarpOk(warpCall(['mode', 'proxy'], { env, timeout: 15000 }), 'warp-cli mode proxy');
    log.info('Configure-WarpProxy', `Proxy configured: ${proxy.display}`);

    // Connect through WARP
    log.info('warp-cli connect', 'connecting WARP');
    assertWarpOk(warpCall(['connect'], { env, timeout: 30000 }), 'warp-cli connect');

    log.info('Verify-WarpReset', 'verifying reset');
    const verified = verifyReset({ backup, env, log });
    if (!verified) throw new Error('Verification failed.');

    backup.manifest.status = 'completed';
    backup.manifest.completed = new Date().toISOString();
    writeManifest(backup, backup.manifest);
    out.emit(`Backup: ${backup.dir}`);
    return { ok: true, code: 0, text: out.text(), backup: backup.dir };
  } catch (e) {
    log.error('WarpReset', errMsg(e));
    let code = preflightDone ? 1 : 2;
    if (backup) {
      try {
        log.info('WarpReset', 'reset failed; restoring backup');
        restoreFromBackup(backup, { env, paths, log, requireStatus: false });
        backup.manifest.status = 'restored';
        backup.manifest.restored = new Date().toISOString();
        writeManifest(backup, backup.manifest);
      } catch (e2) {
        log.error('Restore-WarpBackup', `restore failed: ${errMsg(e2)}`);
        code = 3;
      }
    }
    return { ok: false, code, text: out.text() };
  }
}

export function runRestoreSync(opts = {}) {
  const env = opts.env || process.env;
  const out = createOutput(opts.onLine);
  const paths = getPaths(env);
  const logFile = path.join(paths.logsDir, `warpkit-warp-restore-${stampNow()}.log`);
  const log = makeLogger(out, logFile);
  let restoreId;
  try {
    restoreId = restoreIdArg(opts.restoreId);
  } catch (e) {
    return { ok: false, code: 2, text: `warpkit: ${errMsg(e)}` };
  }
  try {
    if (opts.requireRoot && !isRoot()) throw new Error('root rights are required for restore.');
    if (!commandPath(systemctlName(env), env)) {
      throw new Error('systemctl was not found on PATH.');
    }
    const backup = selectBackup(paths, restoreId);
    log.info('Restore-WarpBackup', `Restoring backup ${backup.id}`);
    restoreFromBackup(backup, { env, paths, log, requireStatus: true });
    return { ok: true, code: 0, text: out.text() };
  } catch (e) {
    log.error('Restore-WarpBackup', errMsg(e));
    return { ok: false, code: 1, text: out.text() };
  }
}

export { DEFAULT_PROXY, selectBackup, listBackupDirs };
