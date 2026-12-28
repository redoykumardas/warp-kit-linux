import { mkdirSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { SEED_PACKS } from './packs.mjs';
import { atomicWriteFileSync, withFileLock } from './fs-safe.mjs';

const MAX_PACKS = 200;
const MAX_BODY = 65536;
const MAX_ACTIVE = 4;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EDITABLE = ['title', 'body', 'description', 'tags'];
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

export function stateDir() {
  if (process.env.WARP_KIT_STATE_DIR) return process.env.WARP_KIT_STATE_DIR;
  // Legacy variable name kept as a fallback.
  if (process.env.FOCUSCODE_STATE_DIR) return process.env.FOCUSCODE_STATE_DIR;
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'opencode', 'warp-kit');
}

export const DEFAULT_NETWORK_CONFIG = Object.freeze({
  mode: 'managed',
  preferredFamily: 'ipv4',
  verifyOutboundIp: true,
  verifyDns: true,
  monitoring: true,
});

export const DEFAULT_EGRESS_CONFIG = Object.freeze({
  mode: 'direct',
  dedicatedGateway: null,
  proxyUrl: null,
  expectedExitIp: null,
  requireVerification: true,
});

export const DEFAULT_WARP_CONFIG = Object.freeze({
  enabled: true,
  mode: 'proxy',
  proxyAddress: '127.0.0.1:40000',
});

function defaults() {
  return {
    packs: SEED_PACKS.map((p) => ({ ...p, tags: [...p.tags] })),
    active: [],
    autoApply: true,
    autoReset: false,
    autoResetLast: 0,
    restartInitiatedAt: 0,
    providerFallback: { enabled: false, models: [] },
    network: { ...DEFAULT_NETWORK_CONFIG },
    egress: { ...DEFAULT_EGRESS_CONFIG },
    warp: { ...DEFAULT_WARP_CONFIG },
  };
}

function stateFile() {
  return join(stateDir(), 'state.json');
}

function lockFile() {
  return join(stateDir(), 'state.json.lock');
}

function normalizeFallback(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { enabled: false, models: [] };
  }
  const enabled = value.enabled === true;
  const models = Array.isArray(value.models)
    ? [...new Set(value.models.map((m) => String(m).trim()).filter((m) => MODEL_RE.test(m)))]
    : [];
  return { enabled, models };
}

