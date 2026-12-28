import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const Module = (await import('node:module')).default
const BASE_PATH = process.env.PATH || ''
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (await predicate()) return true
    await sleep(10)
  }
  return Boolean(await predicate())
}

const ENV_KEYS = [
  'PATH', 'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME',
  'TMPDIR', 'TMP', 'TEMP', 'DISPLAY', 'WAYLAND_DISPLAY',
  'WARP_KIT_STATE_DIR', 'WARPKIT_WARP_STATE_DIR', 'WARPKIT_SYSTEM_ROOT',
  'WARPKIT_FAST_TIMING', 'WARPKIT_GUARDIAN_INTERVAL_MS', 'WARPKIT_RECOVERY_DELAYS_MS',
  'WARPKIT_LIMITED_COOLDOWN_MS', 'WARPKIT_QUOTA_COOLDOWN_MS',
  'WARPKIT_PROVIDER_MAX_RETRY_DELAY_MS', 'WARPKIT_NO_APP_KILL', 'WARPKIT_NO_LAUNCH',
  'FAKE_STATE_DIR', 'FAKE_CALLS', 'FAKE_CURL_CALLS', 'FAKE_OPENCODE_CALLS',
  'FAKE_SVC_STATE', 'FAKE_STATUS', 'FAKE_ALWAYS_LIMITED',
  'HTTPS_PROXY', 'HTTP_PROXY', 'WARP_KIT_PROXY', 'NO_PROXY', 'no_proxy',
]

let saved
let root
let dirs
let envBase
let disposers = []
let cachedPlugin = null

function writeExec(file, lines) {
  writeFileSync(file, [`#!${process.execPath}`, ...lines].join('\n') + '\n', 'utf8')
  chmodSync(file, 0o755)
}

function readText(file) {
  return readFileSync(file, 'utf8')
}

function autoLogPath() {
  return join(dirs.xdgState, 'opencode', 'warpkit-logs', 'auto.log')
}

function readAutoLog() {
  return readText(autoLogPath())
}

function warpCalls() {
  return existsSync(envBase.FAKE_CALLS) ? readText(envBase.FAKE_CALLS) : ''
}

// The guardian health tick may legitimately run `warp-cli status`; quota tests
// must specifically prove no route rotation (`tunnel rotate-keys`) happened.
function assertNoRotation(message) {
  assert.doesNotMatch(warpCalls(), /^tunnel rotate-keys$/m, message)
}

function makeEventBus() {
  const subs = new Set()
  const subscribe = ({ types = [], signal } = {}) => {
    const sub = {
      types: new Set(types),
      queue: [],
      wake: null,
      closed: false,
    }
    subs.add(sub)
    const close = () => {
      sub.closed = true
      const wake = sub.wake
      sub.wake = null
      if (wake) wake()
    }
    if (signal) {
      if (signal.aborted) close()
      else signal.addEventListener('abort', close, { once: true })
    }
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            while (true) {
              if (sub.queue.length) return { value: sub.queue.shift(), done: false }
              if (sub.closed) return { value: undefined, done: true }
              await new Promise((resolve) => { sub.wake = resolve })
            }
          },
          async return() {
            close()
            return { value: undefined, done: true }
          },
        }
      },
    }
  }
  const emit = (event) => {
    for (const sub of [...subs]) {
      if (!sub.types.has(event.type)) continue
      sub.queue.push(event)
      const wake = sub.wake
      sub.wake = null
      if (wake) wake()
    }
  }
  const closeAll = () => {
    for (const sub of [...subs]) {
      sub.closed = true
      const wake = sub.wake
      sub.wake = null
      if (wake) wake()
    }
  }
  return { subscribe, emit, closeAll }
}

