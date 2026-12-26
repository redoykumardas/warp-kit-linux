import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// OpenCode loads the GUI contribution as a raw CommonJS source file even
// though this package is ESM, so execute it the same way with a fake host.
const GUI_SOURCE = readFileSync(new URL('../gui/init.js', import.meta.url), 'utf8')

function loadWindowFactory() {
  let factory = null
  const module = { exports: {} }
  const fakeRequire = (request) => {
    if (request === '@opencode/plugin') {
      return {
        defineWindow: (fn) => {
          factory = fn
          return fn
        },
      }
    }
    throw new Error(`unexpected require: ${request}`)
  }
  new Function('require', 'module', 'exports', GUI_SOURCE)(fakeRequire, module, module.exports)
  assert.equal(typeof factory, 'function', 'defineWindow callback must be registered')
  return factory
}

function makeGuiContext(opts = {}) {
  const state = {
    stored: null,
    rpcCalls: [],
    requestCalls: [],
    encoded: [],
    fires: 0,
    versionReads: 0,
    commands: [],
    titlebars: [],
  }

  const storeValue = {
    Set: (v) => { state.stored = v },
  }
  if (opts.store === 'set') {
    delete storeValue.Set
    storeValue.set = (v) => { state.stored = v }
  } else if (opts.store === 'update') {
    delete storeValue.Set
    storeValue.update = (fn) => {
      const draft = {}
      fn(draft)
      state.stored = draft
    }
  }

  const ctx = {
    GetService(name) {
      if (name === 'Store') return { Value: () => storeValue }
      if (name === 'I18n') return { T: (key) => `t:${key}` }
      if (name === 'Sessions') {
        return {
          Routed: () => opts.routed ?? null,
          Open: () => opts.open ?? [],
        }
      }
      if (name === 'Server') {
        return {
          RpcAsync: async (...args) => {
            state.rpcCalls.push(args)
            if (opts.rpc) return opts.rpc(...args)
            return { json: { output: { enabled: true } } }
          },
          RequestAsync: async (...args) => {
            state.requestCalls.push(args)
            if (opts.request) return opts.request(...args)
            return { ok: true }
          },
          EncodeUri: (value) => {
            state.encoded.push(value)
            return encodeURIComponent(value)
          },
        }
      }
      return {}
    },
    CreateSignal: () => ({
      Fire: () => { state.fires++ },
      Version: () => { state.versionReads++; return state.versionReads },
    }),
    AddCommand: (def) => state.commands.push(def),
    AddTitlebarItem: (def) => state.titlebars.push(def),
  }
  return { ctx, state }
}

const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve))
}

function byId(state, id) {
  return state.titlebars.find((item) => item.id === id)
}

test('GUI window registers reset/toggle contributions and syncs ON from server output', async () => {
  const factory = loadWindowFactory()
  const { ctx, state } = makeGuiContext({
    routed: { id: 'ses ui/1' },
  })
  factory(ctx)
  await flush()

  assert.equal(state.commands.length, 1)
  assert.deepEqual(
    {
      id: state.commands[0].id,
      title: state.commands[0].title,
      description: state.commands[0].description,
      bind: state.commands[0].bind,
    },
    {
      id: 'warp-reset',
      title: 't:warpkit.warp',
      description: 't:warpkit.warp.tooltip',
      bind: 'ctrl+w',
    },
  )
  assert.deepEqual(state.titlebars.map((item) => item.id), ['warp-reset', 'warp-autoreset'])
  assert.deepEqual(state.rpcCalls[0], ['warp-kit.warp', 'getAutoReset', {}])

  const reset = byId(state, 'warp-reset')
  assert.deepEqual(reset.show(), {
    label: 't:warpkit.warp',
    title: 't:warpkit.warp.tooltip',
    icon: 'warp-reset',
  })
  const toggle = byId(state, 'warp-autoreset')
  assert.equal(toggle.show().pressed, true)
  assert.equal(toggle.show().icon, 'warp-auto-on')
  assert.equal(toggle.show().label, 't:warpkit.autoreset.on')
  assert.equal(state.versionReads, 3, 'show() subscribes to the refresh signal')
})

test('GUI sync supports data.output/raw payloads, Set/set/update stores, and swallows RPC errors', async () => {
  const factory = loadWindowFactory()

  const dataOutput = makeGuiContext({
    rpc: () => ({ json: { data: { output: { enabled: false } } } }),
  })
  factory(dataOutput.ctx)
  await flush()
  assert.equal(byId(dataOutput.state, 'warp-autoreset').show().pressed, false)
  assert.deepEqual(dataOutput.state.stored, { enabled: false })

  const rawOutput = makeGuiContext({
    store: 'set',
    rpc: () => ({ json: { enabled: true } }),
  })
  factory(rawOutput.ctx)
  await flush()
  assert.equal(byId(rawOutput.state, 'warp-autoreset').show().pressed, true)

  const updateStore = makeGuiContext({
    store: 'update',
    rpc: () => ({ json: { data: { output: { enabled: true } } } }),
  })
  factory(updateStore.ctx)
  await flush()
  assert.equal(byId(updateStore.state, 'warp-autoreset').show().pressed, true)

  const failing = makeGuiContext({
    rpc: () => { throw new Error('server offline') },
  })
  factory(failing.ctx)
  await flush()
  assert.equal(byId(failing.state, 'warp-autoreset').show().pressed, false)

  // Non-boolean/malformed payloads are ignored rather than flipping the UI.
  const malformed = makeGuiContext({
    rpc: () => ({ json: { output: { enabled: 'yes' } } }),
  })
  factory(malformed.ctx)
  await flush()
  assert.equal(byId(malformed.state, 'warp-autoreset').show().pressed, false)
})

