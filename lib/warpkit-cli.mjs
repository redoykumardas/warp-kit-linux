// Terminal CLI for WARP Kit on Linux.
//
// `bin/warpkit.mjs` is the executable entry point. The heavy lifting stays in
// the same backend modules the OpenCode plugin uses, so terminal commands and
// plugin tools share state, backups, redaction and the reset lock.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  commandPath,
  detectWarpProxyPort,
  errMsg,
  execCmd,
  findNode,
  findOpencode,
  getPaths,
  modeArg,
  redact,
  resolveProxy,
  restoreIdArg,
  resultText,
  serviceActive,
  systemctlName,
  installedHelperPath,
  validateInstalledHelper,
  warpCliName,
  warpStatusJson,
} from './warp-linux-common.mjs';
import { runApplySync, runDry, runRestoreSync, runStatus } from './warp-linux-reset.mjs';
import { runRestartCommand, runRotateCommand } from './warp-linux-usage.mjs';
import {
  readState,
  setAutoReset,
  setProviderFallback,
  setEgressConfig,
  DEFAULT_EGRESS_CONFIG,
} from './store.mjs';
import { resolveAuthorizedFallback } from './provider-policy.mjs';
import {
  listProviderCooldowns,
  clearProviderCooldown,
  clearAllProviderHealth,
  formatDuration,
} from './provider-health.mjs';
import {
  auditNetwork,
  formatEgressConfig,
  formatNetworkAudit,
  sanitizeProxyUrl,
} from './network-audit.mjs';

const INSTALL_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const HELP = `warpkit - terminal controls for WARP Kit on Linux

Usage:
  warpkit <command> [options]

Commands:
  status                 Show WARP status, registration, service and auto-reset state
  reset                  Explicit route maintenance: refresh WARP keys/route in place (OpenCode stays open)
  reset --full           Explicit route maintenance: full WARP apply with fresh registration (needs root)
  dry-run                Show what a full apply would do (changes nothing)
  apply [--mode <M>]     Apply explicit WARP route maintenance (needs root; M: Full, KeysOnly, IdentityOnly)
  restore [last|<id>]    Restore a WARP backup (needs root; default: last)
  restart                Explicit route maintenance that closes only this OpenCode process, then reopens it (asks first)
  on | off | toggle      Turn automatic provider-cooldown recovery on/off (never rotates WARP)
  auto [on|off|toggle]   Show or change automatic provider-cooldown recovery
  fallback ...           Show or configure the explicit provider/model fallback allowlist
  network [--probe]      Read-only interface/route/DNS/proxy/egress audit (never edits host config)
  egress [set ...]       Show or configure validated dedicated-egress expectations
  provider [clear ...]   Show active provider cooldowns or clear recorded cooldown entries
  doctor                 Check Node, WARP, OpenCode and plugin configuration
  logs                   Show recent provider-cooldown and route-maintenance logs
  version                Print the WARP Kit version
  help                   Show this help

Options:
  --mode <M>       Full, KeysOnly, or IdentityOnly (apply, dry-run, restart)
  --proxy <url>    WARP local proxy URL (default: http://127.0.0.1:40000)
  --full           With reset: fresh WARP registration (same as apply --mode Full)
  --id <id>        With restore: backup id or "last" (also --restore-id)
  --lines <n>      With logs: number of lines to show (default: 40)
  --probe          With network: run bounded read-only direct/WARP/egress trace probes
  --json           With network: print the structured audit result
  --mode <m>       With egress set: direct, gateway, or proxy
  --gateway <g>    With egress set: dedicated interface/gateway name (or "none")
  --proxy <url>    With egress set: dedicated proxy URL (or "none")
  --expect-ip <ip> With egress set: expected exit IPv4/IPv6 (or "none")
  --no-verify      With egress set: do not require verification
  -y, --yes        Skip the restart confirmation prompt

Examples:
  warpkit status
  warpkit reset
  warpkit off
  warpkit on
  warpkit reset --full
  warpkit fallback on opencode/other-model
  warpkit network --probe
  warpkit egress set --mode proxy --proxy http://proxy.example:8080 --expect-ip 203.0.113.10
  warpkit provider
  warpkit doctor
`;

class CliError extends Error {
  constructor(message, code = 2) {
    super(message);
    this.name = 'CliError';
    this.code = code;
  }
}

function checked(fn) {
  try {
    return fn();
  } catch (e) {
    throw new CliError(errMsg(e));
  }
}

