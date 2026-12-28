#!/usr/bin/env node
// Linux helper CLI used by the plugin for detached/elevated work:
//   status | dry | apply | restore | rotate | restart
// `rotate`/`restart` are explicit route-maintenance entry points; they never
// probe provider quotas or rotate to evade provider limits.
// `apply --proxy-stdin` reads the proxy URL (including credentials) from
// stdin so credentials never appear in process argv.

import fs from 'node:fs';
import { errMsg } from './warp-linux-common.mjs';
import { runApplySync, runDry, runRestoreSync, runStatus } from './warp-linux-reset.mjs';
import { runRestartCommand, runRotateCommand } from './warp-linux-usage.mjs';

function optionValue(argv, index, arg) {
  const value = argv[index + 1];
  if (value == null || value === '' || value.startsWith('--')) {
    throw new Error(`missing value for ${arg}`);
  }
  return value;
}

function parseArgs(argv) {
  const command = argv[0] || '';
  const opts = {};
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--mode') opts.mode = optionValue(argv, i++, arg);
    else if (arg === '--proxy') opts.proxy = optionValue(argv, i++, arg);
    else if (arg === '--proxy-stdin') opts.proxyStdin = true;
    else if (arg === '--id' || arg === '--restore-id') opts.restoreId = optionValue(argv, i++, arg);
    else if (arg === '--no-close' || arg === '--noclose') opts.noClose = true;
    else if (arg === '--use-local-proxy') opts.useLocalProxy = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (opts.proxyStdin && opts.proxy != null) throw new Error('use either --proxy or --proxy-stdin, not both');
  return { command, opts };
}

function readProxyStdin() {
  let text;
  try {
    text = requireStdin();
  } catch (e) {
    throw new Error(`could not read proxy from stdin: ${errMsg(e)}`);
  }
  const line = String(text || '').split(/\r?\n/)[0].trim();
  if (!line) throw new Error('empty proxy on stdin');
  if (line.length > 4096) throw new Error('proxy on stdin is too long');
  return line;
}

function requireStdin() {
  return fs.readFileSync(0, 'utf8');
}

function finish(text, code) {
  if (text != null && text !== '') {
    process.stdout.write(String(text).replace(/\s+$/, '') + '\n');
  }
  process.exitCode = code;
}

function isRoot() {
  return typeof process.getuid !== 'function' || process.getuid() === 0;
}

function main() {
  const { command, opts } = parseArgs(process.argv.slice(2));
  switch (command) {
    case 'status': {
      const r = runStatus();
      finish(r.text, r.ok ? 0 : 1);
      return;
    }
    case 'dry': {
      try {
        const r = runDry({ mode: opts.mode, proxy: opts.proxy });
        finish(r.text, r.ok ? 0 : 1);
      } catch (e) {
        finish(`warpkit: ${errMsg(e)}`, 2);
      }
      return;
    }
    case 'apply': {
      if (!isRoot()) {
        finish('warpkit: apply must run as root (use sudo or the plugin, which elevates).', 2);
        return;
      }
      let proxy = opts.proxy;
      if (opts.proxyStdin) proxy = readProxyStdin();
      const r = runApplySync({
        mode: opts.mode,
        proxy,
        requireRoot: true,
        env: process.env,
      });
      finish(r.text, r.ok ? 0 : r.code || 1);
      return;
    }
    case 'restore': {
      if (!isRoot()) {
        finish('warpkit: restore must run as root (use sudo or the plugin, which elevates).', 2);
        return;
      }
      const r = runRestoreSync({
        restoreId: opts.restoreId,
        requireRoot: true,
        env: process.env,
      });
      finish(r.text, r.ok ? 0 : r.code || 1);
      return;
    }
    case 'rotate': {
      const r = runRotateCommand({
        mode: opts.mode || 'KeysOnly',
        proxy: opts.proxy,
        useLocalProxy: Boolean(opts.useLocalProxy),
        env: process.env,
      });
      finish(r.text, r.ok ? 0 : r.code || 1);
      return;
    }
    case 'restart': {
      const r = runRestartCommand({
        mode: opts.mode || 'Full',
        proxy: opts.proxy,
        useLocalProxy: Boolean(opts.useLocalProxy),
        env: process.env,
      });
      finish(r.text, r.ok ? 0 : r.code || 1);
      return;
    }
    default:
      finish(
        'Usage: warp-linux-cli.mjs <status|dry|apply|restore|rotate|restart> [options] (rotate/restart = explicit route maintenance)',
        2,
      );
  }
}

try {
  main();
} catch (e) {
  finish(`warpkit: ${errMsg(e)}`, 2);
}