function makeContext(opts = {}) {
  const hooks = new Map()
  const commands = new Map()
  const tools = new Map()
  const syntheticCalls = []
  const commandReplies = []
  const permissionCalls = []
  const sessions = opts.sessions || {}
  const events = makeEventBus()
  let rpcHandlers = null

  const addRegistration = (entry) => {
    const reg = { dispose() {} }
    if (entry && entry.name) (entry.name === 'warpkit_reset' ? tools : commands).set(entry.name, entry)
    return reg
  }

  const ctx = {
    location: { directory: '/tmp/plugin-test' },
    session: {
      hook: async (name, fn) => {
        hooks.set(name, fn)
        return { dispose() { hooks.delete(name) } }
      },
      list: async ({ parentID } = {}) =>
        Object.values(sessions)
          .filter((s) => s && s.parentID === parentID)
          .map((s) => ({ ...s })),
      get: async ({ sessionID }) => (sessions[sessionID] ? { ...sessions[sessionID] } : null),
      context: async ({ sessionID }) => opts.messages?.[sessionID] || [],
      synthetic: async (input) => { syntheticCalls.push(input) },
    },
    command: {
      transform: async (fn) => {
        const editor = { add: addRegistration }
        fn(editor)
        return { dispose() {} }
      },
    },
    tool: {
      transform: async (fn) => {
        const editor = { add: addRegistration }
        fn(editor)
        return { dispose() {} }
      },
    },
    rpc: {
      register: async (_contract, handlers) => {
        rpcHandlers = handlers
        return { dispose() { rpcHandlers = null } }
      },
    },
    event: {
      subscribe: events.subscribe,
    },
    permission: {
      assert: async (input) => { permissionCalls.push(input) },
    },
  }

  return {
    ctx,
    hooks,
    commands,
    tools,
    events,
    syntheticCalls,
    commandReplies,
    permissionCalls,
    get rpcHandlers() { return rpcHandlers },
  }
}

function resetRescueState() {
  const g = globalThis.__warpkitRescue
  if (!g) return
  if (g.flips && g.flips.counts) g.flips.counts.clear()
  if (g.flight && g.flight.inflight) g.flight.inflight.clear()
  g.lastRotateOkAt = 0
  g.lastRotateAttemptAt = 0
  g.lastRotateFailAt = 0
  g.lastRotateLimitedAt = 0
  if (g.resumedAt) g.resumedAt.clear()
  g.resumePassStarted = false
  g.keysLogged = false
  g.guardian = null
  g.guardianRefs = 0
}

async function loadPlugin() {
  // Reset process-wide rescue state for each scenario, but load the module once
  // so Node's coverage report includes every command/hook path exercised.
  if (cachedPlugin) {
    resetRescueState()
    return cachedPlugin
  }
  delete globalThis.__warpkitRescue
  // index.mjs imports rpc.cjs, which requires the OpenCode host module.
  const originalLoad = Module._load
  Module._load = function (request, ...rest) {
    if (request === '@opencode/plugin/rpc') return { Rpc: { define: (def) => def } }
    return originalLoad.call(this, request, ...rest)
  }
  try {
    const mod = await import('../index.mjs')
    cachedPlugin = mod.default
    return cachedPlugin
  } finally {
    Module._load = originalLoad
  }
}

async function setupPlugin(ctxOpts = {}) {
  const plugin = await loadPlugin()
  const helper = makeContext(ctxOpts)
  const dispose = await plugin.setup(helper.ctx)
  disposers.push(dispose)
  return { plugin, helper, dispose }
}

function fakeState(name, value) {
  mkdirSync(dirs.fakeState, { recursive: true })
  writeFileSync(join(dirs.fakeState, name), String(value))
}