function parseOptions(args, spec = {}) {
  const valueOpts = new Map(Object.entries(spec.values || {}));
  const flagOpts = new Map(Object.entries(spec.flags || {}));
  const out = { _: [] };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      out._.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq === -1 ? arg : arg.slice(0, eq);
      if (valueOpts.has(key)) {
        const name = valueOpts.get(key);
        let value;
        if (eq !== -1) {
          value = arg.slice(eq + 1);
        } else {
          if (i + 1 >= args.length) throw new CliError(`option ${key} requires a value`);
          value = args[++i];
        }
        if (value === '') throw new CliError(`option ${key} requires a value`);
        out[name] = value;
      } else if (flagOpts.has(key)) {
        if (eq !== -1) throw new CliError(`option ${key} does not take a value`);
        out[flagOpts.get(key)] = true;
      } else {
        throw new CliError(`unknown option: ${key}`);
      }
    } else if (arg.startsWith('-') && arg !== '-') {
      if (flagOpts.has(arg)) out[flagOpts.get(arg)] = true;
      else throw new CliError(`unknown option: ${arg}`);
    } else {
      out._.push(arg);
    }
  }
  return out;
}

function assertNoExtra(parsed, maxPositional = 0) {
  if (parsed._.length > maxPositional) {
    throw new CliError(`unexpected argument: ${parsed._[maxPositional]}`);
  }
}

function shellQuote(value) {
  const text = String(value);
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

function packageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return String(pkg.version || 'unknown');
  } catch (_) {
    return 'unknown';
  }
}

function isRoot() {
  return typeof process.getuid !== 'function' || process.getuid() === 0;
}

function makeContext(argv, opts) {
  const env = opts.env || process.env;
  const stdin = opts.stdin || process.stdin;
  const stdinIsTTY = opts.isTTY == null ? Boolean(stdin && stdin.isTTY) : Boolean(opts.isTTY);

  const writeOut = (text) => {
    if (!opts.stdout) return process.stdout.write(text);
    return typeof opts.stdout === 'function' ? opts.stdout(text) : opts.stdout.write(text);
  };
  const writeErr = (text) => {
    if (!opts.stderr) return process.stderr.write(text);
    return typeof opts.stderr === 'function' ? opts.stderr(text) : opts.stderr.write(text);
  };
  const outLine = (text = '') => writeOut(`${String(text).replace(/\r?\n$/, '')}\n`);
  const errLine = (text = '') => writeErr(`${String(text).replace(/\r?\n$/, '')}\n`);

  return {
    argv,
    env,
    opts,
    stdin,
    stdinIsTTY,
    writeOut,
    writeErr,
    outLine,
    errLine,
  };
}

async function askConfirm(question, ctx) {
  if (typeof ctx.opts.confirm === 'function') {
    return Boolean(await ctx.opts.confirm(question));
  }
  if (!ctx.stdinIsTTY) return false;
  const { createInterface } = await import('node:readline');
  return new Promise((resolve) => {
    const rl = createInterface({ input: ctx.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(/^(?:y|yes)$/i.test(String(answer).trim()));
    });
  });
}

function manualElevatedCommand(node, helper, helperArgs, secretStdin = false) {
  const line = ['sudo', node, helper, ...helperArgs].map(shellQuote).join(' ');
  return secretStdin
    ? `${line}\n  (proxy credentials are read from stdin; pipe them without putting them on the command line)`
    : line;
}