test('GUI auto-reset toggle updates local store/signal immediately and reconciles server truth', async () => {
  const factory = loadWindowFactory()
  const { ctx, state } = makeGuiContext({
    rpc: async (_service, method) => {
      if (method === 'getAutoReset') return { json: { output: { enabled: true } } }
      if (method === 'setAutoReset') return { json: { output: { enabled: false } } }
      return { json: {} }
    },
  })
  factory(ctx)
  await flush()
  const toggle = byId(state, 'warp-autoreset')
  assert.equal(toggle.show().pressed, true)

  await toggle.run()
  assert.deepEqual(state.rpcCalls.at(-1), ['warp-kit.warp', 'setAutoReset', { enabled: false }])
  assert.deepEqual(state.stored, { enabled: false })
  assert.equal(toggle.show().pressed, false)
  assert.equal(toggle.show().label, 't:warpkit.autoreset.off')
  assert.equal(toggle.show().icon, 'warp-auto-off')
  assert.ok(state.fires >= 2)

  // Local choice survives an RPC failure.
  const failing = makeGuiContext({
    store: 'update',
    rpc: async (_service, method) => {
      if (method === 'getAutoReset') return { json: { output: { enabled: true } } }
      throw new Error('network down')
    },
  })
  factory(failing.ctx)
  await flush()
  const failingToggle = byId(failing.state, 'warp-autoreset')
  await failingToggle.run()
  assert.equal(failingToggle.show().pressed, false)
  assert.deepEqual(failing.state.stored, { enabled: false })
})

test('GUI reset action posts to the session command route and falls back to RPC', async () => {
  const factory = loadWindowFactory()

  const primary = makeGuiContext({ routed: { id: 'ses ui/1' } })
  factory(primary.ctx)
  await flush()
  const reset = byId(primary.state, 'warp-reset')
  await reset.run()
  await primary.state.commands[0].run()
  assert.equal(primary.state.requestCalls.length, 2)
  assert.deepEqual(primary.state.requestCalls[0], [
    'POST',
    '/api/session/ses%20ui%2F1/command',
    { name: 'warpkit-warp-restart', text: '' },
  ])
  assert.deepEqual(primary.state.rpcCalls.map((c) => c[1]), ['getAutoReset'],
    'successful POST must not call runReset RPC')

  // Non-ok POST falls back to RpcAsync runReset.
  const fallback = makeGuiContext({
    pendingOnly: true,
    open: [{ id: 'ses_open' }],
    request: () => ({ ok: false }),
  })
  factory(fallback.ctx)
  await flush()
  await byId(fallback.state, 'warp-reset').run()
  assert.equal(fallback.state.requestCalls.length, 1)
  assert.deepEqual(fallback.state.rpcCalls.at(-1), ['warp-kit.warp', 'runReset', {}])

  // No routed session and Open() empty => straight to RPC fallback.
  const noSession = makeGuiContext({ routed: null, open: [] })
  factory(noSession.ctx)
  await flush()
  await byId(noSession.state, 'warp-reset').run()
  assert.equal(noSession.state.requestCalls.length, 0)
  assert.deepEqual(noSession.state.rpcCalls.at(-1), ['warp-kit.warp', 'runReset', {}])

  // Request exception is swallowed and still tries the RPC fallback.
  const requestThrows = makeGuiContext({
    open: [{ id: 'ses_throw' }],
    request: () => { throw new Error('POST failed') },
  })
  factory(requestThrows.ctx)
  await flush()
  await byId(requestThrows.state, 'warp-reset').run()
  assert.deepEqual(requestThrows.state.rpcCalls.at(-1), ['warp-kit.warp', 'runReset', {}])
})

test('GUI locale covers every label used and experimental TUI wires the same commands', () => {
  const locale = JSON.parse(readFileSync(new URL('../gui/locales/en.json', import.meta.url), 'utf8'))
  for (const key of [
    'warpkit.warp',
    'warpkit.warp.tooltip',
    'warpkit.autoreset.on',
    'warpkit.autoreset.off',
    'warpkit.autoreset.tooltip',
  ]) {
    assert.equal(typeof locale[key], 'string', `missing locale key ${key}`)
    assert.ok(locale[key].length > 0)
  }

  const tui = readFileSync(new URL('../tui.tsx', import.meta.url), 'utf8')
  assert.match(tui, /Plugin\.define\(/)
  assert.match(tui, /id:\s*"warpkit\.warp"/)
  for (const command of ['warpkit-warp-restart', 'warpkit-warp-dry', 'warpkit-autoreset']) {
    assert.ok(tui.includes(command), `TUI missing command ${command}`)
  }
  assert.match(tui, /ui\.dialog\.confirm\(/)
  assert.match(tui, /append:\s*"home\.footer\.status"/)
  assert.match(tui, /bind:\s*"ctrl\+w"/)
  assert.match(tui, /"Open a session to use WARP Kit"|Open a session to use WARP Kit/)
})