beforeEach(() => {
  saved = new Map()
  for (const key of ENV_KEYS) {
    saved.set(key, { had: Object.hasOwn(process.env, key), value: process.env[key] })
  }
  disposers = []
  root = mkdtempSync(join(tmpdir(), 'warpkit-plugin-'))
  const bin = join(root, 'bin')
  const home = join(root, 'home')
  const xdgConfig = join(root, 'xdg-config')
  const xdgState = join(root, 'xdg-state')
  const xdgData = join(root, 'xdg-data')
  const stateDir = join(root, 'state')
  const warpState = join(root, 'warp-state')
  const warpRoot = join(root, 'warp-root')
  const fakeStateDir = join(root, 'fake-state')
  const tmpLogs = join(root, 'tmp-logs')
  dirs = { bin, home, xdgConfig, xdgState, xdgData, stateDir, warpState, warpRoot, fakeState: fakeStateDir, tmpLogs }
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true })

  writeExec(join(bin, 'warp-cli'), [
    "const fs = require('fs');",
    "const path = require('path');",
    'const argv = process.argv.slice(2);',
    "const json = argv.includes('-j');",
    "const rest = argv.filter((a) => !['--accept-tos', '--no-ansi', '-j'].includes(a));",
    "const sub = rest.join(' ');",
    "if (process.env.FAKE_CALLS) fs.appendFileSync(process.env.FAKE_CALLS, sub + '\\n');",
    "const fakeDir = process.env.FAKE_STATE_DIR;",
    "const readFake = (name) => { try { return fs.readFileSync(path.join(fakeDir, name), 'utf8').trim(); } catch (_) { return ''; } };",
    "const writeFake = (name, v) => { fs.mkdirSync(fakeDir, { recursive: true }); fs.writeFileSync(path.join(fakeDir, name), String(v)); };",
    "const out = (s) => process.stdout.write(String(s) + '\\n');",
    "if (sub === 'status') {",
    "  if (json) out(JSON.stringify({ status: process.env.FAKE_STATUS || 'Connected' }));",
    "  else out('Status update: ' + (process.env.FAKE_STATUS || 'Connected'));",
    "} else if (sub === 'registration show') {",
    "  out('Device ID: fake-device');",
    "  out('License: FAKE-SECRET-LICENSE');",
    "} else if (sub === 'tunnel rotate-keys') {",
    "  let idx = 0; try { idx = Number(readFake('ip-index')) || 0; } catch (_) {}",
    "  writeFake('ip-index', idx + 1);",
    "  out('Success');",
    "} else if (sub === 'mode proxy') {",
    "  writeFake('warp-mode', 'proxy');",
    "  out('Success');",
    "} else if (rest[0] === 'proxy' && rest[1] === 'port') {",
    "  writeFake('warp-proxy-port', rest[2]);",
    "  out('Success');",
    "} else if (rest[0] === 'settings') {",
    "  if (readFake('warp-mode') === 'proxy') { out('Mode: WarpProxy'); out('WarpProxy on port ' + (readFake('warp-proxy-port') || '40000')); }",
    "  else out('Mode: WarpWithDnsOverHttps');",
    "} else {",
    "  out('Success');",
    '}',
  ])
  writeExec(join(bin, 'systemctl'), [
    "const fs = require('fs');",
    'const file = process.env.FAKE_SVC_STATE;',
    "const args = process.argv.slice(2);",
    "let state = 'active'; try { state = fs.readFileSync(file, 'utf8').trim(); } catch (_) {}",
    "const out = (s) => process.stdout.write(String(s) + '\\n');",
    "if (args[0] === 'show') out('loaded');",
    "else if (args[0] === 'is-active') { out(state); process.exit(state === 'active' ? 0 : 3); }",
    "else if (args[0] === 'is-enabled') out('enabled');",
    "else if (args[0] === 'stop') { if (file) fs.writeFileSync(file, 'inactive'); out('ok'); }",
    "else if (args[0] === 'start') { if (file) fs.writeFileSync(file, 'active'); out('ok'); }",
    "else out('ok');",
  ])
  writeExec(join(bin, 'curl'), [
    "const fs = require('fs');",
    "const path = require('path');",
    "if (process.env.FAKE_CURL_CALLS) fs.appendFileSync(process.env.FAKE_CURL_CALLS, process.argv.slice(2).join(' ') + '\\n');",
    "let idx = 0; try { idx = Number(fs.readFileSync(path.join(process.env.FAKE_STATE_DIR, 'ip-index'), 'utf8')) || 0; } catch (_) {}",
    "process.stdout.write('ip=203.0.113.' + (idx + 1) + '\\nwarp=on\\n');",
  ])
  writeExec(join(bin, 'opencode'), [
    "const fs = require('fs');",
    "const path = require('path');",
    "const args = process.argv.slice(2);",
    "if (process.env.FAKE_OPENCODE_CALLS) fs.appendFileSync(process.env.FAKE_OPENCODE_CALLS, JSON.stringify(args) + '\\n');",
    "let idx = 0; try { idx = Number(fs.readFileSync(path.join(process.env.FAKE_STATE_DIR, 'ip-index'), 'utf8')) || 0; } catch (_) {}",
    "if (process.env.FAKE_ALWAYS_LIMITED === '1' || idx === 0) { process.stderr.write('FreeUsageLimitError: Free usage limit reached\\n'); process.exit(1); }",
    "process.stdout.write('FC_OK\\n');",
  ])
  writeExec(join(bin, 'sudo'), [
    "process.stderr.write('sudo: a password is required\\n');",
    'process.exit(1);',
  ])
  const svcState = join(root, 'svc-state')
  writeFileSync(svcState, 'active')

  envBase = {
    PATH: `${bin}:${BASE_PATH}`,
    HOME: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    XDG_DATA_HOME: xdgData,
    TMPDIR: tmpLogs,
    TMP: tmpLogs,
    TEMP: tmpLogs,
    WARP_KIT_STATE_DIR: stateDir,
    WARPKIT_WARP_STATE_DIR: warpState,
    WARPKIT_SYSTEM_ROOT: warpRoot,
    WARPKIT_FAST_TIMING: '1',
    WARPKIT_GUARDIAN_INTERVAL_MS: '60000',
    WARPKIT_NO_APP_KILL: '1',
    WARPKIT_NO_LAUNCH: '1',
    FAKE_STATE_DIR: fakeStateDir,
    FAKE_CALLS: join(root, 'warp-calls.log'),
    FAKE_CURL_CALLS: join(root, 'curl-calls.log'),
    FAKE_OPENCODE_CALLS: join(root, 'opencode-calls.log'),
    FAKE_SVC_STATE: svcState,
    HTTPS_PROXY: 'http://127.0.0.1:40000',
    HTTP_PROXY: 'http://127.0.0.1:40000',
    WARP_KIT_PROXY: 'http://127.0.0.1:40000',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
  }
  delete process.env.DISPLAY
  delete process.env.WAYLAND_DISPLAY
  for (const [key, value] of Object.entries(envBase)) process.env[key] = value
})