async function elevate(helperArgs, ctx, opts = {}) {
  const node = findNode(ctx.env);
  if (!node) {
    ctx.errLine('warpkit: node executable not found for the WARP helper.');
    return 1;
  }
  const installedHelper = installedHelperPath(ctx.env);

  // Injected test seam: lets tests inspect exact elevation argv/stdin without
  // executing sudo. Real elevation always validates the root-owned helper
  // immediately below.
  if (typeof ctx.opts.spawnElevated === 'function') {
    const res = await ctx.opts.spawnElevated({
      node,
      helper: installedHelper,
      args: helperArgs,
      input: opts.input,
      env: ctx.env,
    });
    if (res && res.stdout) ctx.writeOut(String(res.stdout));
    if (res && res.stderr) ctx.writeErr(String(res.stderr));
    if (typeof res === 'number') return res;
    return res && res.status != null ? res.status : 0;
  }

  const trust = validateInstalledHelper(ctx.env);
  if (!trust.ok || !trust.node) {
    ctx.errLine('warpkit: this WARP action needs root privileges.');
    ctx.errLine(`warpkit: ${trust.reason || 'root-owned helper is not installed or is unsafe'}`);
    ctx.errLine('Root elevation only runs the root-owned helper installed by the WARP Kit installer');
    ctx.errLine('(under /usr/local/lib/warp-kit-linux/lib, owned by root, not group/world writable).');
    ctx.errLine('Re-run the quick installer to install/refresh the root-owned helper.');
    return 2;
  }
  const helper = trust.script;
  const privilegedNode = trust.node;

  const manual = manualElevatedCommand(privilegedNode, helper, helperArgs, Boolean(opts.input));
  const sudo = commandPath('sudo', ctx.env);
  if (!sudo || !ctx.stdinIsTTY) {
    ctx.errLine('warpkit: this WARP action needs root privileges.');
    ctx.errLine('Run this in a terminal and enter your sudo password when prompted:');
    ctx.errLine(`  ${manual}`);
    return 2;
  }

  const spawnOpts = {
    stdio: opts.input != null ? ['pipe', 'inherit', 'inherit'] : 'inherit',
    env: ctx.env,
  };
  if (opts.input != null) spawnOpts.input = opts.input;
  const res = spawnSync(sudo, ['--', privilegedNode, helper, ...helperArgs], spawnOpts);
  if (res.error) {
    ctx.errLine(`warpkit: failed to run sudo: ${errMsg(res.error)}`);
    return 1;
  }
  if (res.status == null) {
    ctx.errLine('warpkit: elevated action was interrupted.');
    return 1;
  }
  return res.status;
}

function runStreaming(fn, ctx) {
  let streamed = false;
  const onLine =
    ctx.opts.stream === false
      ? undefined
      : (line) => {
          streamed = true;
          ctx.outLine(line);
        };
  const result = fn(onLine);
  if (!streamed && result.text) ctx.outLine(result.text);
  if (result.code != null) return result.code;
  return result.ok ? 0 : 1;
}

function cooldownSummary(state, now = Date.now()) {
  const active = listProviderCooldowns(now);
  if (!active.length) return 'none';
  return active
    .map((entry) => `${entry.key} LIMITED until ${new Date(entry.until).toISOString()} (${formatDuration(entry.remainingMs)})`)
    .join('; ');
}

function cmdStatus(args, ctx) {
  const parsed = parseOptions(args);
  assertNoExtra(parsed);
  const state = readState();
  const result = runStatus({ env: ctx.env });
  ctx.outLine(
    [
      `Auto-reset: ${state.autoReset ? 'ON' : 'OFF'}`,
      `Prompt packs auto-apply: ${state.autoApply ? 'ON' : 'OFF'}`,
      `Provider cooldowns: ${cooldownSummary(state)}`,
      `Egress mode: ${state.egress.mode}`,
      result.text,
    ].join('\n'),
  );
  return result.ok ? 0 : 1;
}

function applyAutoReset(change, ctx) {
  const state = readState();
  let next;
  if (change === 'on') next = true;
  else if (change === 'off') next = false;
  else if (change === 'toggle') next = !state.autoReset;
  else throw new CliError(`invalid auto value: ${change} (use on|off|toggle)`);
  const value = setAutoReset(next);
  ctx.outLine(
    value
      ? 'Auto-reset: ON (provider quotas are respected; sessions wait for documented cooldowns and WARP is not rotated to evade limits).'
      : 'Auto-reset: OFF (automatic quota cooldown recovery is disabled).',
  );
  return 0;
}

function cmdAuto(args, ctx) {
  const parsed = parseOptions(args);
  assertNoExtra(parsed, 1);
  if (!parsed._.length) {
    ctx.outLine(`Auto-reset: ${readState().autoReset ? 'ON' : 'OFF'}`);
    return 0;
  }
  return applyAutoReset(String(parsed._[0]).toLowerCase(), ctx);
}

function textFallback(state) {
  const fallback = state.providerFallback || { enabled: false, models: [] };
  return `Provider fallback: ${fallback.enabled ? 'ON' : 'OFF'}${
    fallback.models && fallback.models.length ? ` (${fallback.models.join(', ')})` : ''
  }`;
}

