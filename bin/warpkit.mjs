#!/usr/bin/env node
// Terminal entry point for WARP Kit on Linux.

import { runCli } from '../lib/warpkit-cli.mjs';

runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((e) => {
    process.stderr.write(`warpkit: ${e && e.message ? e.message : String(e)}\n`);
    process.exitCode = 1;
  });