const PROXY_URL_RE = /^(?:https?|socks5h?):\/\/[^\s"'<>]+$/i;
const GATEWAY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const PROXY_ADDRESS_RE = /^(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/;

function validProxyUrl(value) {
  if (typeof value !== 'string') return false;
  const raw = value.trim();
  if (!raw || raw.length > 2048 || !PROXY_URL_RE.test(raw)) return false;
  try {
    const url = new URL(raw);
    return Boolean(url.hostname) && Number(url.port || (url.protocol === 'https:' ? 443 : 80)) > 0;
  } catch (_) {
    return false;
  }
}

function normalizeNetwork(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const mode = ['managed', 'observe'].includes(input.mode) ? input.mode : DEFAULT_NETWORK_CONFIG.mode;
  const preferredFamily = ['ipv4', 'ipv6', 'any'].includes(input.preferredFamily)
    ? input.preferredFamily
    : DEFAULT_NETWORK_CONFIG.preferredFamily;
  const bool = (key) => (typeof input[key] === 'boolean' ? input[key] : DEFAULT_NETWORK_CONFIG[key]);
  return {
    mode,
    preferredFamily,
    verifyOutboundIp: bool('verifyOutboundIp'),
    verifyDns: bool('verifyDns'),
    monitoring: bool('monitoring'),
  };
}

function normalizeEgress(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const mode = ['direct', 'gateway', 'proxy'].includes(input.mode) ? input.mode : DEFAULT_EGRESS_CONFIG.mode;
  const dedicatedGateway = typeof input.dedicatedGateway === 'string' && GATEWAY_RE.test(input.dedicatedGateway.trim())
    ? input.dedicatedGateway.trim()
    : null;
  const proxyUrl = validProxyUrl(input.proxyUrl) ? input.proxyUrl.trim() : null;
  const expectedExitIp = typeof input.expectedExitIp === 'string' && isIP(input.expectedExitIp.trim())
    ? input.expectedExitIp.trim()
    : null;
  const requireVerification = typeof input.requireVerification === 'boolean'
    ? input.requireVerification
    : DEFAULT_EGRESS_CONFIG.requireVerification;
  return { mode, dedicatedGateway, proxyUrl, expectedExitIp, requireVerification };
}

function normalizeWarpConfig(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const mode = ['proxy', 'tunnel'].includes(input.mode) ? input.mode : DEFAULT_WARP_CONFIG.mode;
  let proxyAddress = DEFAULT_WARP_CONFIG.proxyAddress;
  if (typeof input.proxyAddress === 'string') {
    const m = input.proxyAddress.trim().match(PROXY_ADDRESS_RE);
    if (m && Number(m[1]) > 0 && Number(m[1]) < 65536) proxyAddress = input.proxyAddress.trim();
  }
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : DEFAULT_WARP_CONFIG.enabled,
    mode,
    proxyAddress,
  };
}

// Validate + migrate old state shapes in memory. Returns null when the file is
// unusable so callers can back it up and start from defaults instead of
// silently overwriting user data.
function normalizeState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
  if (!Array.isArray(state.packs) || !Array.isArray(state.active) || typeof state.autoApply !== 'boolean') {
    return null;
  }
  for (const pack of state.packs) {
    if (!pack || typeof pack !== 'object' || typeof pack.body !== 'string') return null;
    if (!Array.isArray(pack.tags)) pack.tags = [];
    else pack.tags = pack.tags.map(String);
    if (typeof pack.id !== 'string' || !pack.id) return null;
    if (typeof pack.title !== 'string' || !pack.title) pack.title = pack.id;
    if (typeof pack.source !== 'string' || !pack.source) pack.source = 'local';
  }
  state.active = state.active.filter((id) => typeof id === 'string');
  // Older state files predate these fields; fill defaults in memory.
  if (typeof state.autoReset !== 'boolean') state.autoReset = false;
  if (typeof state.autoResetLast !== 'number' || !Number.isFinite(state.autoResetLast)) state.autoResetLast = 0;
  if (typeof state.restartInitiatedAt !== 'number' || !Number.isFinite(state.restartInitiatedAt)) {
    state.restartInitiatedAt = 0;
  }
  state.providerFallback = normalizeFallback(state.providerFallback);
  state.network = normalizeNetwork(state.network);
  state.egress = normalizeEgress(state.egress);
  state.warp = normalizeWarpConfig(state.warp);
  return state;
}

function inspectState() {
  const file = stateFile();
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { status: 'missing' };
    // Unreadable state (permissions, directory in the way, ...): never wipe it.
    return { status: 'error', error: e };
  }
  try {
    const state = normalizeState(JSON.parse(raw));
    if (!state) return { status: 'corrupt', raw };
    return { status: 'ok', state };
  } catch (_) {
    return { status: 'corrupt', raw };
  }
}

function writeStateUnlocked(state) {
  atomicWriteFileSync(stateFile(), JSON.stringify(state, null, 2), { mode: 0o600 });
}

function backupCorrupt(dir, raw) {
  if (raw == null) return null;
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15);
  const backup = join(dir, `state.json.corrupt-${stamp}-${process.pid}`);
  try {
    // Preserve the original bytes (go through atomic write so a crash during
    // recovery cannot leave a half-written backup).
    atomicWriteFileSync(backup, String(raw), { mode: 0o600 });
    return backup;
  } catch (_) {
    return null;
  }
}

function loadOrRecover() {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const first = inspectState();
  if (first.status === 'ok') return first.state;
  if (first.status === 'error') {
    // Do not destroy state we simply failed to read (e.g. transient EACCES).
    throw first.error;
  }
  return withFileLock(lockFile(), () => {
    const second = inspectState();
    if (second.status === 'ok') return second.state;
    if (second.status === 'error') throw second.error;
    if (second.status === 'corrupt') backupCorrupt(dir, second.raw);
    const state = defaults();
    writeStateUnlocked(state);
    return state;
  });
}