function cmdFallback(args, ctx) {
  const parsed = parseOptions(args);
  if (!parsed._.length) {
    const state = readState();
    ctx.outLine(textFallback(state));
    const pick = resolveAuthorizedFallback(state, '');
    ctx.outLine(pick ? `First authorized fallback: ${pick}` : 'No authorized fallback is active.');
    return 0;
  }
  const action = String(parsed._[0]).toLowerCase();
  if (action === 'off') {
    assertNoExtra(parsed, 1);
    setProviderFallback(false, readState().providerFallback ? readState().providerFallback.models : []);
    ctx.outLine('Provider fallback: OFF (authorized fallback disabled; provider cooldown waits are unaffected).');
    return 0;
  }
  if (action === 'on') {
    const models = parsed._.slice(1).map(String);
    if (!models.length) throw new CliError('fallback on requires at least one explicitly authorized model id');
    const saved = setProviderFallback(true, models);
    ctx.outLine(`Provider fallback: ON (${saved.models.join(', ')})`);
    return 0;
  }
  throw new CliError(`invalid fallback action: ${parsed._[0]} (use on <model...>|off)`);
}

function cmdReset(args, ctx) {
  const parsed = parseOptions(args, { flags: { '--full': 'full' } });
  assertNoExtra(parsed);
  if (parsed.full) {
    return cmdApply(['--mode', 'Full'], ctx);
  }
  return runStreaming(
    (onLine) => runRotateCommand({ mode: 'KeysOnly', env: ctx.env, onLine }),
    ctx,
  );
}

function cmdDryRun(args, ctx) {
  const parsed = parseOptions(args, {
    values: { '--mode': 'mode', '--proxy': 'proxy' },
  });
  assertNoExtra(parsed);
  const mode = checked(() => modeArg(parsed.mode));
  const proxy = checked(() => resolveProxy(parsed.proxy, ctx.env));
  const result = runDry({ mode, proxy: proxy.raw, env: ctx.env });
  if (result.text) ctx.outLine(result.text);
  return result.ok ? 0 : 1;
}

async function readSecretLine(ctx) {
  let text = '';
  const stream = ctx.stdin;
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    throw new CliError('could not read proxy from stdin');
  }
  for await (const chunk of stream) {
    text += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (text.length > 4096) break;
  }
  return String(text).split(/\r?\n/)[0].trim();
}

async function cmdApply(args, ctx) {
  const parsed = parseOptions(args, {
    values: { '--mode': 'mode', '--proxy': 'proxy' },
    flags: { '--proxy-stdin': 'proxyStdin' },
  });
  assertNoExtra(parsed);
  if (parsed.proxyStdin && parsed.proxy != null) {
    throw new CliError('use either --proxy or --proxy-stdin, not both');
  }
  const mode = checked(() => modeArg(parsed.mode));

  if (isRoot()) {
    let proxyRaw;
    if (parsed.proxyStdin) {
      const line = await readSecretLine(ctx);
      if (!line) throw new CliError('empty proxy on stdin');
      if (line.length > 4096) throw new CliError('proxy on stdin is too long');
      const checkedProxy = checked(() => resolveProxy(line, ctx.env));
      proxyRaw = checkedProxy.raw;
    } else {
      proxyRaw = checked(() => resolveProxy(parsed.proxy, ctx.env)).raw;
    }
    const result = runApplySync({
      mode,
      proxy: proxyRaw,
      env: ctx.env,
      requireRoot: true,
    });
    if (result.text) ctx.outLine(result.text);
    return result.ok ? 0 : result.code || 1;
  }

  if (parsed.proxyStdin) {
    throw new CliError('--proxy-stdin is only accepted by the elevated root helper');
  }
  const proxy = checked(() => resolveProxy(parsed.proxy, ctx.env));
  const hasCredentials = Boolean(proxy.url.username || proxy.url.password);
  if (hasCredentials) {
    // Hand the full proxy URL (including credentials) to the root helper via
    // stdin only; argv and environment stay credential-free.
    return elevate(['apply', '--mode', mode, '--proxy-stdin'], ctx, { input: `${proxy.raw}\n` });
  }
  return elevate(['apply', '--mode', mode, '--proxy', proxy.display], ctx);
}

