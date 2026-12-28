// Persistent provider health / cooldown state.
//
// Provider failures are independent from WARP health. A quota/rate-limit
// cooldown is keyed by provider + model (never by exit IP) and stores only
// non-secret metadata: timestamps, classification, and Retry-After values.
// Rotating a network route does not clear a provider cooldown.

import fs from 'node:fs';
import path from 'node:path';

import { stateDir } from './store.mjs';
import { atomicWriteFileSync, withFileLock } from './fs-safe.mjs';
import { classifyProviderError, retryDelayMs } from './provider-policy.mjs';

const MAX_ENTRIES = 50;
const KEEP_AFTER_EXPIRY_MS = 24 * 60 * 60 * 1000;
const KEY_SAFE_RE = /[^A-Za-z0-9._:/-]/g;

export function providerHealthPath() {
  return path.join(stateDir(), 'provider-health.json');
}

function lockPath() {
  return `${providerHealthPath()}.lock`;
}

export function makeProviderKey(input = {}) {
  const provider = String(input.provider || input.providerID || 'unknown').trim().replace(KEY_SAFE_RE, '_');
  const model = String(input.model || input.modelID || 'default').trim().replace(KEY_SAFE_RE, '_');
  return `${provider || 'unknown'}:${model || 'default'}`.slice(0, 200);
}

function normalizeEntry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const until = Number(value.until);
  const updatedAt = Number(value.updatedAt);
  if (!Number.isFinite(until) || !Number.isFinite(updatedAt)) return null;
  return {
    until,
    updatedAt,
    kind: typeof value.kind === 'string' ? value.kind : 'unknown',
    reason: typeof value.reason === 'string' ? value.reason : '',
    status: value.status == null ? null : Number(value.status),
    retryAfterMs: value.retryAfterMs == null ? null : Number(value.retryAfterMs),
    retryAfterUntil: value.retryAfterUntil == null ? null : Number(value.retryAfterUntil),
    retryAfterRaw: typeof value.retryAfterRaw === 'string' ? value.retryAfterRaw : null,
    source: typeof value.source === 'string' ? value.source : 'unknown',
  };
}

function emptyHealth() {
  return { version: 1, providers: {} };
}

function readRawDetailed() {
  let raw;
  try {
    raw = fs.readFileSync(providerHealthPath(), 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { data: emptyHealth(), corrupt: null, error: null };
    return { data: emptyHealth(), corrupt: null, error: e };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    return { data: emptyHealth(), corrupt: raw, error: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { data: emptyHealth(), corrupt: raw, error: null };
  }
  const providers = {};
  if (parsed.providers && typeof parsed.providers === 'object' && !Array.isArray(parsed.providers)) {
    for (const [key, value] of Object.entries(parsed.providers)) {
      const entry = normalizeEntry(value);
      if (entry && /^[A-Za-z0-9._:/-]{1,200}$/.test(key)) providers[key] = entry;
    }
  }
  return { data: { version: 1, providers }, corrupt: null, error: null };
}

function readRaw() {
  return readRawDetailed().data;
}

function backupCorrupt(dir, raw) {
  if (raw == null) return null;
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15);
  const backup = path.join(dir, `provider-health.json.corrupt-${stamp}-${process.pid}`);
  try {
    atomicWriteFileSync(backup, String(raw), { mode: 0o600 });
    return backup;
  } catch (_) {
    return null;
  }
}

function readForWrite(dir) {
  const detailed = readRawDetailed();
  if (detailed.error) throw detailed.error;
  if (detailed.corrupt != null) backupCorrupt(dir, detailed.corrupt);
  return detailed.data;
}

function prune(providers, now) {
  const entries = Object.entries(providers)
    .filter(([, entry]) => entry.until > now - KEEP_AFTER_EXPIRY_MS)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, MAX_ENTRIES);
  return Object.fromEntries(entries);
}

export function readProviderHealth() {
  return readRaw();
}

export function listProviderCooldowns(now = Date.now(), opts = {}) {
  const includeExpired = opts.includeExpired === true;
  return Object.entries(readRaw().providers)
    .map(([key, entry]) => {
      const remainingMs = Math.max(0, entry.until - now);
      return { key, ...entry, active: remainingMs > 0, remainingMs };
    })
    .filter((entry) => includeExpired || entry.active)
    .sort((a, b) => a.until - b.until);
}