export function writeState(state) {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  withFileLock(lockFile(), () => writeStateUnlocked(state));
}

// Read-modify-write under a process-safe lock. All mutators use this so two
// OpenCode processes (or the CLI and a plugin) cannot lose each other's edits.
export function updateState(mutator) {
  return withFileLock(lockFile(), () => {
    const state = loadStateForUpdate();
    const result = mutator(state);
    writeStateUnlocked(state);
    return result;
  });
}

function loadStateForUpdate() {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const current = inspectState();
  if (current.status === 'ok') return current.state;
  if (current.status === 'error') throw current.error;
  if (current.status === 'corrupt') backupCorrupt(dir, current.raw);
  return defaults();
}

export function readState() {
  return loadOrRecover();
}

export function listPacks() {
  return readState().packs;
}

export function getPack(id) {
  return readState().packs.find((p) => p.id === id);
}

export function addPack({ id, title, body, description = '', tags = [] } = {}) {
  if (!ID_RE.test(id || '')) throw new Error('invalid pack id');
  if (typeof body !== 'string' || body.length === 0) throw new Error('empty body');
  if (body.length > MAX_BODY) throw new Error('body too long');
  return updateState((state) => {
    if (state.packs.some((p) => p.id === id)) throw new Error('duplicate pack id');
    if (state.packs.length >= MAX_PACKS) throw new Error('too many packs');
    const pack = {
      id,
      title: typeof title === 'string' && title ? title : id,
      body,
      description: typeof description === 'string' ? description : '',
      tags: Array.isArray(tags) ? tags.map(String) : [],
      source: 'local',
      createdAt: new Date().toISOString(),
    };
    state.packs.push(pack);
    return pack;
  });
}

export function updatePack(id, patch = {}) {
  return updateState((state) => {
    const pack = state.packs.find((p) => p.id === id);
    if (!pack) throw new Error('pack not found');
    for (const key of EDITABLE) {
      if (!(key in patch)) continue;
      pack[key] = key === 'tags'
        ? (Array.isArray(patch.tags) ? patch.tags.map(String) : [])
        : patch[key];
    }
    if (typeof pack.body !== 'string' || pack.body.length === 0) throw new Error('empty body');
    if (pack.body.length > MAX_BODY) throw new Error('body too long');
    return pack;
  });
}

export function removePack(id) {
  return updateState((state) => {
    const before = state.packs.length;
    state.packs = state.packs.filter((p) => p.id !== id);
    state.active = state.active.filter((a) => a !== id);
    return state.packs.length !== before;
  });
}

export function setActive(ids) {
  return updateState((state) => {
    const existing = new Set(state.packs.map((p) => p.id));
    const seen = new Set();
    const active = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      if (active.length >= MAX_ACTIVE) break;
      if (!existing.has(id) || seen.has(id)) continue;
      seen.add(id);
      active.push(id);
    }
    state.active = active;
    return active;
  });
}

export function setAutoApply(value) {
  return updateState((state) => {
    state.autoApply = Boolean(value);
    return state.autoApply;
  });
}

export function setAutoReset(value) {
  return updateState((state) => {
    state.autoReset = Boolean(value);
    return state.autoReset;
  });
}

export function setAutoResetLast(ms) {
  updateState((state) => {
    state.autoResetLast = Number(ms) || 0;
  });
}

export function setProviderFallback(enabled, models = []) {
  const list = Array.isArray(models)
    ? [...new Set(models.map((m) => String(m).trim()).filter(Boolean))]
    : [];
  for (const model of list) {
    if (!MODEL_RE.test(model)) throw new Error(`invalid fallback model: ${model}`);
  }
  if (list.length > 20) throw new Error('too many fallback models');
  if (enabled && !list.length) throw new Error('enabling fallback requires at least one authorized model');
  return updateState((state) => {
    state.providerFallback = { enabled: Boolean(enabled), models: list };
    return state.providerFallback;
  });
}

