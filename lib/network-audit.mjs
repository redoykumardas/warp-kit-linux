// Read-only Linux network / DNS / proxy / egress diagnostics.
//
// Nothing in this module changes host networking. It collects local state
// (interfaces, default routes, resolv.conf, proxy environment), describes the
// configured egress expectations, and optionally performs bounded Cloudflare
// trace probes to verify an expected exit IP or a dedicated proxy.
//
// Works on Kali/Debian/Ubuntu with either NetworkManager (nmcli/D-Bus present)
// or the plain iproute2/iproute2 fallback. No daemon is started and no D-Bus
// dependency is required for the read-only audit.

import fs from 'node:fs';

import {
  TRACE_URL,
  commandPath,
  curlName,
  curlProxyConfig,
  curlTraceArgs,
  execCmd,
  parseJsonText,
  systemctlName,
} from './warp-linux-common.mjs';
import {
  PROXY_ENV_KEYS,
  classifyTraceRoute,
  hasForeignProxy,
  parseCloudflareTrace,
} from './network-intelligence.mjs';
import { DEFAULT_EGRESS_CONFIG, DEFAULT_NETWORK_CONFIG, DEFAULT_WARP_CONFIG } from './store.mjs';

const TRACE_TIMEOUT_MS = 6000;
const LOCAL_CMD_TIMEOUT_MS = 3000;