export function getProviderCooldown(input = {}, now = Date.now()) {
  const key = typeof input === 'string' ? input : makeProviderKey(input);
  const entry = readRaw().providers[key];
  if (!entry) return { key, active: false, remainingMs: 0, until: null, entry: null };
  const remainingMs = Math.max(0, entry.until - now);
  return { key, active: remainingMs > 0, remainingMs, until: entry.until, entry };
}

// Record a classified failure and compute its cooldown. Unknown errors are
// classified as unknown and never create a fabricated reset time.
export function recordProviderFailure(input = {}) {
  const now = input.now == null ? Date.now() : Number(input.now);
  const provider = input.provider || input.providerID || 'unknown';
  const model = input.model || input.modelID || 'default';
  const key = makeProviderKey({ provider, model });
  const classification = classifyProviderError(input.error, now);
  const cooldown = input.cooldown === false ? null : (
    classification.retryAfterUntil != null
      ? { until: classification.retryAfterUntil, source: 'retry-after' }
      : (classification.kind === 'quota' || classification.kind === 'rate_limit' || classification.kind === 'server' || classification.kind === 'timeout')
        ? {
            until: now + retryDelayMs(classification, {
              now,
              quotaCooldownMs: input.quotaCooldownMs,
              rateLimitCooldownMs: input.rateLimitCooldownMs,
              defaultCooldownMs: input.defaultCooldownMs,
            }),
            source: 'default-cooldown',
          }
        : null
  );

  if (!cooldown) {
    return {
      key,
      classification,
      recorded: false,
      active: false,
      until: classification.retryAfterUntil,
      remainingMs: classification.retryAfterUntil != null ? Math.max(0, classification.retryAfterUntil - now) : 0,
      entry: null,
    };
  }

  let saved = null;
  const dir = stateDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  withFileLock(lockPath(), () => {
    const data = readForWrite(dir);
    const existing = data.providers[key];
    // A follow-up failure without an explicit Retry-After must not shorten a
    // longer cooldown already learned from the provider.
    let until = cooldown.until;
    let source = cooldown.source;
    if (
      classification.retryAfterUntil == null &&
      existing && existing.until > until && existing.until > now
    ) {
      until = existing.until;
      source = existing.source || source;
    }
    data.providers[key] = {
      until,
      updatedAt: now,
      kind: classification.kind,
      reason: classification.reason,
      status: classification.status,
      retryAfterMs: classification.retryAfterMs,
      retryAfterUntil: classification.retryAfterUntil,
      retryAfterRaw: classification.retryAfterRaw,
      source,
    };
    data.providers = prune(data.providers, now);
    saved = data.providers[key];
    atomicWriteFileSync(providerHealthPath(), JSON.stringify({ version: 1, providers: data.providers }, null, 2), { mode: 0o600 });
  });
  return {
    key,
    classification,
    recorded: true,
    active: saved.until > now,
    until: saved.until,
    remainingMs: Math.max(0, saved.until - now),
    entry: saved,
  };
}

export function clearProviderCooldown(input = {}) {
  const key = typeof input === 'string' ? input : makeProviderKey(input);
  const dir = stateDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let removed = false;
  withFileLock(lockPath(), () => {
    const data = readForWrite(dir);
    if (Object.prototype.hasOwnProperty.call(data.providers, key)) {
      delete data.providers[key];
      removed = true;
      atomicWriteFileSync(providerHealthPath(), JSON.stringify(data, null, 2), { mode: 0o600 });
    }
  });
  return removed;
}

export function clearAllProviderHealth() {
  const dir = stateDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let existed = false;
  withFileLock(lockPath(), () => {
    try { existed = fs.existsSync(providerHealthPath()); } catch (_) {}
    const detailed = readRawDetailed();
    if (detailed.error) throw detailed.error;
    // Preserve corrupt evidence before removing/clearing, matching every
    // other write path.
    if (detailed.corrupt != null) backupCorrupt(dir, detailed.corrupt);
    try { fs.rmSync(providerHealthPath(), { force: true }); } catch (_) {}
  });
  return existed;
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem ? `${hours}h ${rem}m` : `${hours}h`;
}
