import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  checkWarpHealth,
  createGuardian,
  ensureProcessProxy,
  mergeNoProxy,
  runCommandAsync,
} from '../lib/warp-linux-guardian.mjs'
import { parseProxyPortText } from '../lib/warp-linux-common.mjs'

const BASE_PATH = process.env.PATH || ''

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (await predicate()) return true
    await sleep(5)
  }
  return Boolean(await predicate())
}

function writeExec(file, lines) {
  writeFileSync(file, [`#!${process.execPath}`, ...lines].join('\n') + '\n', 'utf8')
  chmodSync(file, 0o755)
}

let root
let env
let stateDir

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'warpkit-guardian-'))
  const bin = join(root, 'bin')
  const home = join(root, 'home')
  const xdgState = join(root, 'xdg-state')
  const xdgData = join(root, 'xdg-data')
  stateDir = join(root, 'fake-state')
  for (const d of [bin, home, xdgState, xdgData, stateDir]) mkdirSync(d, { recursive: true })

  writeExec(join(bin, 'warp-cli'), [
    "const fs = require('fs');",
    "const path = require('path');",
    'const argv = process.argv.slice(2);',
    "const rest = argv.filter((a) => !['--accept-tos', '--no-ansi', '-j'].includes(a));",
    "const sub = rest.join(' ');",
    "if (process.env.FAKE_CALLS) fs.appendFileSync(process.env.FAKE_CALLS, sub + '\\n');",
    'const dir = process.env.FAKE_STATE_DIR;',
    "const read = (name, dflt) => { try { return fs.readFileSync(path.join(dir, name), 'utf8').trim(); } catch (_) { return dflt; } };",
    "const write = (name, v) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), String(v)); };",
    "const out = (s) => process.stdout.write(String(s) + '\\n');",
    "if (sub === 'status') {",
    "  const st = read('status', 'Connected');",
    "  if (argv.includes('-j')) out(JSON.stringify({ status: st }));",
    "  else out('Status update: ' + st);",
    "} else if (sub === 'connect') {",
    "  write('status', 'Connected');",
    "  write('proxy-up', process.env.FAKE_CONNECT_PROXY_UP || '1');",
    "  out('Success');",
    "} else if (sub === 'disconnect') {",
    "  write('status', 'Disconnected');",
    "  if (process.env.FAKE_DISCONNECT_PROXY_DOWN === '1') write('proxy-up', '0');",
    "  out('Success');",
    "} else if (sub === 'settings list') {",
    "  if (read('proxy-mode', '0') === '1') {",
    "    out('Mode: WarpProxy');",
    "    out('WarpProxy on port ' + read('proxy-port', '40000'));",
    '  } else {',
    "    out('Mode: WarpWithDnsOverHttps');",
    '  }',
    '} else {',
    "  out('Success');",
    '}',
  ])

  writeExec(join(bin, 'systemctl'), [
    "const fs = require('fs');",
    'const file = process.env.FAKE_SVC_STATE;',
    "let state = 'active';",
    'try { state = fs.readFileSync(file, "utf8").trim(); } catch (_) {}',
    "process.stdout.write(state + '\\n');",
    "process.exit(state === 'active' ? 0 : 3);",
  ])

  writeExec(join(bin, 'curl'), [
    "const fs = require('fs');",
    "const path = require('path');",
    'const args = process.argv.slice(2);',
    "if (process.env.FAKE_CURL_CALLS) fs.appendFileSync(process.env.FAKE_CURL_CALLS, args.join(' ') + '\\n');",
    "let up = '1';",
    "try { up = fs.readFileSync(path.join(process.env.FAKE_STATE_DIR, 'proxy-up'), 'utf8').trim(); } catch (_) {}",
    "if (up === '0') { process.stderr.write('curl: (7) Failed to connect\\n'); process.exit(7); }",
    "process.stdout.write('ip=203.0.113.9\\nwarp=on\\n');",
  ])

  const svcFile = join(root, 'svc-state')
  writeFileSync(svcFile, 'active')
  env = {
    ...process.env,
    PATH: `${bin}:${BASE_PATH}`,
    HOME: home,
    XDG_STATE_HOME: xdgState,
    XDG_DATA_HOME: xdgData,
    WARPKIT_FAST_TIMING: '1',
    FAKE_STATE_DIR: stateDir,
    FAKE_CALLS: join(root, 'warp-calls.log'),
    FAKE_CURL_CALLS: join(root, 'curl-calls.log'),
    FAKE_SVC_STATE: svcFile,
  }
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function fakeState(name, value) {
  writeFileSync(join(stateDir, name), String(value))
}

