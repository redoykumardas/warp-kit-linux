// Network intelligence helpers shared by the guardian, reset flow and probes.
//
// Keeps proxy environment handling consistent: local WARP proxy URLs may be
// repaired, explicitly configured foreign proxies are respected, and loopback
// hosts are always merged into NO_PROXY/no_proxy without dropping user entries.

export const LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1'];
export const PROXY_ENV_KEYS = [
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
];
const LOCAL_PROXY_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?$/i;
const VALID_PORT = (port) => Number.isInteger(Number(port)) && Number(port) > 0 && Number(port) < 65536;

export function isLocalProxyUrl(value) {
  const trimmed = String(value == null ? '' : value).trim();
  return !trimmed || LOCAL_PROXY_RE.test(trimmed);
}

export function localProxyUrl(port) {
  const n = Number(port);
  if (!VALID_PORT(n)) return null;
  return `http://127.0.0.1:${n}`;
}

export function mergeNoProxy(value) {
  const existing = String(value == null ? '' : value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([...existing, ...LOOPBACK_NO_PROXY])].join(',');
}

export function hasForeignProxy(env = process.env) {
  for (const key of [...PROXY_ENV_KEYS, 'WARP_KIT_PROXY']) {
    const value = env[key];
    if (value && !isLocalProxyUrl(value)) return key;
  }
  return null;
}

export function applyWarpProxyEnv(env, proxyUrl, opts = {}) {
  const includeAll = opts.includeAll !== false;
  const keys = includeAll
    ? PROXY_ENV_KEYS
    : ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];
  let changed = false;
  for (const key of keys) {
    if (env[key] !== proxyUrl) {
      env[key] = proxyUrl;
      changed = true;
    }
  }
  if (env.WARP_KIT_PROXY !== proxyUrl) {
    env.WARP_KIT_PROXY = proxyUrl;
    changed = true;
  }
  const noProxy = mergeNoProxy(env.NO_PROXY || env.no_proxy);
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

export function clearProxyEnv(env) {
  let changed = false;
  for (const key of [...PROXY_ENV_KEYS, 'WARP_KIT_PROXY']) {
    if (Object.prototype.hasOwnProperty.call(env, key)) {
      delete env[key];
      changed = true;
    }
  }
  return { changed };
}

export function parseCloudflareTrace(text) {
  const out = {};
  for (const line of String(text == null ? '' : text).split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

export function classifyTraceRoute(trace) {
  if (!trace || !trace.ip) return { ok: false, reason: 'trace did not report an exit IP' };
  if (String(trace.warp || '').toLowerCase() === 'off') {
    return { ok: false, reason: 'trace reports warp=off (traffic is not routed through WARP)', warp: 'off' };
  }
  return { ok: true, ip: trace.ip, warp: trace.warp || null };
}