export function sanitizeProxyUrl(value) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  // Redact all userinfo, including passwords containing '@' and proxy values
  // without a scheme (e.g. "user:pass@host:8080"). Stop at path/query/fragment
  // boundaries so an '@' in a path is not treated as credentials.
  const withScheme = raw.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, '$1[redacted]@');
  if (withScheme !== raw) return withScheme;
  return raw.replace(/^[^/?#\s]+@/, '[redacted]@');
}

export function proxyEnvironmentSummary(env = process.env) {
  const entries = [];
  const seen = new Set();
  for (const key of [...PROXY_ENV_KEYS, 'WARP_KIT_PROXY']) {
    if (seen.has(key)) continue;
    seen.add(key);
    const value = env && env[key];
    if (!value || !String(value).trim()) continue;
    entries.push({
      key,
      value: sanitizeProxyUrl(value),
    });
  }
  const keys = [...new Set(entries.map((entry) => entry.key))];
  return {
    configured: entries.length > 0,
    entries,
    foreignProxyKey: hasForeignProxy(env || {}),
    keys,
  };
}

export function parseResolvConf(text) {
  const out = { nameservers: [], search: [], options: [] };
  for (const rawLine of String(text == null ? '' : text).split(/\r?\n/)) {
    const line = rawLine.replace(/[#;].*$/, '').trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const key = String(parts.shift() || '').toLowerCase();
    if (key === 'nameserver' && parts[0]) out.nameservers.push(parts[0]);
    else if ((key === 'search' || key === 'domain') && parts.length) out.search.push(...parts);
    else if (key === 'options' && parts.length) out.options.push(...parts);
  }
  out.nameservers = [...new Set(out.nameservers)];
  out.search = [...new Set(out.search)];
  out.options = [...new Set(out.options)];
  return out;
}

export function readDnsConfig(env = process.env) {
  const file = env.WARPKIT_RESOLV_CONF || '/etc/resolv.conf';
  try {
    const parsed = parseResolvConf(fs.readFileSync(file, 'utf8'));
    return { path: file, readable: true, ...parsed };
  } catch (e) {
    return {
      path: file,
      readable: false,
      nameservers: [],
      search: [],
      options: [],
      error: e && e.code ? String(e.code) : 'unreadable',
    };
  }
}

export function detectNetworkBackend(env = process.env) {
  const ipPath = commandPath(env.WARPKIT_IP || 'ip', env);
  const nmcliPath = commandPath('nmcli', env);
  const dbusSocket = env.WARPKIT_DBUS_SOCKET || '/run/dbus/system_bus_socket';
  let dbusPresent = false;
  try {
    const st = fs.statSync(dbusSocket);
    // A D-Bus system bus must be an actual Unix domain socket, never a
    // regular file or directory planted at the path.
    dbusPresent = st.isSocket();
  } catch (_) {}

  // Activation is verified by querying the running system, never by the
  // existence of a PID file (stale PID files are common).
  let nmcliRunning = null;
  if (nmcliPath) {
    const res = execCmd(nmcliPath, ['-t', '-f', 'RUNNING', 'general'], {
      env,
      timeout: 2000,
    });
    if (!res.missing && !res.timedOut) {
      const text = `${res.stdout || ''}\n${res.stderr || ''}`.trim().toLowerCase();
      if (res.ok && /\bnot running\b/.test(text)) nmcliRunning = false;
      else if (res.ok && text === 'false') nmcliRunning = false;
      else if (res.ok && /\brunning\b/.test(text)) nmcliRunning = true;
      else if (res.ok) nmcliRunning = false;
    }
  }
  let systemdActive = null;
  const systemctl = commandPath(systemctlName(env), env);
  if (systemctl) {
    const res = execCmd(systemctl, ['is-active', 'NetworkManager'], { env, timeout: 2000 });
    if (!res.missing && !res.timedOut && res.code != null) {
      const state = String(res.stdout || res.stderr || '').trim().split(/\r?\n/)[0].toLowerCase();
      if (state === 'active' || state === 'reloading') systemdActive = true;
      else if (['inactive', 'failed', 'deactivating', 'maintenance', 'unknown'].includes(state)) systemdActive = false;
    }
  }

  let networkManagerActive = null;
  let nmSource = 'unknown';
  if (nmcliRunning === true || systemdActive === true) {
    networkManagerActive = true;
    nmSource = nmcliRunning === true ? 'nmcli' : 'systemd';
  } else if (nmcliRunning === false && systemdActive === false) {
    networkManagerActive = false;
    nmSource = 'nmcli+systemd';
  } else if (nmcliRunning === false && systemdActive === null) {
    networkManagerActive = false;
    nmSource = 'nmcli';
  } else if (nmcliRunning === null && systemdActive === false) {
    // nmcli may be missing; systemd reporting an inactive unit is definitive
    // only when systemctl actually answered.
    networkManagerActive = false;
    nmSource = 'systemd';
  }

  return {
    ip: ipPath || null,
    networkManager: {
      nmcli: nmcliPath || null,
      active: networkManagerActive,
      status: networkManagerActive === true ? 'active' : networkManagerActive === false ? 'inactive' : 'unknown',
      verifiedBy: nmSource,
      dbusSocket: dbusPresent,
    },
    preferred: networkManagerActive === true && nmcliPath
      ? 'networkmanager'
      : ipPath ? 'iproute2' : 'none',
    readOnly: true,
  };
}

export function parseIpAddrJson(text) {
  const data = parseJsonText(text);
  if (!Array.isArray(data)) return [];
  const interfaces = [];
  for (const item of data) {
    if (!item || typeof item !== 'object' || typeof item.ifname !== 'string') continue;
    const flags = Array.isArray(item.flags) ? item.flags.map(String) : [];
    const addresses = [];
    if (Array.isArray(item.addr_info)) {
      for (const addr of item.addr_info) {
        if (!addr || typeof addr !== 'object' || !addr.local) continue;
        addresses.push({
          family: String(addr.family || ''),
          address: String(addr.local),
          prefixlen: Number.isFinite(Number(addr.prefixlen)) ? Number(addr.prefixlen) : null,
          scope: addr.scope == null ? null : String(addr.scope),
        });
      }
    }
    interfaces.push({
      name: item.ifname,
      index: Number.isFinite(Number(item.ifindex)) ? Number(item.ifindex) : null,
      up: flags.includes('UP') || String(item.operstate || '').toLowerCase() === 'up',
      state: item.operstate == null ? null : String(item.operstate),
      mac: typeof item.address === 'string' ? item.address : null,
      addresses,
    });
  }
  return interfaces;
}

export function parseIpRouteJson(text, family = 'ipv4') {
  const data = parseJsonText(text);
  if (!Array.isArray(data)) return [];
  const routes = [];
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    if (item.dst != null && item.dst !== 'default') continue;
    routes.push({
      family,
      dst: 'default',
      gateway: item.gateway == null ? null : String(item.gateway),
      dev: item.dev == null ? null : String(item.dev),
      metric: item.metric == null || !Number.isFinite(Number(item.metric)) ? null : Number(item.metric),
      src: item.prefsrc == null && item.src == null ? null : String(item.prefsrc || item.src),
    });
  }
  return routes;
}

function runIp(env, args, timeout = LOCAL_CMD_TIMEOUT_MS) {
  const file = env.WARPKIT_IP || 'ip';
  const resolved = commandPath(file, env);
  if (!resolved) return { ok: false, available: false, stdout: '', stderr: '', error: 'ip command not found' };
  const res = execCmd(resolved, args, { env, timeout });
  return {
    ok: Boolean(res.ok),
    available: true,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.ok ? null : (res.timedOut ? 'timed out' : (res.stderr || res.error?.message || 'command failed')),
  };
}

export function collectInterfaces(env = process.env, timeout = LOCAL_CMD_TIMEOUT_MS) {
  const res = runIp(env, ['-j', 'addr', 'show'], timeout);
  if (!res.available) return { available: false, interfaces: [], error: res.error };
  return {
    available: true,
    ok: res.ok,
    interfaces: res.ok ? parseIpAddrJson(res.stdout) : [],
    error: res.ok ? null : String(res.error || 'ip addr failed').trim().slice(0, 200),
  };
}

export function collectDefaultRoutes(env = process.env, timeout = LOCAL_CMD_TIMEOUT_MS) {
  const v4 = runIp(env, ['-j', 'route', 'show', 'default'], timeout);
  const v6 = runIp(env, ['-j', '-6', 'route', 'show', 'default'], timeout);
  if (!v4.available && !v6.available) {
    return { available: false, routes: [], error: v4.error || 'ip command not found' };
  }
  const routes = [
    ...(v4.ok ? parseIpRouteJson(v4.stdout, 'ipv4') : []),
    ...(v6.ok ? parseIpRouteJson(v6.stdout, 'ipv6') : []),
  ];
  return {
    available: true,
    ok: v4.ok || v6.ok,
    routes,
    error: null,
  };
}

function directProbeEnv(env) {
  const copy = { ...env };
  for (const key of [...PROXY_ENV_KEYS, 'WARP_KIT_PROXY']) delete copy[key];
  return copy;
}

function probeTrace({ env, proxyUrl = null, direct = false, requireWarp = false, timeout = TRACE_TIMEOUT_MS }) {
  const seconds = Math.max(1, Math.ceil(timeout / 1000));
  const args = ['-sS', '--max-time', String(seconds)];
  let input;
  if (direct) {
    args.push('--noproxy', '*');
  } else if (proxyUrl) {
    // Credentials go through curl --config on stdin, never argv.
    args.push('--config', '-');
    input = curlProxyConfig(proxyUrl);
  }
  args.push(TRACE_URL);
  const probeEnv = direct ? directProbeEnv(env) : env;
  const res = execCmd(curlName(env), args, {
    env: probeEnv,
    timeout: timeout + 1500,
    input,
  });
  const via = direct ? 'direct' : proxyUrl ? 'proxy' : 'default';
  if (!res.ok) {
    return {
      ok: false,
      via,
      ip: null,
      warp: null,
      loc: null,
      reason: res.missing
        ? 'curl not found'
        : res.timedOut
          ? 'trace timed out'
          : 'trace request failed',
    };
  }
  const trace = parseCloudflareTrace(`${res.stdout || ''}\n${res.stderr || ''}`);
  const route = classifyTraceRoute(trace);
  const hasIp = Boolean(trace.ip);
  // A dedicated external proxy may legitimately report warp=off; a WARP
  // route (requireWarp) or the default env route must not.
  const ok = direct ? hasIp : (requireWarp || !proxyUrl ? route.ok : hasIp);
  return {
    ok,
    via,
    ip: trace.ip || null,
    warp: trace.warp || null,
    loc: trace.loc || null,
    reason: ok ? null : (route.reason || 'trace did not report an exit IP'),
  };
}

export function evaluateEgress({ config, interfaces = [], routes = [], probes = null } = {}) {
  const cfg = { ...DEFAULT_EGRESS_CONFIG, ...(config && typeof config === 'object' ? config : {}) };
  const checks = [];
  const add = (level, label, detail) => checks.push({ level, label, detail });
  const interfaceNames = new Set((interfaces || []).map((i) => i && i.name).filter(Boolean));
  const routeGateways = new Set();
  for (const route of routes || []) {
    if (route && route.gateway) routeGateways.add(String(route.gateway));
    if (route && route.dev) routeGateways.add(String(route.dev));
  }

  const compareExpected = (probe, label) => {
    if (!cfg.expectedExitIp) return;
    if (!probe) {
      add('warn', 'Expected exit IP', `${label}: not probed (run with --probe to verify expected ${cfg.expectedExitIp})`);
      return;
    }
    if (!probe.ok) {
      add('fail', 'Expected exit IP', `${label}: probe failed (${probe.reason || 'unknown'}); expected ${cfg.expectedExitIp}`);
      return;
    }
    if (probe.ip === cfg.expectedExitIp) {
      add('ok', 'Expected exit IP', `${label}: ${probe.ip} matches ${cfg.expectedExitIp}`);
    } else {
      add('fail', 'Expected exit IP', `${label}: observed ${probe.ip || 'unknown'}, expected ${cfg.expectedExitIp}`);
    }
  };

  if (cfg.mode === 'proxy') {
    if (!cfg.proxyUrl) {
      add('fail', 'Egress config', 'mode=proxy requires egress.proxyUrl');
    } else {
      add('ok', 'Egress config', `mode=proxy proxyUrl=${sanitizeProxyUrl(cfg.proxyUrl)}`);
      const probe = probes && probes.egressProxy ? probes.egressProxy : null;
      if (!probe) {
        if (cfg.requireVerification) {
          add('warn', 'Dedicated proxy', 'configured but not probed (run with --probe)');
        }
      } else if (!probe.ok) {
        add('fail', 'Dedicated proxy', `probe failed (${probe.reason || 'unknown'})`);
      } else {
        add('ok', 'Dedicated proxy', `reachable via ${sanitizeProxyUrl(cfg.proxyUrl)}; exit ${probe.ip || 'unknown'}${probe.warp ? `, warp=${probe.warp}` : ''}`);
      }
      compareExpected(probe, 'dedicated proxy');
    }
  } else if (cfg.mode === 'gateway') {
    if (!cfg.dedicatedGateway && !cfg.expectedExitIp) {
      add('fail', 'Egress config', 'mode=gateway requires dedicatedGateway or expectedExitIp');
    } else {
      add('ok', 'Egress config', `mode=gateway dedicatedGateway=${cfg.dedicatedGateway || '(none)'}${cfg.expectedExitIp ? ` expectedExitIp=${cfg.expectedExitIp}` : ''}`);
    }
    if (cfg.dedicatedGateway) {
      const gw = String(cfg.dedicatedGateway);
      const hasInterfaceData = Array.isArray(interfaces) && interfaces.length > 0 && interfaces.some((i) => i && i.name);
      if (interfaceNames.has(gw)) {
        add('ok', 'Dedicated gateway', `interface ${gw} is present`);
      } else if (routeGateways.has(gw)) {
        add('ok', 'Dedicated gateway', `gateway/next-hop ${gw} appears in default routes`);
      } else if (hasInterfaceData || routeGateways.size > 0) {
        add('fail', 'Dedicated gateway', `${gw} is not a local interface or default-route gateway`);
      } else {
        add('warn', 'Dedicated gateway', `${gw} cannot be verified (interface data unavailable)`);
      }
    }
    const probe = probes && probes.direct ? probes.direct : null;
    if (cfg.expectedExitIp) {
      compareExpected(probe, 'gateway/direct');
    } else if (probe && !probe.ok) {
      add('fail', 'Egress verification', `direct probe failed (${probe.reason || 'unknown'}); gateway exit is not verified`);
    } else if (probe) {
      if (cfg.requireVerification) {
        add('warn', 'Egress verification', `direct probe observed ${probe.ip || 'unknown'}; no expectedExitIp configured to verify the dedicated gateway exit`);
      }
    } else if (cfg.requireVerification) {
      add('warn', 'Egress verification', 'no probe requested (run with --probe to verify the actual exit)');
    }
  } else {
    add('ok', 'Egress config', cfg.expectedExitIp
      ? `mode=direct expectedExitIp=${cfg.expectedExitIp}`
      : 'mode=direct (no expected exit IP pinned)');
    const probe = probes && probes.direct ? probes.direct : null;
    if (cfg.expectedExitIp) {
      compareExpected(probe, 'direct');
    } else if (probe && !probe.ok) {
      add('fail', 'Egress verification', `direct probe failed (${probe.reason || 'unknown'}); no expectedExitIp configured`);
    } else if (probe) {
      if (cfg.requireVerification) {
        add('warn', 'Egress verification', `no expectedExitIp configured; direct probe observed ${probe.ip || 'unknown'} (nothing to match against)`);
      }
    } else if (cfg.requireVerification) {
      add('warn', 'Egress verification', 'no expectedExitIp configured; probe not run (run with --probe to record the direct exit IP)');
    }
  }
  const failed = checks.some((c) => c.level === 'fail');
  const warned = checks.some((c) => c.level === 'warn');
  // Only an actual exit match or a successful dedicated-proxy probe counts as
  // verified egress; local gateway/interface presence alone is not an exit proof.
  const verified = checks.some((c) => c.level === 'ok' && /Expected exit IP|Dedicated proxy/.test(c.label));
  return {
    ok: !failed,
    verified: verified && !failed && !warned,
    status: failed ? 'failed' : warned ? 'unverified' : 'ok',
    config: {
      ...cfg,
      proxyUrl: cfg.proxyUrl ? sanitizeProxyUrl(cfg.proxyUrl) : null,
    },
    checks,
  };
}

export function auditNetwork({ env = process.env, state = {}, probe = false, timeout = TRACE_TIMEOUT_MS } = {}) {
  const network = { ...DEFAULT_NETWORK_CONFIG, ...(state.network && typeof state.network === 'object' ? state.network : {}) };
  const egressConfig = { ...DEFAULT_EGRESS_CONFIG, ...(state.egress && typeof state.egress === 'object' ? state.egress : {}) };
  const warpConfig = { ...DEFAULT_WARP_CONFIG, ...(state.warp && typeof state.warp === 'object' ? state.warp : {}) };
  const backend = detectNetworkBackend(env);
  const ifaceResult = collectInterfaces(env, Math.min(LOCAL_CMD_TIMEOUT_MS, timeout));
  const routeResult = collectDefaultRoutes(env, Math.min(LOCAL_CMD_TIMEOUT_MS, timeout));
  const dns = readDnsConfig(env);
  const proxy = proxyEnvironmentSummary(env);
  const checks = [];
  const add = (level, label, detail) => checks.push({ level, label, detail });

  if (!ifaceResult.available) {
    add('warn', 'Interfaces', `${ifaceResult.error || 'ip command unavailable'}; interface audit limited`);
  } else if (!ifaceResult.ok) {
    add('warn', 'Interfaces', ifaceResult.error || 'ip addr command failed');
  } else if (!ifaceResult.interfaces.length) {
    add('warn', 'Interfaces', 'no interfaces reported');
  } else {
    add('ok', 'Interfaces', `${ifaceResult.interfaces.length} interface(s): ${ifaceResult.interfaces.slice(0, 8).map((i) => i.name).join(', ')}`);
  }

  if (!routeResult.available) {
    add('warn', 'Default routes', `${routeResult.error || 'ip command unavailable'}`);
  } else if (!routeResult.routes.length) {
    add('warn', 'Default routes', 'no default route reported');
  } else {
    add('ok', 'Default routes', routeResult.routes.map((r) => `${r.family} via ${r.gateway || '(none)'} dev ${r.dev || '(none)'}`).join('; '));
  }

  if (!dns.readable) {
    add('warn', 'DNS', `${dns.path} unreadable (${dns.error || 'unknown'})`);
  } else if (!dns.nameservers.length) {
    add('warn', 'DNS', `${dns.path} has no nameservers`);
  } else {
    add('ok', 'DNS', `${dns.nameservers.join(', ')} (${dns.path})`);
  }

  if (proxy.foreignProxyKey) {
    add('warn', 'Proxy environment', `non-WARP proxy configured (${proxy.foreignProxyKey}); WARP guardian will respect it`);
  } else if (proxy.configured) {
    add('ok', 'Proxy environment', proxy.entries.map((e) => `${e.key}=${e.value}`).join(', '));
  } else {
    add('warn', 'Proxy environment', 'no proxy environment variables set');
  }

  let probes = null;
  if (probe) {
    probes = {
      direct: probeTrace({ env, direct: true, timeout }),
      warp: null,
      egressProxy: null,
    };
    if (warpConfig.enabled) {
      const proxyAddress = String(warpConfig.proxyAddress || '').trim();
      if (proxyAddress && warpConfig.mode === 'proxy') {
        probes.warp = probeTrace({ env, proxyUrl: `http://${proxyAddress}`, requireWarp: true, timeout });
      } else {
        probes.warp = probeTrace({ env, direct: false, timeout });
      }
    }
    if (egressConfig.mode === 'proxy' && egressConfig.proxyUrl) {
      probes.egressProxy = probeTrace({ env, proxyUrl: egressConfig.proxyUrl, timeout });
    }
  }

  if (probes && warpConfig.enabled) {
    const warpProbe = probes.warp;
    if (!warpProbe || !warpProbe.ok) {
      add('fail', 'WARP route', warpProbe ? (warpProbe.reason || 'trace failed') : 'WARP probe not run');
    } else {
      add('ok', 'WARP route', `exit=${warpProbe.ip || 'unknown'}${warpProbe.warp ? ` warp=${warpProbe.warp}` : ''}`);
    }
  }

  const egress = evaluateEgress({
    config: egressConfig,
    interfaces: ifaceResult.interfaces,
    routes: routeResult.routes,
    probes,
  });
  checks.push(...egress.checks);
  const failed = checks.some((c) => c.level === 'fail');
  const warned = checks.some((c) => c.level === 'warn');
  // Never expose proxy credentials in the audit result (including --json).
  const safeEgress = {
    ...egress,
    config: {
      ...egress.config,
      proxyUrl: egress.config.proxyUrl ? sanitizeProxyUrl(egress.config.proxyUrl) : null,
    },
  };
  return {
    version: 1,
    readOnly: true,
    generatedAt: new Date().toISOString(),
    network,
    egress: safeEgress,
    warp: warpConfig,
    backend,
    interfaces: ifaceResult,
    routes: routeResult,
    dns,
    proxy,
    probes,
    checks,
    ok: !failed,
    status: failed ? 'failed' : warned ? 'unverified' : 'ok',
  };
}

export function formatEgressConfig(config = {}) {
  const cfg = { ...DEFAULT_EGRESS_CONFIG, ...(config && typeof config === 'object' ? config : {}) };
  return [
    `Egress mode: ${cfg.mode}`,
    `Dedicated gateway: ${cfg.dedicatedGateway || '(none)'}`,
    `Proxy URL: ${cfg.proxyUrl ? sanitizeProxyUrl(cfg.proxyUrl) : '(none)'}`,
    `Expected exit IP: ${cfg.expectedExitIp || '(none)'}`,
    `Require verification: ${cfg.requireVerification ? 'yes' : 'no'}`,
  ].join('\n');
}

export function formatNetworkAudit(result) {
  const lines = ['Network / egress audit (read-only; no host changes)'];
  const add = (text = '') => lines.push(text);
  add(`Generated: ${result.generatedAt}`);
  add(`Backend: ${result.backend.preferred}${result.backend.ip ? ` (ip: ${result.backend.ip})` : ' (ip: unavailable)'}` +
    `; NetworkManager ${result.backend.networkManager.active === true ? 'active' : result.backend.networkManager.active === false ? 'inactive' : 'unknown'}` +
    `${result.backend.networkManager.nmcli ? ', nmcli present' : ', nmcli absent'}` +
    `${result.backend.networkManager.dbusSocket ? ', D-Bus socket present' : ', D-Bus socket absent'}`);
  add('');
  add('Checks:');
  for (const check of result.checks) {
    const tag = check.level === 'ok' ? 'ok' : check.level === 'warn' ? 'warn' : 'fail';
    add(`[${tag}] ${check.label}${check.detail ? `: ${check.detail}` : ''}`);
  }
  add('');
  if (result.interfaces && result.interfaces.available && result.interfaces.interfaces.length) {
    add('Interfaces:');
    for (const iface of result.interfaces.interfaces.slice(0, 12)) {
      const addrs = iface.addresses.map((a) => `${a.address}${a.prefixlen == null ? '' : `/${a.prefixlen}`}`).join(', ');
      add(`- ${iface.name}${iface.up ? ' up' : ' down'}${addrs ? ` ${addrs}` : ''}`);
    }
    add('');
  }
  add('Egress configuration:');
  add(formatEgressConfig(result.egress.config).split('\n').map((l) => `- ${l}`).join('\n'));
  if (result.probes) {
    add('');
    add('Probes:');
    const show = (label, probe) => {
      if (!probe) return;
      if (probe.ok) add(`- ${label}: ok exit=${probe.ip || 'unknown'}${probe.warp ? ` warp=${probe.warp}` : ''}${probe.loc ? ` loc=${probe.loc}` : ''}`);
      else add(`- ${label}: failed${probe.reason ? ` (${probe.reason})` : ''}`);
    };
    show('direct', result.probes.direct);
    show('WARP', result.probes.warp);
    show('dedicated proxy', result.probes.egressProxy);
  } else {
    add('');
    add('Probes: skipped (use --probe for read-only trace verification)');
  }
  add('');
  add(`Result: ${result.ok ? (result.status === 'ok' ? 'OK' : 'unverified (warnings)') : 'FAILED'}`);
  return lines.join('\n');
}
