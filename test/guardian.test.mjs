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
    "let stdin = ''; try { stdin = fs.readFileSync(0, 'utf8'); } catch (_) {}",
    "if (process.env.FAKE_CURL_CALLS) fs.appendFileSync(process.env.FAKE_CURL_CALLS, JSON.stringify({ args, stdin }) + '\\n');",
    "let up = '1';",
    "try { up = fs.readFileSync(path.join(process.env.FAKE_STATE_DIR, 'proxy-up'), 'utf8').trim(); } catch (_) {}",
    "if (up === '0') { process.stderr.write('curl: (7) Failed to connect\\n'); process.exit(7); }",
    "if (process.env.FAKE_WARP_OFF === '1') { process.stdout.write('ip=203.0.113.9\\nwarp=off\\n'); process.exit(0); }",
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
  const call = JSON.parse(curlCalls.trim().split('\n').pop())
  assert.match(call.stdin, /proxy = "http:\/\/127\.0\.0\.1:40123"/)
  assert.equal(call.args.includes('-x'), false, 'proxy credentials/URL go through stdin config, not argv')
  assert.equal(call.args.some((a) => a.includes('127.0.0.1:40123')), false)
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
  const call = JSON.parse(curlCalls.trim().split('\n').pop())
  assert.doesNotMatch(call.stdin, /proxy =/)
  assert.equal(call.args.includes('-x'), false)
})

test('checkWarpHealth treats a trace with warp=off as unhealthy', async () => {
  fakeState('status', 'Connected')
  fakeState('proxy-mode', '0')
  fakeState('proxy-up', '1')
  env.FAKE_WARP_OFF = '1'
  try {
    const res = await checkWarpHealth({ env, reconnect: false })
    assert.equal(res.ok, false)
    assert.match(res.issue, /warp=off|WARP route did not answer/)
    assert.match(res.issue, /reconnect deferred/)
  } finally {
    delete env.FAKE_WARP_OFF
  }
})

test('checkWarpHealth reports missing warp-cli without throwing', async () => {
  const res = await checkWarpHealth({ env: { ...env, PATH: join(root, 'empty-bin') } })
  assert.equal(res.ok, false)
  assert.match(res.issue, /warp-cli not found/)
})

test('guardian cooldown recovery waits for the provider reset and resumes without rotating WARP', async () => {
  let rotations = 0
  const recovered = []
  const logs = []
  const guardian = createGuardian({
    env: {},
    enabled: () => true,
    rotate: async () => {
      rotations++
      return { ok: true }
    },
    onRecovered: async (info) => recovered.push(info),
    log: (line) => logs.push(line),
  })

  const until = Date.now() + 40
  assert.equal(guardian.requestCooldownRecovery('ses_q', { until, source: 'retry' }), true)
  assert.equal(guardian.requestCooldownRecovery('ses_r', { until, source: 'event' }), true)
  assert.equal(guardian.requestCooldownRecovery('ses_bad', { until: 'not-a-time' }), false)
  assert.deepEqual(guardian.status().pendingCooldownSessions.sort(), ['ses_q', 'ses_r'])

  assert.equal(await waitFor(() => recovered.length === 1, 2000), true)
  assert.equal(rotations, 0, 'provider cooldown must never rotate WARP')
  assert.deepEqual([...recovered[0].sessionIDs].sort(), ['ses_q', 'ses_r'])
  assert.equal(recovered[0].source, 'provider-cooldown')
  assert.equal(guardian.status().stats.cooldownRecoveries, 1)
  assert.deepEqual(guardian.status().pendingCooldownSessions, [])
  assert.ok(logs.some((line) => /waiting .*provider cooldown before resuming .*no WARP rotation/.test(line)))
  assert.ok(logs.some((line) => /provider cooldown ended; resuming 2 session\(s\) without rotating WARP/.test(line)))
  guardian.stop()
})

test('guardian cooldown recovery respects clearPending, cancelAll, disabled state, and stop', async () => {
  let recovered = 0
  let rotations = 0
  let enabled = true
  const guardian = createGuardian({
    env: {},
    enabled: () => enabled,
    rotate: async () => {
      rotations++
      return { ok: true }
    },
    onRecovered: async () => { recovered++ },
    log: () => {},
  })

  guardian.requestCooldownRecovery('ses_clear', { until: Date.now() + 40 })
  assert.equal(guardian.clearPending('ses_clear'), true)
  await sleep(70)
  assert.equal(recovered, 0, 'cleared cooldown session must not resume')

  guardian.requestCooldownRecovery('ses_cancel', { until: Date.now() + 40 })
  assert.equal(guardian.cancelAll('off'), true)
  await sleep(70)
  assert.equal(recovered, 0, 'cancelled cooldown session must not resume')

  enabled = false
  assert.equal(guardian.requestCooldownRecovery('ses_off', { until: Date.now() }), false)
  await sleep(40)
  assert.equal(recovered, 0)

  enabled = true
  guardian.requestCooldownRecovery('ses_stop', { until: Date.now() + 40 })
  guardian.stop()
  await sleep(70)
  assert.equal(recovered, 0, 'stopped guardian must not resume')
  assert.equal(rotations, 0)
})