function cmdRestore(args, ctx) {
  const parsed = parseOptions(args, {
    values: { '--id': 'restoreId', '--restore-id': 'restoreId' },
  });
  assertNoExtra(parsed, 1);
  const positional = parsed._.length ? String(parsed._[0]) : null;
  if (parsed.restoreId != null && positional != null && parsed.restoreId !== positional) {
    throw new CliError('restore id was given both as an argument and as an option');
  }
  const restoreId = checked(() => restoreIdArg(parsed.restoreId != null ? parsed.restoreId : positional));

  if (isRoot()) {
    const result = runRestoreSync({ restoreId, env: ctx.env, requireRoot: true });
    if (result.text) ctx.outLine(result.text);
    return result.ok ? 0 : result.code || 1;
  }
  return elevate(['restore', '--id', restoreId], ctx);
}

async function cmdRestart(args, ctx) {
  const parsed = parseOptions(args, {
    values: { '--mode': 'mode' },
    flags: { '--yes': 'yes', '-y': 'yes' },
  });
  assertNoExtra(parsed);
  const mode = checked(() => modeArg(parsed.mode));

  if (!parsed.yes) {
    if (!ctx.stdinIsTTY && typeof ctx.opts.confirm !== 'function') {
      throw new CliError('restart closes the targeted OpenCode process and needs confirmation; re-run with --yes.');
    }
    const ok = await askConfirm(
      'This closes only the OpenCode process that launched it, refreshes the WARP route, then reopens OpenCode. Continue? [y/N] ',
      ctx,
    );
    if (!ok) {
      ctx.outLine('Cancelled.');
      return 1;
    }
  }

  return runStreaming(
    (onLine) => runRestartCommand({ mode, env: ctx.env, onLine }),
    ctx,
  );
}

function stripLogTail(text, count) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-count);
}

function fileMtime(file) {
  try {
    // Never treat symlinks or non-regular files as logs.
    const st = fs.lstatSync(file);
    return st.isFile() && !st.isSymbolicLink() ? st.mtimeMs : null;
  } catch (_) {
    return null;
  }
}

function recentLogFiles(dir, pattern, limit) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (_) {
    return [];
  }
  const files = [];
  for (const name of names) {
    if (!pattern.test(name)) continue;
    const file = path.join(dir, name);
    const mtime = fileMtime(file);
    if (mtime != null) files.push({ file, mtime });
  }
  files.sort((a, b) => b.mtime - a.mtime);
  return files.slice(0, limit);
}

function cmdLogs(args, ctx) {
  const parsed = parseOptions(args, { values: { '--lines': 'lines' } });
  assertNoExtra(parsed);
  let lineCount = 40;
  if (parsed.lines != null) {
    lineCount = Number(parsed.lines);
    if (!Number.isInteger(lineCount) || lineCount < 1 || lineCount > 500) {
      throw new CliError('--lines must be an integer between 1 and 500');
    }
  }

  const paths = getPaths(ctx.env);
  const candidates = [];
  const autoLog = path.join(paths.privateLogDir, 'auto.log');
  const autoMtime = fileMtime(autoLog);
  if (autoMtime != null) candidates.push({ file: autoLog, mtime: autoMtime });
  candidates.push(...recentLogFiles(paths.privateLogDir, /^reset-.*\.log$/i, 2));
  candidates.push(...recentLogFiles(paths.privateLogDir, /^opencode-launch\.log$/i, 1));
  candidates.push(...recentLogFiles(paths.logsDir, /^(?:warp-reset|warpkit-warp-restore)-.*\.log$/i, 1));

  const seen = new Set();
  const files = candidates
    .filter((item) => {
      if (seen.has(item.file)) return false;
      seen.add(item.file);
      return true;
    })
    .sort((a, b) => b.mtime - a.mtime);

  if (!files.length) {
    ctx.outLine('No WARP Kit logs found yet.');
    return 0;
  }

  ctx.outLine('WARP Kit logs');
  for (const item of files) {
    ctx.outLine('');
    ctx.outLine(`==> ${item.file} (last ${lineCount} lines) <==`);
    let raw;
    try {
      raw = fs.readFileSync(item.file, 'utf8');
    } catch (e) {
      ctx.outLine(`(unreadable: ${errMsg(e)})`);
      continue;
    }
    const tail = stripLogTail(raw, lineCount);
    ctx.outLine(tail.length ? redact(tail.join('\n')) : '(empty)');
  }
  return 0;
}

