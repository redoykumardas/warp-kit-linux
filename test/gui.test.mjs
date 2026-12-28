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
    reports: [],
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
    Notify: (notify) => state.reports.push(notify),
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

  // RPC failure rolls the optimistic toggle back and surfaces the error.
  const failing = makeGuiContext({
    store: 'update',
    rpc: async (_service, method) => {
      if (method === 'getAutoReset') return { json: { output: { enabled: true } } }
      throw new Error('network down')
    },
  })
  const origError = console.error
  console.error = () => {}
  try {
    factory(failing.ctx)
    await flush()
    const failingToggle = byId(failing.state, 'warp-autoreset')
    assert.equal(failingToggle.show().pressed, true)
    await failingToggle.run()
    assert.equal(failingToggle.show().pressed, true, 'failed RPC must roll back to server truth')
    assert.deepEqual(failing.state.stored, { enabled: true })
    assert.ok(failing.state.reports.some((r) => r.variant === 'error' && /could not update cooldown recovery: network down/.test(r.message)))
  } finally {
    console.error = origError
  }
})

test('GUI route maintenance calls runReset RPC first and reports explicit outcomes', async () => {
  const factory = loadWindowFactory()

  const maintained = makeGuiContext({
    routed: { id: 'ses ui/1' },
    rpc: async (_service, method) => {
      if (method === 'runReset') {
        return { json: { output: { ok: true, busy: false, outcome: 'MAINTAINED', message: 'WARP route maintenance complete.' } } }
      }
      return { json: { output: { enabled: true } } }
    },
  })
  factory(maintained.ctx)
  await flush()
  const reset = byId(maintained.state, 'warp-reset')
  const outcome = await reset.run()
  assert.deepEqual(outcome, { ok: true, outcome: 'MAINTAINED', message: 'WARP route maintenance complete.' })
  assert.equal(maintained.state.requestCalls.length, 0, 'successful RPC must not post a session command')
  assert.ok(maintained.state.reports.some((r) => r.variant === 'info' && r.message === 'WARP route maintenance complete.'))

  // BUSY is reported distinctly and is not ok.
  const busy = makeGuiContext({
    rpc: async (_service, method) => {
      if (method === 'runReset') {
        return { json: { output: { ok: false, busy: true, outcome: 'BUSY', message: 'already running' } } }
      }
      return { json: { output: { enabled: true } } }
    },
  })
  factory(busy.ctx)
  await flush()
  const busyOutcome = await byId(busy.state, 'warp-reset').run()
  assert.equal(busyOutcome.outcome, 'BUSY')
  assert.equal(busyOutcome.ok, false)
  assert.ok(busy.state.reports.some((r) => r.variant === 'warning' && r.message === 'already running'))

  // Invalid RPC payload is an explicit failure, not silent success.
  const invalid = makeGuiContext({
    rpc: async (_service, method) => {
      if (method === 'runReset') return { json: { output: { nope: true } } }
      return { json: { output: { enabled: true } } }
    },
  })
  const origError = console.error
  console.error = () => {}
  try {
    factory(invalid.ctx)
    await flush()
    const invalidOutcome = await byId(invalid.state, 'warp-reset').run()
    assert.equal(invalidOutcome.ok, false)
    assert.equal(invalidOutcome.outcome, 'FAILED')
    assert.ok(invalid.state.reports.some((r) => r.variant === 'error' && /invalid route-maintenance response/.test(r.message)))
  } finally {
    console.error = origError
  }
})