export function setNetworkConfig(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('invalid network config');
  const allowed = new Set(Object.keys(DEFAULT_NETWORK_CONFIG));
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) throw new Error(`unknown network setting: ${key}`);
  }
  if (patch.mode != null && !['managed', 'observe'].includes(patch.mode)) {
    throw new Error('network.mode must be managed or observe');
  }
  if (patch.preferredFamily != null && !['ipv4', 'ipv6', 'any'].includes(patch.preferredFamily)) {
    throw new Error('network.preferredFamily must be ipv4, ipv6 or any');
  }
  for (const key of ['verifyOutboundIp', 'verifyDns', 'monitoring']) {
    if (patch[key] != null && typeof patch[key] !== 'boolean') throw new Error(`network.${key} must be boolean`);
  }
  return updateState((state) => {
    state.network = normalizeNetwork({ ...state.network, ...patch });
    return state.network;
  });
}

export function setEgressConfig(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('invalid egress config');
  const allowed = new Set(Object.keys(DEFAULT_EGRESS_CONFIG));
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) throw new Error(`unknown egress setting: ${key}`);
  }
  if (patch.mode != null && !['direct', 'gateway', 'proxy'].includes(patch.mode)) {
    throw new Error('egress.mode must be direct, gateway or proxy');
  }
  if (patch.dedicatedGateway != null && patch.dedicatedGateway !== '') {
    if (typeof patch.dedicatedGateway !== 'string' || !GATEWAY_RE.test(patch.dedicatedGateway.trim())) {
      throw new Error('egress.dedicatedGateway must be an interface, hostname or IP');
    }
  }
  if (patch.proxyUrl != null && patch.proxyUrl !== '') {
    if (!validProxyUrl(patch.proxyUrl)) throw new Error('egress.proxyUrl must be an http(s)://, socks5:// or socks5h:// URL');
  }
  if (patch.expectedExitIp != null && patch.expectedExitIp !== '') {
    if (typeof patch.expectedExitIp !== 'string' || !isIP(patch.expectedExitIp.trim())) {
      throw new Error('egress.expectedExitIp must be an IPv4 or IPv6 address');
    }
  }
  if (patch.requireVerification != null && typeof patch.requireVerification !== 'boolean') {
    throw new Error('egress.requireVerification must be boolean');
  }
  const next = { ...patch };
  if (next.dedicatedGateway === '') next.dedicatedGateway = null;
  if (next.proxyUrl === '') next.proxyUrl = null;
  if (next.expectedExitIp === '') next.expectedExitIp = null;
  return updateState((state) => {
    const merged = normalizeEgress({ ...state.egress, ...next });
    if (merged.mode === 'proxy' && !merged.proxyUrl) {
      throw new Error('egress.mode=proxy requires egress.proxyUrl');
    }
    if (merged.mode === 'gateway' && !merged.dedicatedGateway && !merged.expectedExitIp) {
      throw new Error('egress.mode=gateway requires dedicatedGateway or expectedExitIp');
    }
    state.egress = merged;
    return state.egress;
  });
}

export function setWarpConfig(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('invalid warp config');
  const allowed = new Set(Object.keys(DEFAULT_WARP_CONFIG));
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) throw new Error(`unknown warp setting: ${key}`);
  }
  if (patch.enabled != null && typeof patch.enabled !== 'boolean') throw new Error('warp.enabled must be boolean');
  if (patch.mode != null && !['proxy', 'tunnel'].includes(patch.mode)) {
    throw new Error('warp.mode must be proxy or tunnel');
  }
  if (patch.proxyAddress != null) {
    const m = String(patch.proxyAddress).trim().match(PROXY_ADDRESS_RE);
    if (!m || Number(m[1]) <= 0 || Number(m[1]) >= 65536) {
      throw new Error('warp.proxyAddress must be host:port');
    }
  }
  return updateState((state) => {
    state.warp = normalizeWarpConfig({ ...state.warp, ...patch });
    return state.warp;
  });
}

export function setRestartInitiated(at) {
  return updateState((state) => {
    state.restartInitiatedAt = Number(at) || Date.now();
    return state.restartInitiatedAt;
  });
}

export function clearRestartInitiated() {
  return updateState((state) => {
    state.restartInitiatedAt = 0;
    return state.restartInitiatedAt;
  });
}

export function restartInitiated() {
  return Number(readState().restartInitiatedAt || 0);
}
