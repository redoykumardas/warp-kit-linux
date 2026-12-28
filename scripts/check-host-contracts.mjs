// Host dependency contract check run in CI after installing the pinned
// @opencode/plugin dependency. GUI/TUI rendering still requires a real
// OpenCode host and is covered by the manual checklist in docs/OPERATIONS.md;
// this script verifies the loadable package/API surface we depend on.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

const require = createRequire(import.meta.url)
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

let installed
try {
  installed = require('@opencode/plugin/package.json')
} catch (error) {
  console.error('contract check requires the pinned @opencode/plugin dependency; run npm install first')
  throw error
}
assert.equal(installed.version, pkg.dependencies['@opencode/plugin'], 'installed @opencode/plugin must match the pinned dependency')

const plugin = require('@opencode/plugin')
assert.equal(typeof plugin.defineWindow, 'function', '@opencode/plugin must export defineWindow for gui/init.js')

const rpc = require('@opencode/plugin/rpc')
assert.equal(typeof rpc.Rpc?.define, 'function', '@opencode/plugin/rpc must export Rpc.define')

// Loading rpc.cjs with the real host RPC package proves the schema definitions
// are accepted by the installed contract version.
const contract = require('../rpc.cjs')
assert.equal(typeof contract, 'object')
assert.ok(contract.WarpControl && typeof contract.WarpControl === 'object', 'rpc.cjs must export WarpControl')

// The TUI module must at least resolve against the installed package.
require.resolve('@opencode/plugin/tui')

// Peer UI packages are optional (documented limitation) but report their
// presence so CI logs are explicit about what was/was not checked.
for (const name of ['@opentui/core', '@opentui/solid', 'solid-js']) {
  try {
    require.resolve(name)
    console.log(`host contract: ${name} present`)
  } catch (_) {
    console.log(`host contract: ${name} not installed (optional; TUI render remains manual)`)
  }
}
console.log(`host contract OK (@opencode/plugin ${installed.version})`)
