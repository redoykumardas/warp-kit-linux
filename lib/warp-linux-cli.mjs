#!/usr/bin/env node
// Linux helper CLI used by the plugin for detached/elevated work:
//   status | dry | apply | restore | rotate | restart

import { errMsg, modeArg } from './warp-linux-common.mjs';
import { runApplySync, runDry, runRestoreSync, runStatus } from './warp-linux-reset.mjs';
import { runRestartCommand, runRotateCommand } from './warp-linux-usage.mjs';

function parseArgs(argv) {
  const command = argv[0] || '';
  const opts = {};
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--mode') opts.mode = argv[++i];
    else if (arg === '--proxy') opts.proxy = argv[++i];
    else if (arg === '--id' || arg === '--restore-id') opts.restoreId = argv[++i];
    else if (arg === '--force-rotate') opts.forceRotate = true;
    else if (arg === '--no-close' || arg === '--noclose') opts.noClose = true;
    else if (arg === '--use-local-proxy') opts.useLocalProxy = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return { command, opts };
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
      const r = runApplySync({
        mode: opts.mode,
        proxy: opts.proxy,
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
        'Usage: warp-linux-cli.mjs <status|dry|apply|restore|rotate|restart> [options]',
        2,
      );
  }
}

try {
  // Validate an explicitly passed mode before doing anything else.
  if (process.argv.includes('--mode')) {
    const i = process.argv.indexOf('--mode');
    modeArg(process.argv[i + 1]);
  }
  main();
} catch (e) {
  finish(`warpkit: ${errMsg(e)}`, 2);
}