test('parseProxyPortText reads warp-cli settings output and rejects junk', () => {
  assert.equal(
    parseProxyPortText('(consumer overrides)\tMode: WarpProxy on port 40000\n'),
    40000,
  )
  assert.equal(parseProxyPortText('Mode: WarpProxy\nproxy_port: 40123'), 40123)
  assert.equal(parseProxyPortText('Mode: WarpWithDnsOverHttps'), null)
  assert.equal(parseProxyPortText('WarpProxy on port 99999'), null)
  assert.equal(parseProxyPortText(''), null)
  assert.equal(parseProxyPortText(null), null)
})

test('mergeNoProxy keeps existing entries and adds loopback hosts', () => {
  assert.equal(mergeNoProxy(''), '127.0.0.1,localhost,::1')
  assert.equal(
    mergeNoProxy('example.com, 127.0.0.1'),
    'example.com,127.0.0.1,localhost,::1',
  )
  assert.equal(
    mergeNoProxy('127.0.0.1,localhost,::1'),
    '127.0.0.1,localhost,::1',
  )
})

test('ensureProcessProxy repairs missing or local-loopback proxy env and respects foreign proxies', () => {
  const empty = {}
  const first = ensureProcessProxy(empty, 40123)
  assert.equal(first.changed, true)
  assert.equal(first.proxyUrl, 'http://127.0.0.1:40123')
  assert.equal(empty.HTTPS_PROXY, 'http://127.0.0.1:40123')
  assert.equal(empty.https_proxy, 'http://127.0.0.1:40123')
  assert.equal(empty.HTTP_PROXY, 'http://127.0.0.1:40123')
  assert.equal(empty.http_proxy, 'http://127.0.0.1:40123')
  assert.equal(empty.WARP_KIT_PROXY, 'http://127.0.0.1:40123')
  assert.equal(empty.NO_PROXY, '127.0.0.1,localhost,::1')
  assert.equal(empty.no_proxy, '127.0.0.1,localhost,::1')
  assert.equal(ensureProcessProxy(empty, 40123).changed, false, 'second pass is a no-op')

  const wrongPort = { HTTPS_PROXY: 'http://127.0.0.1:40000', NO_PROXY: '127.0.0.1,localhost,::1' }
  const fixed = ensureProcessProxy(wrongPort, 40123)
  assert.equal(fixed.changed, true)
  assert.equal(wrongPort.HTTPS_PROXY, 'http://127.0.0.1:40123')

  const foreign = { HTTPS_PROXY: 'http://proxy.corp:8080', NO_PROXY: 'corp.local' }
  const kept = ensureProcessProxy(foreign, 40123)
  assert.equal(kept.changed, false)
  assert.equal(kept.reason, 'non-WARP proxy already configured')
  assert.equal(foreign.HTTPS_PROXY, 'http://proxy.corp:8080')
  assert.equal(foreign.NO_PROXY, 'corp.local')
  assert.equal(foreign.HTTP_PROXY, undefined)

  assert.equal(ensureProcessProxy({}, 0).changed, false)
})

test('runCommandAsync reports output, missing binaries, and timeouts without throwing', async () => {
  const ok = await runCommandAsync(process.execPath, ['-e', "process.stdout.write('hello')"], { timeout: 2000 })
  assert.equal(ok.ok, true)
  assert.equal(ok.stdout, 'hello')

  const missing = await runCommandAsync(join(root, 'does-not-exist'), [], { timeout: 1000 })
  assert.equal(missing.ok, false)
  assert.equal(missing.missing, true)

  const slow = await runCommandAsync(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeout: 30 })
  assert.equal(slow.ok, false)
  assert.equal(slow.timedOut, true)
})

test('guardian health tick repairs proxy env, logs state changes, and skips while disabled or busy', async () => {
  const replies = [
    { ok: true, status: 'Connected', proxyPort: 40123, healed: [] },
    { ok: true, status: 'Connected', proxyPort: 40123, healed: [] },
    { ok: false, status: 'Disconnected', issue: 'warp-svc is inactive', healed: [] },
  ]
  let checks = 0
  const logs = []
  let enabled = true
  let busy = false
  const testEnv = {}
  const guardian = createGuardian({
    env: testEnv,
    enabled: () => enabled,
    isBusy: () => busy,
    checkHealth: async () => replies[Math.min(checks++, replies.length - 1)],
    log: (line) => logs.push(line),
  })

  await guardian.tick()
  assert.equal(checks, 1)
  assert.equal(testEnv.HTTPS_PROXY, 'http://127.0.0.1:40123')
  assert.ok(logs.some((l) => /process proxy env set to http:\/\/127\.0\.0\.1:40123/.test(l)))
  assert.ok(logs.some((l) => /WARP healthy \(Connected, proxy port 40123\)/.test(l)))

  const before = logs.length
  await guardian.tick()
  assert.equal(checks, 2)
  assert.equal(logs.length, before, 'unchanged healthy state must not spam logs')

  await guardian.tick()
  assert.equal(checks, 3)
  assert.ok(logs.some((l) => /WARP check: warp-svc is inactive/.test(l)))

  enabled = false
  await guardian.tick()
  assert.equal(checks, 3, 'disabled guardian must not probe WARP')

  enabled = true
  busy = true
  await guardian.tick()
  assert.equal(checks, 3, 'busy/reset-locked guardian must not probe WARP')
  guardian.stop()
})