afterEach(async () => {
  for (const dispose of disposers.reverse()) {
    try { if (typeof dispose === 'function') dispose() } catch (_) {}
  }
  disposers = []
  await sleep(40)
  for (const [key, prev] of saved) {
    if (prev.had) process.env[key] = prev.value
    else delete process.env[key]
  }
  rmSync(root, { recursive: true, force: true })
})

async function enableAutoReset() {
  const store = await import('../lib/store.mjs')
  store.setAutoReset(true)
}

test('plugin setup registers hooks, commands, tool, RPC, and injects/edits prompt packs', async () => {
  const store = await import('../lib/store.mjs')
  const status = await enableAutoReset()
  assert.equal(store.readState().autoReset, true, `enableAutoReset returned ${status}`)

  const { helper, dispose } = await setupPlugin()

  for (const name of ['context', 'compaction', 'retry']) {
    assert.equal(typeof helper.hooks.get(name), 'function', `missing ${name} hook`)
  }
  for (const name of ['warpkit-list', 'warpkit-warp-status', 'warpkit-warp-restart', 'warpkit-warp-maintain', 'warpkit-autoreset']) {
    assert.ok(helper.commands.has(name), `missing command ${name}`)
  }
  assert.ok(helper.tools.has('warpkit_reset'))
  assert.equal(typeof helper.rpcHandlers.getAutoReset, 'function')
  assert.equal(typeof helper.rpcHandlers.setAutoReset, 'function')
  assert.equal(typeof helper.rpcHandlers.runReset, 'function')

  const runCommand = async (name, text) => {
    const before = helper.syntheticCalls.length
    await helper.commands.get(name).execute({ sessionID: 'ses_cmd', prompt: { text } })
    assert.equal(helper.syntheticCalls.length, before + 1)
    return helper.syntheticCalls.at(-1).text
  }

  assert.match(await runCommand('warpkit-list', 'warpkit-list'), /Packs:/)
  assert.match(await runCommand('warpkit-add', 'warpkit-add custom-pack My Custom\nBody for custom pack'), /Added pack "custom-pack"/)
  assert.match(await runCommand('warpkit-show', 'warpkit-show custom-pack'), /My Custom \(custom-pack\)[\s\S]*Body for custom pack/)
  assert.match(await runCommand('warpkit-edit', 'warpkit-edit custom-pack\nNew body'), /Updated pack "custom-pack"/)
  assert.match(await runCommand('warpkit-show', 'warpkit-show custom-pack'), /New body/)
  assert.match(await runCommand('warpkit-use', 'warpkit-use custom-pack,no-notes'), /Active packs: custom-pack, no-notes/)
  assert.match(await runCommand('warpkit-auto', 'warpkit-auto off'), /Auto-apply is now off/)
  assert.match(await runCommand('warpkit-status', 'warpkit-status'), /Auto-apply: off/)
  assert.match(await runCommand('warpkit-auto', 'warpkit-auto'), /Auto-apply is currently off/)
  assert.match(await runCommand('warpkit-auto', 'warpkit-auto on'), /Auto-apply is now on/)
  assert.match(await runCommand('warpkit-autoreset', 'warpkit-autoreset off'), /Provider-cooldown recovery is now off/)
  assert.match(await runCommand('warpkit-autoreset', 'warpkit-autoreset on'), /Provider-cooldown recovery is now on/)
  assert.match(await runCommand('warpkit-reset', 'warpkit-reset'), /Restored 4 seed packs/)
  assert.match(await runCommand('warpkit-warp-status', 'warpkit-warp-status'), /Status update: Connected/)
  assert.match(await runCommand('warpkit-warp-dry', 'warpkit-warp-dry KeysOnly'), /Mode: KeysOnly/)
  assert.match(await runCommand('warpkit-warp-dry', 'warpkit-warp-dry'), /Mode: Full/)
  assert.match(await runCommand('warpkit-warp-restore', 'warpkit-warp-restore'), /Usage: warpkit-warp-restore <id\|last>/)
  assert.match(await runCommand('warpkit-warp-apply', 'warpkit-warp-apply KeysOnly'), /need|root|sudo|WARP/i)
  assert.match(await runCommand('warpkit-warp-keys', 'warpkit-warp-keys'), /need|root|sudo|WARP/i)
  assert.match(await runCommand('warpkit-warp-identity', 'warpkit-warp-identity'), /need|root|sudo|WARP/i)
  assert.match(await runCommand('warpkit-remove', 'warpkit-remove custom-pack'), /Removed pack "custom-pack"/)
  assert.match(await runCommand('warpkit-show', 'warpkit-show custom-pack'), /No pack with id/)

  // Prompt pack injection on context/compaction follows active packs + autoApply.
  await helper.commands.get('warpkit-use').execute({
    sessionID: 'ses_cmd',
    prompt: { text: 'warpkit-use no-notes' },
  })
  const event = { system: [] }
  await helper.hooks.get('context')(event)
  assert.equal(event.system.length, 1)
  assert.match(event.system[0].text, /no-notes/i)
  const compactionEvent = { system: [] }
  await helper.hooks.get('compaction')(compactionEvent)
  assert.equal(compactionEvent.system.length, 1)

  await helper.commands.get('warpkit-auto').execute({
    sessionID: 'ses_cmd',
    prompt: { text: 'warpkit-auto off' },
  })
  const offEvent = { system: [] }
  await helper.hooks.get('context')(offEvent)
  assert.equal(offEvent.system.length, 0)

  // RPC auto-reset state is strict about boolean input and truthful on reads.
  assert.deepEqual(await helper.rpcHandlers.getAutoReset({}), { enabled: true })
  assert.deepEqual(await helper.rpcHandlers.setAutoReset({ enabled: false }), { enabled: false })
  assert.deepEqual(await helper.rpcHandlers.getAutoReset({}), { enabled: false })
  assert.deepEqual(await helper.rpcHandlers.setAutoReset({}), { enabled: false })
  assert.deepEqual(await helper.rpcHandlers.setAutoReset({ enabled: true }), { enabled: true })

  // Mutating tool actions require permission; read-only actions do not.
  const tool = helper.tools.get('warpkit_reset')
  const deniedDry = await tool.execute({ action: 'dry-run', mode: 'KeysOnly' }, { sessionID: 'ses_tool' })
  assert.match(deniedDry.content, /Mode: KeysOnly/)
  assert.equal(helper.permissionCalls.length, 0)
  const keys = await tool.execute({ action: 'keys' }, { sessionID: 'ses_tool', agent: 'build' })
  assert.equal(helper.permissionCalls.length, 1)
  assert.equal(helper.permissionCalls[0].action, 'warp-reset')
  assert.deepEqual(helper.permissionCalls[0].resources, ['keys'])
  assert.match(keys.content, /need|root|sudo|WARP/i)
  assert.match((await tool.execute({ action: 'status' }, { sessionID: 'ses_tool' })).content, /Status update: Connected/)
  assert.match((await tool.execute({ action: 'nope' }, { sessionID: 'ses_tool' })).content, /Unknown WARP action: nope/)
  for (const input of [
    { action: 'apply', mode: 'KeysOnly' },
    { action: 'identity' },
    { action: 'restore', restoreId: 'last' },
  ]) {
    const result = await tool.execute(input, { sessionID: 'ses_tool', agent: 'build' })
    assert.match(result.content, /need|root|sudo|WARP|Restore|Usage/i)
    assert.equal(helper.permissionCalls.at(-1).action, 'warp-reset')
    assert.deepEqual(helper.permissionCalls.at(-1).resources, [input.action])
  }
  const aborted = await tool.execute({ action: 'status' }, {
    sessionID: 'ses_tool',
    signal: AbortSignal.abort(),
  })
  assert.equal(aborted.content, 'warpkit: cancelled')

  // runReset RPC performs explicit in-place maintenance without closing OpenCode.
  const resetRes = await helper.rpcHandlers.runReset({})
  assert.equal(resetRes.ok, true, resetRes.message)
  assert.equal(resetRes.outcome, 'MAINTAINED')
  assert.equal(resetRes.busy, false)
  assert.match(resetRes.message, /route maintenance complete/)
  assert.match(readText(envBase.FAKE_CALLS), /tunnel rotate-keys/)

  const activeGuardian = globalThis.__warpkitRescue.guardian
  assert.equal(typeof activeGuardian.status, 'function')
  dispose()
  assert.equal(globalThis.__warpkitRescue.guardian, null)
  assert.equal(activeGuardian.status().running, false)
})

