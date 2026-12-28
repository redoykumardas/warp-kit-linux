// Small, dependency-free filesystem primitives for durable local state.
//
// - Writes go to a unique same-directory temp file, are fsync'd, then renamed
//   atomically with owner-only permissions (0600), and the parent directory is
//   fsync'd so the rename is durable across a crash/power loss.
// - withFileLock serialises read-modify-write cycles across processes using an
//   O_EXCL lock file. Stale locks from dead processes (or older than staleMs)
//   are reclaimed only after revalidating the exact token/inode that was
//   observed, and only when it is still stale. Failed creation always removes
//   our own lock file. Waiting is bounded; callers never hang forever.

import fs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

const sleeper = new Int32Array(new SharedArrayBuffer(4));

export function sleepSyncMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  try {
    Atomics.wait(sleeper, 0, 0, ms);
  } catch (_) {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

export function fsyncDirSync(dir) {
  let fd = null;
  try {
    fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } catch (_) {}
  } catch (_) {
    // Directory fsync is best-effort on filesystems that reject it.
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

export function atomicWriteFileSync(file, data, opts = {}) {
  const mode = typeof opts.mode === 'number' ? opts.mode : 0o600;
  const dir = dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, data, opts.encoding || 'utf8');
    try { fs.fsyncSync(fd); } catch (_) {}
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
    fsyncDirSync(dir);
  } catch (e) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

export function atomicCopyFileSync(src, dest, opts = {}) {
  const mode = typeof opts.mode === 'number' ? opts.mode : 0o600;
  const dir = dirname(dest);
  fs.mkdirSync(dir, { recursive: true, mode: opts.dirMode == null ? 0o700 : opts.dirMode });
  const tmp = `${dest}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  let fd = null;
  try {
    fs.copyFileSync(src, tmp);
    try { fs.chmodSync(tmp, mode); } catch (_) {}
    fd = fs.openSync(tmp, 'r');
    try { fs.fsyncSync(fd); } catch (_) {}
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, dest);
    fsyncDirSync(dir);
  } catch (e) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

function readLockSnapshot(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return { exists: true, unsafe: true };
    const text = fs.readFileSync(file, 'utf8');
    let holder = null;
    try { holder = JSON.parse(text); } catch (_) {}
    return { exists: true, unsafe: false, holder, ino: st.ino, dev: st.dev, mtimeMs: st.mtimeMs, raw: text };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false };
    return { exists: true, unsafe: true };
  }
}

function snapshotIsStale(snap, staleMs) {
  if (!snap || !snap.exists) return false;
  const holder = snap.holder;
  if (holder && Number.isInteger(holder.pid) && holder.pid > 0) {
    if (holder.pid !== process.pid && !pidAlive(holder.pid)) return true;
    return false;
  }
  // Unreadable/partial lock file: only reclaim once it is old enough that a
  // concurrent writer has certainly finished creating it.
  return Date.now() - snap.mtimeMs > staleMs;
}

// Atomically move the lock path aside, then confirm the object we moved is
// exactly the stale snapshot we observed. If a live replacement raced in, put
// it back (best effort) and do not delete it.
export function reclaimStaleLock(lockFile, snap, staleMs) {
  if (!snapshotIsStale(snap, staleMs)) return false;
  const aside = join(dirname(lockFile), `.${basename(lockFile)}.stale-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    fs.renameSync(lockFile, aside);
  } catch (_) {
    return false;
  }
  fsyncDirSync(dirname(lockFile));
  let moved;
  try {
    const st = fs.lstatSync(aside);
    const raw = fs.readFileSync(aside, 'utf8');
    let holder = null;
    try { holder = JSON.parse(raw); } catch (_) {}
    moved = { ino: st.ino, dev: st.dev, raw, holder };
  } catch (_) {
    try { fs.unlinkSync(aside); } catch (_) {}
    return false;
  }
  const movedStale = moved.ino === snap.ino && moved.dev === snap.dev && moved.raw === snap.raw &&
    snapshotIsStale({ exists: true, holder: moved.holder, mtimeMs: snap.mtimeMs }, staleMs);
  if (movedStale) {
    try { fs.unlinkSync(aside); } catch (_) {}
    fsyncDirSync(dirname(lockFile));
    return true;
  }
  // Someone replaced the stale lock between our read and rename. Restore it.
  try {
    if (!readLockSnapshot(lockFile).exists) {
      fs.linkSync(aside, lockFile);
      fs.unlinkSync(aside);
    } else {
      fs.unlinkSync(aside);
    }
  } catch (_) {
    try { fs.unlinkSync(aside); } catch (_) {}
  }
  fsyncDirSync(dirname(lockFile));
  return false;
}

export function withFileLock(lockFile, fn, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(0, opts.timeoutMs) : 3000;
  const staleMs = Number.isFinite(opts.staleMs) ? Math.max(1, opts.staleMs) : 30000;
  const token = randomBytes(8).toString('hex');
  const dir = dirname(lockFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  for (;;) {
    let fd = null;
    let created = false;
    try {
      fd = fs.openSync(lockFile, 'wx', 0o600);
      created = true;
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }));
      try { fs.fsyncSync(fd); } catch (_) {}
      fs.closeSync(fd);
      fd = null;
      fsyncDirSync(dir);
      acquired = true;
      break;
    } catch (e) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (_) {}
        fd = null;
      }
      // Never leave behind a half-created lock if writing/fsync failed.
      if (created) {
        try { fs.unlinkSync(lockFile); } catch (_) {}
        fsyncDirSync(dir);
        throw e;
      }
      if (!e || e.code !== 'EEXIST') throw e;
      const snap = readLockSnapshot(lockFile);
      if (reclaimStaleLock(lockFile, snap, staleMs)) continue;
      if (Date.now() >= deadline) {
        const err = new Error(`timed out waiting for lock ${lockFile}`);
        err.code = 'ELOCKTIMEOUT';
        throw err;
      }
      sleepSyncMs(20);
    }
  }
  if (!acquired) throw new Error(`could not acquire lock ${lockFile}`);
  const releaseOwnLock = () => {
    try {
      const st = fs.lstatSync(lockFile);
      if (!st.isFile() || st.isSymbolicLink()) return;
      const holder = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      if (holder && holder.token === token && holder.pid === process.pid) {
        const aside = join(dir, `.${basename(lockFile)}.release-${process.pid}-${randomBytes(4).toString('hex')}`);
        fs.renameSync(lockFile, aside);
        // Verify we moved our own lock; if a replacement somehow won, restore.
        let movedHolder = null;
        try { movedHolder = JSON.parse(fs.readFileSync(aside, 'utf8')); } catch (_) {}
        if (movedHolder && movedHolder.token === token && movedHolder.pid === process.pid) {
          fs.unlinkSync(aside);
        } else {
          if (!readLockSnapshot(lockFile).exists) {
            try { fs.renameSync(aside, lockFile); } catch (_) {}
          } else {
            try { fs.unlinkSync(aside); } catch (_) {}
          }
        }
        fsyncDirSync(dir);
      }
    } catch (_) {}
  };
  try {
    return fn();
  } finally {
    releaseOwnLock();
  }
}