function checkPluginConfig(env) {
  const home = env.HOME || os.homedir();
  const configBase = env.XDG_CONFIG_HOME || path.join(home, '.config');
  const file = path.join(configBase, 'opencode', 'opencode.json');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return { ok: false, detail: `not found (${file})` };
  }
  let config;
  try {
    config = JSON.parse(raw);
  } catch (e) {
    return { ok: false, detail: `invalid JSON in ${file}: ${errMsg(e)}` };
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { ok: false, detail: `invalid config in ${file}` };
  }
  const plugins = [
    ...(Array.isArray(config.plugins) ? config.plugins : []),
    ...(Array.isArray(config.plugin) ? config.plugin : []),
  ];
  const listed = plugins.some((entry) => {
    let spec = null;
    if (typeof entry === 'string') spec = entry;
    else if (Array.isArray(entry) && typeof entry[0] === 'string') spec = entry[0];
    else if (entry && typeof entry === 'object' && typeof entry.package === 'string') spec = entry.package;
    if (!spec) return false;
    if (/warp-kit-linux/i.test(spec)) return true;
    if (/^file:\/\//i.test(spec)) {
      try {
        if (path.resolve(fileURLToPath(spec)) === INSTALL_ROOT) return true;
      } catch (_) {}
    }
    const expanded = spec.replace(/^~(?=$|\/)/, home);
    return path.resolve(expanded) === INSTALL_ROOT;
  });
  if (!listed) {
    return { ok: false, detail: `${INSTALL_ROOT} is not listed in plugins (${file})` };
  }
  return { ok: true, detail: file };
}

function cmdNetwork(args, ctx) {
  const parsed = parseOptions(args, {
    flags: { '--probe': 'probe', '--json': 'json' },
  });
  assertNoExtra(parsed, 1);
  if (parsed._.length && String(parsed._[0]).toLowerCase() !== 'audit' && String(parsed._[0]).toLowerCase() !== 'status') {
    throw new CliError(`invalid network action: ${parsed._[0]} (use audit)`);
  }
  const state = readState();
  const result = auditNetwork({
    env: ctx.env,
    state,
    probe: Boolean(parsed.probe),
  });
  if (parsed.json) ctx.outLine(JSON.stringify(result, null, 2));
  else ctx.outLine(formatNetworkAudit(result));
  return result.ok ? 0 : 1;
}

function cmdEgress(args, ctx) {
  const action = args.length ? String(args[0]).toLowerCase() : 'show';
  const rest = args.slice(1);
  if (action === 'show' || action === '') {
    const parsed = parseOptions(rest);
    assertNoExtra(parsed);
    ctx.outLine(formatEgressConfig(readState().egress));
    ctx.outLine('Run "warpkit network --probe" to verify the configured egress (read-only).');
    return 0;
  }
  if (action === 'reset') {
    const parsed = parseOptions(rest);
    assertNoExtra(parsed);
    const saved = checked(() => setEgressConfig({ ...DEFAULT_EGRESS_CONFIG }));
    ctx.outLine(formatEgressConfig(saved));
    return 0;
  }
  if (action === 'set') {
    const parsed = parseOptions(rest, {
      values: {
        '--mode': 'mode',
        '--gateway': 'gateway',
        '--proxy': 'proxy',
        '--proxy-url': 'proxy',
        '--expect-ip': 'expectIp',
        '--expected-ip': 'expectIp',
      },
      flags: { '--no-verify': 'noVerify', '--verify': 'verify' },
    });
    assertNoExtra(parsed, 0);
    const patch = {};
    if (parsed.mode != null) patch.mode = String(parsed.mode).toLowerCase();
    if (parsed.gateway != null) patch.dedicatedGateway = /^(?:none|-)$/i.test(parsed.gateway) ? '' : parsed.gateway;
    if (parsed.proxy != null) patch.proxyUrl = /^(?:none|-)$/i.test(parsed.proxy) ? '' : parsed.proxy;
    if (parsed.expectIp != null) patch.expectedExitIp = /^(?:none|-)$/i.test(parsed.expectIp) ? '' : parsed.expectIp;
    if (parsed.noVerify) patch.requireVerification = false;
    if (parsed.verify) patch.requireVerification = true;
    if (!Object.keys(patch).length) {
      throw new CliError('egress set needs at least one option (--mode, --gateway, --proxy, --expect-ip, --no-verify)');
    }
    const saved = checked(() => setEgressConfig(patch));
    ctx.outLine(formatEgressConfig(saved));
    return 0;
  }
  throw new CliError(`invalid egress action: ${args[0]} (use show|set|reset)`);
}