test('plugin V1 server exposes commands, prompt-pack transform, and synthetic command replies', async () => {
  await enableAutoReset()
  const plugin = await loadPlugin()
  const promptCalls = []
  const server = await plugin.server({
    client: {
      session: {
        prompt: async (input) => { promptCalls.push(input) },
      },
    },
  })

  const config = {}
  await server.config(config)
  assert.equal(typeof config.command['warpkit-list'].description, 'string')
  assert.ok(config.command['warpkit-warp-restart'])

  const output = { system: [] }
  await server['experimental.chat.system.transform']({}, output)
  assert.equal(output.system.length, 0, 'no active packs by default')

  const store = await import('../lib/store.mjs')
  store.setActive(['no-notes'])
  const withPack = { system: [] }
  await server['experimental.chat.system.transform']({}, withPack)
  assert.equal(withPack.system.length, 1)
  assert.equal(typeof withPack.system[0], 'string')
  assert.match(withPack.system[0], /no-notes/i)

  await server['command.execute.before']({
    command: 'warpkit-status',
    arguments: '',
    sessionID: 'ses_v1',
  })
  assert.equal(promptCalls.length, 1)
  assert.equal(promptCalls[0].sessionID, 'ses_v1')
  assert.equal(promptCalls[0].synthetic, true)
  assert.match(promptCalls[0].parts[0].text, /Active packs: no-notes/)

  await server['command.execute.before']({ command: 'not-a-warpkit-command', sessionID: 'ses_v1' })
  assert.equal(promptCalls.length, 1)
})