test('guardian start runs periodic health ticks and stop halts them', async () => {
  let checks = 0
  const guardian = createGuardian({
    env: {},
    enabled: () => true,
    isBusy: () => false,
    healthIntervalMs: 60,
    checkHealth: async () => {
      checks++
      return { ok: true, status: 'Connected', proxyPort: 40000, healed: [] }
    },
    log: () => {},
  })
  guardian.start()
  assert.equal(await waitFor(() => checks >= 2, 2000), true)
  guardian.stop()
  await sleep(20)
  const frozen = checks
  await sleep(140)
  assert.equal(checks, frozen, 'stop must clear the health timer')
})

test('guardian background recovery retries with backoff, coalesces waiting sessions, and resumes on success', async () => {
  const calls = []
  const recovered = []
  const logs = []
  let attempts = 0
  const guardian = createGuardian({
    env: {},
    enabled: () => true,
    isBusy: () => false,
    recoveryDelaysMs: [10, 20, 40],
    rotate: async (source) => {
      calls.push(source)
      attempts++
      if (attempts < 3) return { ok: false, text: 'all routes limited' }
      return { ok: true, text: 'free again' }
    },
    onRecovered: async (info) => recovered.push(info),
    log: (line) => logs.push(line),
  })

  assert.equal(guardian.requestRecovery('ses_a', 'retry'), true)
  assert.equal(guardian.requestRecovery('ses_b', 'event'), true, 'second session joins the same wait')
  assert.equal(await waitFor(() => recovered.length === 1, 3000), true)
  assert.equal(attempts, 3)
  assert.deepEqual(calls, ['guardian:1', 'guardian:2', 'guardian:3'])
  assert.deepEqual(recovered[0].sessionIDs.sort(), ['ses_a', 'ses_b'])
  assert.equal(recovered[0].source, 'guardian:3')
  assert.ok(logs.some((l) => /recovery succeeded; resuming 2 session/.test(l)))
  assert.equal(guardian.status().pendingSessions.length, 0)
  assert.equal(guardian.status().stats.recoveries, 1)
  guardian.stop()
})

test('guardian recovery pauses after the configured attempts and stays open', async () => {
  let attempts = 0
  const logs = []
  const guardian = createGuardian({
    env: {},
    enabled: () => true,
    isBusy: () => false,
    recoveryDelaysMs: [5, 5],
    rotate: async () => {
      attempts++
      return { ok: false, text: 'all limited' }
    },
    log: (line) => logs.push(line),
  })
  guardian.requestRecovery('ses_x', 'test')
  assert.equal(await waitFor(() => logs.some((l) => /recovery paused after 2 attempts/.test(l)), 3000), true)
  assert.equal(attempts, 2)
  await sleep(30)
  assert.equal(attempts, 2, 'must not keep rotating after the cap')
  assert.deepEqual(guardian.status().pendingSessions, [])
  guardian.stop()
})

test('guardian busy lock contention does not burn recovery attempts', async () => {
  let attempts = 0
  const recovered = []
  const logs = []
  const guardian = createGuardian({
    env: {},
    enabled: () => true,
    isBusy: () => false,
    recoveryDelaysMs: [5, 5],
    rotate: async () => {
      attempts++
      if (attempts === 1) return { ok: false, busy: true }
      return { ok: true }
    },
    onRecovered: async (info) => recovered.push(info),
    log: (line) => logs.push(line),
  })
  guardian.requestRecovery('ses_busy', 'test')
  assert.equal(await waitFor(() => recovered.length === 1, 3000), true)
  assert.equal(attempts, 2)
  assert.ok(logs.some((l) => /another reset is running; waiting before retrying recovery/.test(l)))
  assert.ok(logs.some((l) => /attempt 1\/2/.test(l)))
  assert.deepEqual(recovered[0].sessionIDs, ['ses_busy'])
  guardian.stop()
})