function cmdProvider(args, ctx) {
  const first = args.length ? String(args[0]).toLowerCase() : 'show';
  if (first === 'show' || first === 'status') {
    const parsed = parseOptions(args.slice(1), { flags: { '--all': 'all' } });
    assertNoExtra(parsed);
    const entries = listProviderCooldowns(Date.now(), { includeExpired: Boolean(parsed.all) });
    if (!entries.length) {
      ctx.outLine(parsed.all ? 'No provider cooldown records found.' : 'No active provider cooldowns.');
      return 0;
    }
    ctx.outLine('Provider cooldowns:');
    for (const entry of entries) {
      const stateLabel = entry.active
        ? `LIMITED until ${new Date(entry.until).toISOString()} (${formatDuration(entry.remainingMs)})`
        : `expired ${new Date(entry.until).toISOString()}`;
      ctx.outLine(`- ${entry.key}: ${stateLabel} [${entry.kind || 'unknown'}${entry.reason ? `/${entry.reason}` : ''}]`);
    }
    return 0;
  }
  if (first === 'clear') {
    const parsed = parseOptions(args.slice(1));
    assertNoExtra(parsed, 1);
    const target = parsed._.length ? String(parsed._[0]) : '';
    if (!target) throw new CliError('provider clear needs a key or "all"');
    if (/^(?:all|everything)$/i.test(target)) {
      const existed = clearAllProviderHealth();
      ctx.outLine(existed ? 'Cleared all recorded provider cooldowns.' : 'No provider cooldown records to clear.');
      return 0;
    }
    const removed = clearProviderCooldown(target);
    ctx.outLine(removed ? `Cleared provider cooldown for ${target}.` : `No provider cooldown record for ${target}.`);
    return 0;
  }
  throw new CliError(`invalid provider action: ${args[0]} (use show|clear)`);
}

function cmdDoctor(args, ctx) {
  const parsed = parseOptions(args);
  assertNoExtra(parsed);
  const { env } = ctx;
  const checks = [];
  const add = (level, label, detail) => {
    checks.push({ level, label, detail });
    const tag = level === 'ok' ? '[ok]' : level === 'warn' ? '[warn]' : '[fail]';
    ctx.outLine(`${tag} ${label}${detail ? `: ${detail}` : ''}`);
  };

  ctx.outLine('WARP Kit doctor');
  const nodeMajor = Number(String(process.versions.node).split('.')[0]);
  add(
    nodeMajor >= 18 ? 'ok' : 'fail',
    'Node.js',
    nodeMajor >= 18 ? process.version : `${process.version} (need >=18)`,
  );

  const cli = commandPath(warpCliName(env), env);
  add(cli ? 'ok' : 'fail', 'warp-cli', cli || 'not found on PATH');

  const svc = serviceActive(env);
  if (!svc.known) {
    add('fail', 'warp-svc', svc.text || 'systemctl not found');
  } else if (!svc.active) {
    add('fail', 'warp-svc', `not active (${svc.text || 'inactive'})`);
  } else {
    add('ok', 'warp-svc', 'active');
    const enabled = execCmd(systemctlName(env), ['is-enabled', 'warp-svc'], { env, timeout: 5000 });
    const enabledText = resultText(enabled).split(/\r?\n/)[0].trim();
    if (enabled.ok && /^enabled$/i.test(enabledText)) add('ok', 'warp-svc boot', 'enabled');
    else add('warn', 'warp-svc boot', enabledText || (enabled.missing ? 'systemctl not found' : 'not enabled'));
  }

  const status = warpStatusJson({ env, timeout: 10000 });
  if (!status.ok) {
    add('fail', 'WARP status', status.error || 'could not read WARP status');
  } else {
    const value = status.status && status.status.status ? String(status.status.status) : 'unknown';
    if (/^Connected$/i.test(value)) add('ok', 'WARP status', value);
    else add('fail', 'WARP status', value);
  }

  const opencode = findOpencode(env);
  add(opencode ? 'ok' : 'fail', 'opencode CLI', opencode || 'not found');

  const plugin = checkPluginConfig(env);
  add(plugin.ok ? 'ok' : 'fail', 'OpenCode plugin config', plugin.detail);

  const proxyKey = ['HTTPS_PROXY', 'HTTP_PROXY', 'WARP_KIT_PROXY', 'https_proxy', 'http_proxy'].find(
    (key) => env[key],
  );
  if (proxyKey) add('ok', 'Proxy environment', `${proxyKey}=${redact(String(env[proxyKey]))}`);
  else add('warn', 'Proxy environment', 'not set (open a new terminal after install)');

  if (cli) {
    const port = detectWarpProxyPort(env);
    add(
      'ok',
      'WARP proxy mode',
      port ? `127.0.0.1:${port}` : 'not detected (tunnel mode)',
    );
  }

  const state = readState();
  add(
    state.autoReset ? 'ok' : 'warn',
    'Auto-reset',
    state.autoReset ? 'ON' : 'OFF (run: warpkit on)',
  );

  const activeCooldowns = listProviderCooldowns(Date.now());
  if (activeCooldowns.length) {
    add(
      'warn',
      'Provider cooldown',
      activeCooldowns
        .map((entry) => `${entry.key} LIMITED until ${new Date(entry.until).toISOString()} (${formatDuration(entry.remainingMs)})`)
        .join('; '),
    );
  } else {
    add('ok', 'Provider cooldown', 'none active');
  }

  const egress = state.egress || DEFAULT_EGRESS_CONFIG;
  const egressProblem = (egress.mode === 'proxy' && !egress.proxyUrl)
    ? 'mode=proxy requires egress.proxyUrl'
    : (egress.mode === 'gateway' && !egress.dedicatedGateway && !egress.expectedExitIp)
      ? 'mode=gateway requires dedicatedGateway or expectedExitIp'
      : null;
  add(
    egressProblem ? 'fail' : 'ok',
    'Egress config',
    egressProblem || `${egress.mode}${egress.proxyUrl ? ` (proxy ${sanitizeProxyUrl(egress.proxyUrl)})` : ''}${egress.expectedExitIp ? ` (expected exit ${egress.expectedExitIp})` : ''}`,
  );

  const failures = checks.filter((c) => c.level === 'fail').length;
  const warnings = checks.filter((c) => c.level === 'warn').length;
  ctx.outLine('');
  if (failures) {
    ctx.outLine(`Result: ${failures} check(s) failed${warnings ? `, ${warnings} warning(s)` : ''}.`);
  } else {
    ctx.outLine(`Result: healthy${warnings ? ` (${warnings} warning(s))` : ''}.`);
  }
  return failures ? 1 : 0;
}