test('retry hook records provider quota cooldown and never rotates WARP', async () => {
  await enableAutoReset()
  const { helper } = await setupPlugin({
    sessions: {
      ses_retry_ok: { id: 'ses_retry_ok', outcome: 'failed', time: { busy: 1000, idle: 1500 } },
    },
  })
  const retry = helper.hooks.get('retry')

  const nonQuota = {
    sessionID: 'ses_retry_ok',
    error: { type: 'provider.auth', message: 'invalid api key' },
  }
  await retry(nonQuota)
  assert.equal(nonQuota.decision, undefined)
  assertNoRotation('non-quota errors must not trigger WARP rotation')

  const before = Date.now()
  const event = {
    sessionID: 'ses_retry_ok',
    error: {
      type: 'provider.free-limit',
      message: 'Free usage limit reached',
      status: 429,
      providerID: 'opencode',
      modelID: 'deepseek-v4.1-flash-free',
      headers: { 'retry-after': '2' },
    },
  }
  await retry(event)
  const after = Date.now()

  // Hidden retry is delayed by the provider's Retry-After (2s + 1s buffer),
  // not by rotating a network route.
  assert.equal(event.decision && event.decision.retry, true)
  assert.ok(event.decision.delay >= 2900 && event.decision.delay <= 3500, `unexpected delay ${event.decision.delay}`)
  assertNoRotation('quota errors must never run warp-cli rotation')

  const health = await import('../lib/provider-health.mjs')
  const active = health.listProviderCooldowns(Date.now(), { includeExpired: true })
  assert.equal(active.length, 1)
  assert.equal(active[0].key, 'opencode:deepseek-v4.1-flash-free')
  assert.equal(active[0].kind, 'quota')
  assert.equal(active[0].source, 'retry-after')
  assert.equal(active[0].retryAfterRaw, '2')
  assert.equal(active[0].retryAfterMs, 2000)
  assert.ok(active[0].until >= before + 1800 && active[0].until <= after + 2200)

  const log = readAutoLog()
  assert.match(log, /LIMITED until .*opencode:deepseek-v4\.1-flash-free; provider quota is not a WARP failure, no route rotation/)
  assert.match(log, /decision flipped to retry 1\/3/)
})