test('GUI route maintenance falls back to the session command only when RPC throws', async () => {
  const factory = loadWindowFactory()
  const rpcThrows = async (_service, method) => {
    if (method === 'runReset') throw new Error('RPC unavailable')
    return { json: { output: { enabled: true } } }
  }

  const fallback = makeGuiContext({ routed: { id: 'ses ui/1' }, rpc: rpcThrows })
  factory(fallback.ctx)
  await flush()
  const outcome = await byId(fallback.state, 'warp-reset').run()
  assert.deepEqual(outcome, { ok: true, outcome: 'MAINTAINED', message: 'WARP route maintenance requested.' })
  assert.equal(fallback.state.requestCalls.length, 1)
  assert.deepEqual(fallback.state.requestCalls[0], [
    'POST',
    '/api/session/ses%20ui%2F1/command',
    { name: 'warpkit-warp-maintain', text: '' },
  ])

  // Open() is used when no session is routed.
  const openFallback = makeGuiContext({ routed: null, open: [{ id: 'ses_open' }], rpc: rpcThrows })
  factory(openFallback.ctx)
  await flush()
  await byId(openFallback.state, 'warp-reset').run()
  assert.deepEqual(openFallback.state.requestCalls[0][1], '/api/session/ses_open/command')

  // No session => explicit failure, no POST.
  const noSession = makeGuiContext({ routed: null, open: [], rpc: rpcThrows })
  const origError = console.error
  console.error = () => {}
  try {
    factory(noSession.ctx)
    await flush()
    const noOutcome = await byId(noSession.state, 'warp-reset').run()
    assert.equal(noOutcome.outcome, 'FAILED')
    assert.match(noOutcome.message, /Open a session/)
    assert.equal(noSession.state.requestCalls.length, 0)
  } finally {
    console.error = origError
  }

  // Failed POST => explicit failure with user-visible report.
  const postFailed = makeGuiContext({ open: [{ id: 'ses_x' }], rpc: rpcThrows, request: () => ({ ok: false }) })
  console.error = () => {}
  try {
    factory(postFailed.ctx)
    await flush()
    const failedOutcome = await byId(postFailed.state, 'warp-reset').run()
    assert.equal(failedOutcome.outcome, 'FAILED')
    assert.match(failedOutcome.message, /command request failed/)
    assert.ok(postFailed.state.reports.some((r) => r.variant === 'error'))
  } finally {
    console.error = origError
  }

  // Request exception => explicit failure with detail.
  const requestThrows = makeGuiContext({
    open: [{ id: 'ses_throw' }],
    rpc: rpcThrows,
    request: () => { throw new Error('POST failed') },
  })
  console.error = () => {}
  try {
    factory(requestThrows.ctx)
    await flush()
    const thrownOutcome = await byId(requestThrows.state, 'warp-reset').run()
    assert.equal(thrownOutcome.outcome, 'FAILED')
    assert.match(thrownOutcome.message, /POST failed/)
  } finally {
    console.error = origError
  }
})

test('GUI verifies required host services and reports malformed sync payloads', async () => {
  const factory = loadWindowFactory()

  const missingServer = makeGuiContext()
  const originalGetService = missingServer.ctx.GetService
  missingServer.ctx.GetService = (name) => (name === 'Server' ? {} : originalGetService(name))
  assert.throws(() => factory(missingServer.ctx), /host service Server is missing RpcAsync\(\)/)

  const missingCtx = makeGuiContext()
  delete missingCtx.ctx.GetService
  assert.throws(() => factory(missingCtx.ctx), /context is missing GetService/)

  const malformed = makeGuiContext({ rpc: () => ({ json: { output: { enabled: 'yes' } } }) })
  const origError = console.error
  console.error = () => {}
  try {
    factory(malformed.ctx)
    await flush()
    assert.ok(malformed.state.reports.some((r) => r.variant === 'error' && /invalid getAutoReset response/.test(r.message)))
  } finally {
    console.error = origError
  }

  const rpcError = makeGuiContext({ rpc: () => { throw new Error('server offline') } })
  console.error = () => {}
  try {
    factory(rpcError.ctx)
    await flush()
    assert.equal(byId(rpcError.state, 'warp-autoreset').show().pressed, false)
    assert.ok(rpcError.state.reports.some((r) => r.variant === 'error' && /server offline/.test(r.message)))
  } finally {
    console.error = origError
  }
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

test('shared RPC contract defines WarpControl and explicit RunResetResult schema', () => {
  const rpcSource = readFileSync(new URL('../rpc.cjs', import.meta.url), 'utf8')
  const guiSource = readFileSync(new URL('../gui/init.js', import.meta.url), 'utf8')
  const methodsFrom = (text) => {
    const match = text.match(/const WarpControl = Rpc\.define\(\{[\s\S]*?\n\}\)/)
    assert.ok(match, 'WarpControl contract must exist')
    return [...match[0].matchAll(/^ {4}([A-Za-z0-9_]+): \{/gm)].map((m) => m[1]).sort()
  }
  assert.deepEqual(methodsFrom(rpcSource), ['getAutoReset', 'runReset', 'setAutoReset'])
  const resultMatch = rpcSource.match(/const RunResetResult = \{[\s\S]*?\n\}/)
  assert.ok(resultMatch, 'RunResetResult schema must exist')
  for (const field of ['ok', 'busy', 'outcome', 'message']) {
    assert.match(resultMatch[0], new RegExp(`${field}:`))
  }
  assert.match(resultMatch[0], /enum: \[\"MAINTAINED\", \"BUSY\", \"FAILED\"\]/)
  assert.doesNotMatch(guiSource, /warpkit-warp-restart|gui-experimental/)
  assert.match(guiSource, /warpkit-warp-maintain/)
  assert.throws(
    () => readFileSync(new URL('../gui-experimental.cjs', import.meta.url), 'utf8'),
    /ENOENT/,
    'legacy experimental GUI entrypoint must be removed',
  )
})