function cmdVersion(args, ctx) {
  const parsed = parseOptions(args);
  assertNoExtra(parsed);
  ctx.outLine(`warpkit ${packageVersion()}`);
  return 0;
}

const COMMANDS = {
  status: cmdStatus,
  reset: cmdReset,
  keys: cmdReset,
  'dry-run': cmdDryRun,
  dry: cmdDryRun,
  apply: cmdApply,
  restore: cmdRestore,
  restart: cmdRestart,
  auto: cmdAuto,
  fallback: cmdFallback,
  network: cmdNetwork,
  egress: cmdEgress,
  provider: cmdProvider,
  doctor: cmdDoctor,
  logs: cmdLogs,
  version: cmdVersion,
};

export async function runCli(argv = [], opts = {}) {
  const ctx = makeContext(argv, opts);
  const args = ctx.argv.map(String);

  try {
    if (!args.length || ['help', '--help', '-h'].includes(args[0])) {
      ctx.writeOut(HELP);
      return 0;
    }
    if (['version', '--version', '-v'].includes(args[0])) {
      return cmdVersion(args.slice(1), ctx);
    }
    if (args.slice(1).some((arg) => arg === '--help' || arg === '-h')) {
      ctx.writeOut(HELP);
      return 0;
    }

    const command = args[0].toLowerCase();
    if (command === 'on' || command === 'off' || command === 'toggle') {
      const parsed = parseOptions(args.slice(1));
      assertNoExtra(parsed);
      return applyAutoReset(command, ctx);
    }
    const handler = COMMANDS[command];
    if (!handler) {
      ctx.errLine(`warpkit: unknown command: ${args[0]}`);
      ctx.errLine("Run 'warpkit help' for usage.");
      return 2;
    }
    return await handler(args.slice(1), ctx);
  } catch (e) {
    if (e instanceof CliError) {
      ctx.errLine(`warpkit: ${e.message}`);
      return e.code;
    }
    ctx.errLine(`warpkit: ${errMsg(e)}`);
    return 1;
  }
}