test('retry hook bounds hidden retries, then hands off to guardian cooldown resume with task context', async () => {
  await enableAutoReset()
  const { helper } = await setupPlugin({
    sessions: {
      ses_bg: {
        id: 'ses_bg',
        parentID: 'ses_parent',
        outcome: 'failed',
        time: { busy: 1000, idle: 1500 },
      },
    },
    messages: {
      ses_bg: [
        { type: 'user', text: 'old task' },
        { type: 'assistant', text: 'working' },
        { type: 'user', text: 'finish background recovery test' },
      ],
    },
  })
  const retry = helper.hooks.get('retry')
  const quotaEvent = () => ({
    sessionID: 'ses_bg',
    error: {
      type: 'provider.free-limit',
      message: 'Free usage limit reached',
      status: 429,
      providerID: 'opencode',
      modelID: 'deepseek-v4.1-flash-free',
      retryAfterMs: 30,
    },
  })

  for (let attempt = 1; attempt <= 3; attempt++) {
    const event = quotaEvent()
    await retry(event)
    assert.equal(event.decision && event.decision.retry, true, `attempt ${attempt} should retry`)
    assert.ok(event.decision.delay >= 900 && event.decision.delay <= 2000, `delay ${event.decision.delay}`)
  }

  // The fourth failure exceeds the hidden retry cap: no retry decision is
  // manufactured, and the session waits for the provider cooldown reset.
  const fourth = quotaEvent()
  await retry(fourth)
  assert.equal(fourth.decision, undefined)
  helper.events.emit({
    type: 'session.execution.succeeded',
    data: { sessionID: 'unrelated' },
  })

  assert.equal(
    await waitFor(() => helper.syntheticCalls.some((call) => call.sessionID === 'ses_bg'), 5000),
    true,
  )
  const resumed = helper.syntheticCalls.find((call) => call.sessionID === 'ses_bg')
  assert.match(resumed.text, /finish background recovery test/)
  const log = readAutoLog()
  assert.match(log, /hidden retry cap reached/)
  assert.match(log, /provider cooldown ended; resuming 1 session\(s\) without rotating WARP/)
  assert.match(log, /resumed ses_bg in place/)
  assertNoRotation('quota cooldown resume must not rotate WARP')

  // A quota event with no session id is handled safely and records cooldown only.
  const noSession = {
    error: { type: 'provider.free-limit', message: 'limit', retryAfterMs: 20 },
  }
  await retry(noSession)
  assert.equal(noSession.decision, undefined)
  assert.match(readAutoLog(), /no session id to wait for; cooldown recorded only/)
})

test('step.failed rescues quota sessions via cooldown resume, ignores non-quota errors, and success clears state', async () => {
  await enableAutoReset()
  const { helper } = await setupPlugin({
    sessions: {
      ses_event: {
        id: 'ses_event',
        outcome: 'failed',
        time: { busy: 1000, idle: 1500 },
      },
      ses_done: {
        id: 'ses_done',
        outcome: 'succeeded',
        time: { busy: 1000, idle: 1200 },
      },
    },
    messages: {
      ses_event: [{ type: 'user', text: 'recover from event failure' }],
    },
  })

  helper.events.emit({
    type: 'session.step.failed',
    data: { sessionID: 'ses_event', error: { type: 'provider.auth', message: 'bad key' } },
  })
  helper.events.emit({ type: 'session.step.failed', data: { sessionID: 'unrelated', error: { message: 'x' } } })
  await sleep(80)
  assert.equal(helper.syntheticCalls.length, 0, 'non-quota events must not resume')

  helper.events.emit({
    type: 'session.step.failed',
    data: {
      sessionID: 'ses_event',
      error: {
        type: 'provider.free-limit',
        message: 'Free usage limit reached',
        providerID: 'opencode',
        modelID: 'deepseek-v4.1-flash-free',
        retryAfterMs: 25,
      },
    },
  })
  assert.equal(
    await waitFor(() => helper.syntheticCalls.some((call) => call.sessionID === 'ses_event'), 5000),
    true,
  )
  const resumed = helper.syntheticCalls.find((call) => call.sessionID === 'ses_event')
  assert.match(resumed.text, /recover from event failure/)
  const log = readAutoLog()
  assert.match(log, /scheduled resume for ses_event at .* \(no WARP rotation\)/)
  assert.match(log, /provider cooldown ended; resuming 1 session\(s\) without rotating WARP/)
  assertNoRotation('step.failed quota recovery must not rotate WARP')

  const snapshotFile = join(dirs.stateDir, 'subagent-snapshot.json')
  assert.equal(existsSync(snapshotFile), true)
  helper.events.emit({
    type: 'session.execution.succeeded',
    data: { sessionID: 'ses_event' },
  })
  assert.equal(
    await waitFor(() => {
      if (!existsSync(snapshotFile)) return true
      const entries = JSON.parse(readText(snapshotFile))
      return Array.isArray(entries) && !entries.some((e) => e.sessionID === 'ses_event')
    }),
    true,
  )
  // Idempotent when no snapshot exists.
  helper.events.emit({ type: 'session.execution.succeeded', data: {} })
  await sleep(20)
})

