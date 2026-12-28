// Host dependency contract check run in CI after installing the pinned
// @opencode/plugin dependency. GUI/TUI rendering still requires a real
// OpenCode host and is covered by the manual checklist in docs/OPERATIONS.md;
// this script verifies the loadable ESM package/RPC surface and the manifest
// fields from the installed schema that our shipped files depend on.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = fileURLToPath(new URL('..', import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const pinned = pkg.dependencies['@opencode/plugin']
assert.ok(pinned, 'package.json must pin @opencode/plugin')

function findPackageDir(entryUrl, expectedName) {
  let dir = dirname(fileURLToPath(entryUrl))
  for (let i = 0; i < 20; i++) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      try {
        const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
        if (parsed.name === expectedName) return { dir, manifest }
      } catch (_) {}
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

let rootEntryUrl
try {
  rootEntryUrl = import.meta.resolve('@opencode/plugin')
} catch (error) {
  console.error('contract check requires the pinned @opencode/plugin dependency; run npm install first')
  throw error
}
const located = findPackageDir(rootEntryUrl, '@opencode/plugin')
assert.ok(located, 'could not locate installed @opencode/plugin package.json')
const installed = JSON.parse(readFileSync(located.manifest, 'utf8'))
assert.equal(installed.version, pinned, 'installed @opencode/plugin must match the pinned dependency')

// The package is ESM-only (type: module, import-only exports); use dynamic
// import() rather than require().
const host = await import('@opencode/plugin')
assert.equal(typeof host.Rpc?.define, 'function', '@opencode/plugin must expose Rpc.define')
const rpcHost = await import('@opencode/plugin/rpc')
assert.equal(typeof rpcHost.Rpc?.define, 'function', '@opencode/plugin/rpc must export Rpc.define')

// Load rpc.cjs with the real host Rpc.define so the shipped definition is
// validated by the pinned contract version (CommonJS loading is what the host
// requires; this shim just supplies the real ESM module to it).
const contractModule = { exports: {} }
const rpcSource = readFileSync(join(root, 'rpc.cjs'), 'utf8')
vm.runInNewContext(rpcSource, {
  require(id) {
    if (id === '@opencode/plugin/rpc') return { Rpc: rpcHost.Rpc }
    throw new Error(`unexpected require in rpc.cjs: ${id}`)
  },
  module: contractModule,
  exports: contractModule.exports,
})
const contract = contractModule.exports
assert.ok(contract.WarpControl && typeof contract.WarpControl === 'object', 'rpc.cjs must export WarpControl')
for (const method of ['getAutoReset', 'setAutoReset', 'runReset']) {
  assert.ok(contract.WarpControl.methods?.[method], `rpc.cjs WarpControl missing ${method}`)
}
console.log(`host contract: rpc.cjs accepted by @opencode/plugin/rpc (${pinned})`)

// GUI files are Psychoscript plugin assets: the Desktop host provides
// require('@opencode/plugin').defineWindow at runtime, so verify the shipped
// manifest against the package's generated schema rather than Node's ESM root.
const guiDir = join(root, 'gui')
const toml = readFileSync(join(guiDir, 'plugin.toml'), 'utf8')
const tomlValue = (key) => toml.match(new RegExp(`^${key}\\s*=\\s*"([^"]+)"`, 'm'))?.[1]
assert.equal(tomlValue('version'), pkg.version, 'gui/plugin.toml version must match package.json')
const entry = tomlValue('entry')
assert.ok(entry && existsSync(join(guiDir, entry)), 'gui/plugin.toml entry file must exist')
const schemaPath = join(located.dir, 'gui-experimental', 'plugin.schema.json')
assert.ok(existsSync(schemaPath), 'installed @opencode/plugin must ship the GUI manifest schema')
const schema = JSON.parse(readFileSync(schemaPath, 'utf8'))
for (const key of schema.required || []) {
  assert.ok(tomlValue(key), `gui/plugin.toml missing schema-required field ${key}`)
}
console.log('host contract: GUI manifest fields match installed plugin.schema.json')

// TUI entry must resolve. Importing it executes optional peer UI packages
// (@opentui/core, @opentui/solid, solid-js); if they are installed, verify the
// Plugin.define surface too, otherwise report the documented manual limitation.
const tuiEntry = fileURLToPath(import.meta.resolve('@opencode/plugin/tui'))
assert.ok(existsSync(tuiEntry), '@opencode/plugin/tui entry must exist')
try {
  const tui = await import('@opencode/plugin/tui')
  assert.equal(typeof tui.Plugin?.define, 'function', '@opencode/plugin/tui must export Plugin.define')
  console.log('host contract: @opencode/plugin/tui loaded (Plugin.define present)')
} catch (error) {
  if (error?.code === 'ERR_MODULE_NOT_FOUND' || /Cannot find package/.test(String(error?.message))) {
    console.log('host contract: @opencode/plugin/tui resolved; runtime import skipped because optional peer UI packages are not installed (TUI render remains manual)')
  } else {
    throw error
  }
}

// Peer UI packages are optional (documented limitation) but report their
// presence so CI logs are explicit about what was/was not checked.
for (const name of ['@opentui/core', '@opentui/solid', 'solid-js']) {
  try {
    import.meta.resolve(name)
    console.log(`host contract: ${name} present`)
  } catch (_) {
    console.log(`host contract: ${name} not installed (optional; TUI render remains manual)`)
  }
}
console.log(`host contract OK (@opencode/plugin ${installed.version})`)