test('guardian clearPending, cancelAll, disabled state, and stop suppress unneeded rotations', async () => {
  let rotations = 0
  let enabled = true
  const guardian = createGuardian({
    env: {},
    enabled: () => enabled,
    isBusy: () => false,
    recoveryDelaysMs: [40, 40],
    rotate: async () => {
      rotations++
      return { ok: true }
    },
    log: () => {},
  })

  guardian.requestRecovery('ses_clear', 'test')
  assert.equal(guardian.clearPending('ses_clear'), true)
  await sleep(70)
  assert.equal(rotations, 0, 'cleared session must not rotate')

  guardian.requestRecovery('ses_cancel', 'test')
  assert.equal(guardian.cancelAll('off'), true)
  await sleep(70)
  assert.equal(rotations, 0, 'cancelled recovery must not rotate')

  enabled = false
  assert.equal(guardian.requestRecovery('ses_off', 'test'), false)
  await sleep(60)
  assert.equal(rotations, 0)

  enabled = true
  guardian.requestRecovery('ses_stop', 'test')
  guardian.stop()
  await sleep(70)
  assert.equal(rotations, 0, 'stopped guardian must not rotate')
})

test('checkWarpHealth reports a healthy local proxy and its exit IP', async () => {
  fakeState('status', 'Connected')
  fakeState('proxy-mode', '1')
  fakeState('proxy-port', '40123')
  fakeState('proxy-up', '1')

  const res = await checkWarpHealth({ env })
  assert.equal(res.ok, true)
  assert.equal(res.status, 'Connected')
  assert.equal(res.proxyPort, 40123)
  assert.equal(res.ip, '203.0.113.9')
  assert.deepEqual(res.healed, [])
  assert.equal(res.issue, null)

  const curlCalls = readFileSync(env.FAKE_CURL_CALLS, 'utf8')
  assert.match(curlCalls, /-x http:\/\/127\.0\.0\.1:40123/)
})

test('checkWarpHealth reconnects a disconnected WARP route automatically', async () => {
  fakeState('status', 'Disconnected')
  fakeState('proxy-mode', '1')
  fakeState('proxy-port', '40000')
  fakeState('proxy-up', '1')
  env.FAKE_CONNECT_PROXY_UP = '1'

  const res = await checkWarpHealth({ env })
  assert.equal(res.ok, true)
  assert.ok(res.healed.includes('reconnected WARP'))
  const calls = readFileSync(env.FAKE_CALLS, 'utf8')
  assert.match(calls, /^connect$/m)
})

test('checkWarpHealth reconnects WARP when status is Connected but the local proxy is dead', async () => {
  fakeState('status', 'Connected')
  fakeState('proxy-mode', '1')
  fakeState('proxy-port', '40000')
  fakeState('proxy-up', '0')
  env.FAKE_CONNECT_PROXY_UP = '1'
  env.FAKE_DISCONNECT_PROXY_DOWN = '0'

  const res = await checkWarpHealth({ env })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.ok(res.healed.includes('reconnected WARP proxy'))
  const calls = readFileSync(env.FAKE_CALLS, 'utf8')
  assert.match(calls, /^disconnect$/m)
  assert.match(calls, /^connect$/m)
})

test('checkWarpHealth reports a dead local proxy when reconnect does not restore it', async () => {
  fakeState('status', 'Connected')
  fakeState('proxy-mode', '1')
  fakeState('proxy-port', '40000')
  fakeState('proxy-up', '0')
  env.FAKE_CONNECT_PROXY_UP = '0'

  const res = await checkWarpHealth({ env })
  assert.equal(res.ok, false)
  assert.match(res.issue, /local WARP proxy on port 40000 did not answer/)
})

test('checkWarpHealth does not try to restart an inactive warp-svc without root', async () => {
  fakeState('status', 'Disconnected')
  writeFileSync(env.FAKE_SVC_STATE, 'inactive')

  const res = await checkWarpHealth({ env })
  assert.equal(res.ok, false)
  assert.match(res.issue, /warp-svc is inactive/)
  assert.equal(readFileSync(env.FAKE_CALLS, 'utf8').includes('connect'), false)
})

test('checkWarpHealth supports tunnel mode without a proxy port', async () => {
  fakeState('status', 'Connected')
  fakeState('proxy-mode', '0')
  fakeState('proxy-up', '1')

  const res = await checkWarpHealth({ env })
  assert.equal(res.ok, true)
  assert.equal(res.proxyPort, null)
  assert.equal(res.ip, '203.0.113.9')
  const curlCalls = readFileSync(env.FAKE_CURL_CALLS, 'utf8')
  assert.doesNotMatch(curlCalls, /-x/)
})

test('checkWarpHealth reports missing warp-cli without throwing', async () => {
  const res = await checkWarpHealth({ env: { ...env, PATH: join(root, 'empty-bin') } })
  assert.equal(res.ok, false)
  assert.match(res.issue, /warp-cli not found/)
})