test('auto-reset off keeps quota handlers idle, and on records cooldowns and delays retries', async () => {
  const store = await import('../lib/store.mjs')
  store.setAutoReset(false)
  const health = await import('../lib/provider-health.mjs')
  const { helper } = await setupPlugin({
    sessions: { ses_off: { id: 'ses_off', outcome: 'failed', time: { busy: 1, idle: 2 } } },
  })
  const retry = helper.hooks.get('retry')
  const offEvent = {
    sessionID: 'ses_off',
    error: { type: 'provider.free-limit', message: 'Free usage limit reached', retryAfterMs: 30 },
  }
  await retry(offEvent)
  assert.equal(offEvent.decision, undefined)
  assertNoRotation('quota handling must not rotate WARP')
  assert.equal(health.listProviderCooldowns(Date.now(), { includeExpired: true }).length, 0)

  const on = await helper.commands.get('warpkit-autoreset').execute({
    sessionID: 'ses_cmd',
    prompt: { text: 'warpkit-autoreset on' },
  })
  assert.equal(on, undefined)
  assert.equal(store.readState().autoReset, true)

  const onEvent = {
    sessionID: 'ses_off',
    error: { type: 'provider.free-limit', message: 'Free usage limit reached', retryAfterMs: 30 },
  }
  await retry(onEvent)
  assert.equal(onEvent.decision && onEvent.decision.retry, true)
  assert.ok(onEvent.decision.delay >= 900 && onEvent.decision.delay <= 2000)
  assertNoRotation('quota handling must not rotate WARP')
  assert.equal(health.listProviderCooldowns(Date.now(), { includeExpired: true }).length, 1)
})

test('quota failure never rotates WARP or closes OpenCode', async () => {
  await enableAutoReset()
  process.env.FAKE_ALWAYS_LIMITED = '1'
  const { helper } = await setupPlugin({
    sessions: { ses_fail: { id: 'ses_fail', outcome: 'failed', time: { busy: 1, idle: 2 } } },
  })
  const event = {
    sessionID: 'ses_fail',
    error: {
      type: 'provider.free-limit',
      message: 'Free usage limit reached',
      retryAfterMs: 40,
    },
  }
  await helper.hooks.get('retry')(event)
  assert.equal(event.decision && event.decision.retry, true)
  // No WARP rotation and no OpenCode app-stack close/spawn is invoked.
  assertNoRotation('quota handling must not rotate WARP')
  assert.equal(existsSync(envBase.FAKE_OPENCODE_CALLS), false)
  assert.equal(spawnSync('true').status, 0)
})

test('manual in-place route maintenance reports explicit outcomes and never chases provider limits', async () => {
  await enableAutoReset()
  // A provider free-limit signal must have no effect on explicit maintenance.
  process.env.FAKE_ALWAYS_LIMITED = '1'
  const { helper } = await setupPlugin({
    sessions: { ses_manual: { id: 'ses_manual', outcome: 'failed', time: { busy: 1, idle: 2 } } },
  })

  const first = await helper.rpcHandlers.runReset({})
  assert.equal(first.ok, true, first.message)
  assert.equal(first.busy, false)
  assert.equal(first.outcome, 'MAINTAINED')
  assert.match(first.message, /explicit route maintenance only: no provider quota probe, no limited-route chasing/)
  assert.match(first.message, /route maintenance complete/)
  assert.doesNotMatch(first.message, /every route limited|free route verified|free usage works again|limited cooldown/i)

  const logText = readAutoLog()
  assert.match(logText, /child: started in-place route maintenance/)
  assert.doesNotMatch(logText, /every route limited|limited cooldown|free usage works again/i)
  const calls = readText(envBase.FAKE_CALLS)
  assert.match(calls, /tunnel rotate-keys/)
  const countRotations = () => (readText(envBase.FAKE_CALLS).match(/^tunnel rotate-keys$/gm) || []).length
  const afterFirst = countRotations()
  assert.equal(afterFirst, 1, 'one explicit maintenance performs one bounded refresh')

  // A second explicit request is allowed immediately: maintenance is not a
  // provider-quota cooldown and must not skip due to any prior "limited" state.
  const second = await helper.rpcHandlers.runReset({})
  assert.equal(second.ok, true, second.message)
  assert.equal(second.outcome, 'MAINTAINED')
  assert.equal(countRotations(), afterFirst + 1)

  // Command entry point returns the same explicit maintenance text.
  const cmdOut = await runCommandHelper(helper, 'warpkit-warp-maintain')
  assert.match(cmdOut, /route maintenance complete/)
  assert.equal(countRotations(), afterFirst + 2)
})

async function runCommandHelper(helper, name) {
  const before = helper.syntheticCalls.length
  await helper.commands.get(name).execute({ sessionID: 'ses_cmd', prompt: { text: name } })
  assert.equal(helper.syntheticCalls.length, before + 1)
  return helper.syntheticCalls.at(-1).text
}
