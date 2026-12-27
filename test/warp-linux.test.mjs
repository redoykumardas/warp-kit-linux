import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as warp from '../lib/warp-linux.mjs'
import { runApplySync, runRestoreSync } from '../lib/warp-linux-reset.mjs'
import { runRestartCommand, runRotateCommand } from '../lib/warp-linux-usage.mjs'

const CLI = new URL('../lib/warp-linux-cli.mjs', import.meta.url).pathname
const BASE_PATH = process.env.PATH || ''

const ENV_KEYS = [
  'PATH', 'HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME', 'DISPLAY', 'WAYLAND_DISPLAY',
  'TMPDIR', 'TMP', 'TEMP',
  'WARPKIT_WARP_STATE_DIR', 'WARPKIT_SYSTEM_ROOT', 'WARPKIT_FAST_TIMING',
  'WARPKIT_WARP_CLI', 'WARPKIT_SYSTEMCTL', 'WARPKIT_CURL', 'WARPKIT_OPENCODE',
  'WARPKIT_NODE', 'WARPKIT_NO_APP_KILL', 'WARPKIT_NO_LAUNCH', 'WARPKIT_LAUNCH_CWD',
  'FAKE_STATE_DIR', 'FAKE_CALLS', 'FAKE_SVC_STATE', 'FAKE_SYSTEMCTL_CALLS',
  'FAKE_CURL_CALLS', 'FAKE_OPENCODE_CALLS', 'FAKE_LICENSE', 'FAKE_PROXY_MODE',
  'FAKE_PROXY_PORT', 'FAKE_NEW_CONF', 'FAKE_FAIL_STEP', 'FAKE_ALWAYS_LIMITED',
  'FAKE_STATUS',
]

let savedEnv
let root
let dirs

function writeExec(file, lines) {
  writeFileSync(file, [`#!${process.execPath}`, ...lines].join('\n') + '\n', 'utf8')
  chmodSync(file, 0o755)
}

function readText(file) {
  return readFileSync(file, 'utf8')
}

function runCli(args, envExtra = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...envExtra },
  })
}

beforeEach(() => {
  savedEnv = new Map()
  for (const key of ENV_KEYS) savedEnv.set(key, { had: Object.hasOwn(process.env, key), value: process.env[key] })

  root = mkdtempSync(join(tmpdir(), 'warpkit-linux-'))
  const bin = join(root, 'bin')
  const fakeState = join(root, 'fake-state')
  const home = join(root, 'home')
  const xdgState = join(root, 'xdg-state')
  const xdgData = join(root, 'xdg-data')
  const warpState = join(root, 'warp-state')
  const warpRoot = join(root, 'warpkit-root')
  const tmpLogs = join(root, 'tmp-logs')
  for (const d of [bin, fakeState, home, xdgState, xdgData, warpState, tmpLogs]) mkdirSync(d, { recursive: true })
  dirs = { bin, fakeState, home, xdgState, xdgData, warpState, warpRoot, tmpLogs }

  writeExec(join(bin, 'warp-cli'), [
    "const fs = require('fs');",
    "const path = require('path');",
    'const argv = process.argv.slice(2);',
    "const json = argv.includes('-j');",
    "const rest = argv.filter((a) => !['--accept-tos', '--no-ansi', '-j'].includes(a));",
    "const sub = rest.join(' ');",
    "if (process.env.FAKE_CALLS) fs.appendFileSync(process.env.FAKE_CALLS, sub + '\\n');",
    'const stateDir = process.env.WARPKIT_WARP_STATE_DIR;',
    'const fakeDir = process.env.FAKE_STATE_DIR;',
    "const readFake = (name) => { try { return fs.readFileSync(path.join(fakeDir, name), 'utf8').trim(); } catch (_) { return ''; } };",
    "const writeFake = (name, v) => { fs.mkdirSync(fakeDir, { recursive: true }); fs.writeFileSync(path.join(fakeDir, name), String(v)); };",
    "const out = (s) => process.stdout.write(String(s) + '\\n');",
    "if (process.env.FAKE_FAIL_STEP && sub.startsWith(process.env.FAKE_FAIL_STEP)) { process.stderr.write('fake failure at ' + sub + '\\n'); process.exit(1); }",
    "if (sub === 'status') {",
    "  if (json) out(JSON.stringify({ status: process.env.FAKE_STATUS || 'Connected' }));",
    "  else out('Status update: ' + (process.env.FAKE_STATUS || 'Connected'));",
    "} else if (sub === 'registration show') {",
    "  out('Device ID: fake-device');",
    "  out('License: ' + (process.env.FAKE_LICENSE || 'FAKE-SECRET-LICENSE'));",
    "} else if (sub === 'registration delete') {",
    "  out('Success');",
    "} else if (sub === 'registration new') {",
    "  out('Success');",
    "  if (stateDir && process.env.FAKE_NEW_CONF === '1') { fs.mkdirSync(stateDir, { recursive: true }); fs.writeFileSync(path.join(stateDir, 'conf.json'), JSON.stringify({ identity: 'new', nonce: Date.now() })); }",
    "} else if (sub === 'tunnel rotate-keys') {",
    "  if (stateDir) { const conf = path.join(stateDir, 'conf.json'); if (fs.existsSync(conf)) { let c = {}; try { c = JSON.parse(fs.readFileSync(conf, 'utf8')); } catch (_) {} c.rotated = (c.rotated || 0) + 1; fs.writeFileSync(conf, JSON.stringify(c)); } }",
    "  if (fakeDir) { fs.mkdirSync(fakeDir, { recursive: true }); let idx = 0; try { idx = Number(fs.readFileSync(path.join(fakeDir, 'ip-index'), 'utf8')) || 0; } catch (_) {} fs.writeFileSync(path.join(fakeDir, 'ip-index'), String(idx + 1)); }",
    "  out('Success');",
    "} else if (sub === 'mode proxy') {",
    "  writeFake('warp-mode', 'proxy');",
    "  out('Success');",
    "} else if (rest[0] === 'proxy' && rest[1] === 'port') {",
    "  writeFake('warp-proxy-port', rest[2]);",
    "  out('Success');",
    "} else if (rest[0] === 'settings') {",
    "  if (process.env.FAKE_PROXY_MODE === '1' || readFake('warp-mode') === 'proxy') { out('Mode: WarpProxy'); out('WarpProxy on port ' + (process.env.FAKE_PROXY_PORT || readFake('warp-proxy-port') || '40000')); }",
    "  else out('Mode: WarpWithDnsOverHttps');",
    '} else {',
    "  out('Success');",
    '}',
  ])

  writeExec(join(bin, 'systemctl'), [
    "const fs = require('fs');",
    "const path = require('path');",
    'const args = process.argv.slice(2);',
    "if (process.env.FAKE_SYSTEMCTL_CALLS) fs.appendFileSync(process.env.FAKE_SYSTEMCTL_CALLS, args.join(' ') + '\\n');",
    'const file = process.env.FAKE_SVC_STATE;',
    "const read = () => { try { return fs.readFileSync(file, 'utf8').trim(); } catch (_) { return 'active'; } };",
    'const write = (v) => { if (file) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, v); } };',
    "const out = (s) => process.stdout.write(String(s) + '\\n');",
    "if (args[0] === 'show') { out('loaded'); }",
    "else if (args[0] === 'is-active') { const s = read(); out(s); process.exit(s === 'active' ? 0 : 3); }",
    "else if (args[0] === 'is-enabled') { out('enabled'); }",
    "else if (args[0] === 'stop') { write('inactive'); }",
    "else if (args[0] === 'start') { write('active'); }",
    "else out('ok');",
  ])

  writeExec(join(bin, 'curl'), [
    "const fs = require('fs');",
    "const path = require('path');",
    'const args = process.argv.slice(2);',
    "if (process.env.FAKE_CURL_CALLS) fs.appendFileSync(process.env.FAKE_CURL_CALLS, args.join(' ') + '\\n');",
    "let idx = 0; try { idx = Number(fs.readFileSync(path.join(process.env.FAKE_STATE_DIR, 'ip-index'), 'utf8')) || 0; } catch (_) {}",
    "process.stdout.write('ip=203.0.113.' + (idx + 1) + '\\nwarp=on\\n');",
  ])

  writeExec(join(bin, 'opencode'), [
    "const fs = require('fs');",
    "const path = require('path');",
    'const args = process.argv.slice(2);',
    "if (process.env.FAKE_OPENCODE_CALLS) fs.appendFileSync(process.env.FAKE_OPENCODE_CALLS, JSON.stringify({ args, xdgState: process.env.XDG_STATE_HOME, httpsProxy: process.env.HTTPS_PROXY || null }) + '\\n');",
    "let idx = 0; try { idx = Number(fs.readFileSync(path.join(process.env.FAKE_STATE_DIR, 'ip-index'), 'utf8')) || 0; } catch (_) {}",
    "if (process.env.FAKE_ALWAYS_LIMITED === '1' || idx === 0) { process.stderr.write('FreeUsageLimitError: Free usage limit reached\\n'); process.exit(1); }",
    "process.stdout.write('FC_OK\\n');",
  ])

  process.env.PATH = `${bin}:${BASE_PATH}`
  process.env.HOME = home
  process.env.XDG_STATE_HOME = xdgState
  process.env.XDG_DATA_HOME = xdgData
  process.env.TMPDIR = tmpLogs
  process.env.TMP = tmpLogs
  process.env.TEMP = tmpLogs
  process.env.WARPKIT_WARP_STATE_DIR = warpState
  process.env.WARPKIT_SYSTEM_ROOT = warpRoot
  process.env.WARPKIT_FAST_TIMING = '1'
  process.env.FAKE_STATE_DIR = fakeState
  process.env.FAKE_CALLS = join(root, 'warp-calls.log')
  process.env.FAKE_SYSTEMCTL_CALLS = join(root, 'systemctl-calls.log')
  process.env.FAKE_CURL_CALLS = join(root, 'curl-calls.log')
  process.env.FAKE_OPENCODE_CALLS = join(root, 'opencode-calls.log')
  process.env.FAKE_LICENSE = 'FAKE-SECRET-LICENSE-VALUE'
  process.env.FAKE_SVC_STATE = join(root, 'svc-state')
  writeFileSync(process.env.FAKE_SVC_STATE, 'active')
})

afterEach(() => {
  for (const [key, prev] of savedEnv) {
    if (prev.had) process.env[key] = prev.value
    else delete process.env[key]
  }
  rmSync(root, { recursive: true, force: true })
})

function seedWarpState() {
  writeFileSync(join(dirs.warpState, 'conf.json'), JSON.stringify({ identity: 'old', keys: 'old-key' }))
  writeFileSync(join(dirs.warpState, 'settings.json'), JSON.stringify({ mode: 'warp+dot' }))
  writeFileSync(join(dirs.warpState, 'warp.db'), 'old-db')
  mkdirSync(join(dirs.warpState, 'nested'), { recursive: true })
  writeFileSync(join(dirs.warpState, 'nested', 'auth.json'), JSON.stringify({ token: 'old-auth' }))
}

test('lib/warp.mjs on Linux exposes the same eight helpers and validates inputs before spawning', () => {
  const expected = [
    'warpStatus', 'warpDry', 'warpApply', 'warpRestore', 'warpRestart',
    'warpCloseResetReopen', 'spawnAutoReset', 'rotateInPlace',
  ]
  const exported = Object.keys(warp).filter((k) => typeof warp[k] === 'function').sort()
  assert.deepEqual(exported, [...expected].sort())

  for (const junk of ['Junk', 'FULL', 'full', 'keys', 'nope', 42, true, {}, []]) {
    const r = warp.warpDry({ mode: junk })
    assert.equal(r.ok, false)
    assert.match(r.text, /invalid WARP mode/)
  }
  const badApply = warp.warpApply({ mode: 'nope' })
  assert.equal(badApply.ok, false)
  assert.match(badApply.text, /invalid WARP mode/)
  const badRestore = warp.warpRestore({ restoreId: '../../etc' })
  assert.equal(badRestore.ok, false)
  assert.match(badRestore.text, /invalid WARP restore id/)
  const badProxy = warp.warpDry({ proxy: 'http://bad host/proxy' })
  assert.equal(badProxy.ok, false)
  assert.match(badProxy.text, /invalid WARP proxy/)
})

test('dry-run explains the Linux plan, validates proxy, and mutates nothing', () => {
  const confPath = join(dirs.warpState, 'conf.json')
  const before = existsSync(confPath) ? readFileSync(confPath, 'utf8') : null
  const r = warp.warpDry({ mode: 'KeysOnly', proxy: 'http://bob:pw@127.0.0.1:40000' })
  assert.equal(r.ok, true)
  assert.match(r.text, /Mode: KeysOnly/)
  assert.match(r.text, /local proxy port 40000/)
  assert.match(r.text, /tunnel rotate-keys/)
  assert.match(r.text, /Dry run only\. Nothing was changed\./)
  assert.ok(!r.text.includes('bob:pw'), 'proxy credentials must be redacted')
  assert.ok(r.text.includes('[redacted]@'), 'proxy userinfo must be replaced with a marker')
  assert.equal(existsSync(join(dirs.warpRoot, 'backups')), false, 'dry-run must not create backups')
  assert.equal(existsSync(process.env.FAKE_CALLS), false, 'dry-run must not call warp-cli')
  assert.equal(existsSync(confPath) ? readFileSync(confPath, 'utf8') : null, before)
})

test('status redacts License values and proxy userinfo and reports service state', () => {
  process.env.FAKE_STATUS = 'Connected via http://alice:s3cr3t@127.0.0.1:40000'
  const r = warp.warpStatus()
  assert.equal(r.ok, true)
  assert.ok(!r.text.includes('FAKE-SECRET-LICENSE-VALUE'), 'License value must be redacted')
  assert.ok(!r.text.includes('s3cr3t'), 'proxy password must be redacted')
  assert.ok(r.text.includes('[redacted: License]'), 'License line must be replaced')
  assert.ok(r.text.includes('http://[redacted]@127.0.0.1:40000'), 'proxy userinfo must be redacted')
  assert.match(r.text, /--- warp-cli status ---/)
  assert.match(r.text, /--- warp-cli registration show ---/)
  assert.match(r.text, /warp-svc: active \(enabled\)/)
})

test('missing warp-cli and systemctl produce a friendly status instead of throwing', () => {
  const r = runCli(['status'], {
    PATH: '/nonexistent',
    WARPKIT_WARP_CLI: '',
    WARPKIT_SYSTEMCTL: '',
  })
  assert.match(r.stdout, /warp-cli status: command not found/)
  assert.match(r.stdout, /systemctl was not found on PATH/)
})

test('KeysOnly apply backs up state, rotates keys, keeps conf, and restore round-trips', () => {
  seedWarpState()
  const originals = {
    conf: readText(join(dirs.warpState, 'conf.json')),
    settings: readText(join(dirs.warpState, 'settings.json')),
    db: readText(join(dirs.warpState, 'warp.db')),
    auth: readText(join(dirs.warpState, 'nested', 'auth.json')),
  }

  const applied = runApplySync({
    mode: 'KeysOnly',
    proxy: 'http://127.0.0.1:40000',
    env: process.env,
    requireRoot: false,
  })
  assert.equal(applied.ok, true, applied.text)
  assert.match(applied.text, /Backup: /)
  assert.ok(!applied.text.includes('FAKE-SECRET-LICENSE-VALUE'))
  const calls = readText(process.env.FAKE_CALLS)
  assert.match(calls, /tunnel rotate-keys/)
  assert.match(calls, /proxy port 40000/)
  assert.match(calls, /mode proxy/)
  assert.match(calls, /connect/)
  assert.doesNotMatch(calls, /registration new/, 'KeysOnly must not re-register identity')
  assert.doesNotMatch(calls, /registration delete/)

  // conf was modified by fake rotate, auth was wiped, settings stayed, backup has originals.
  assert.notEqual(readText(join(dirs.warpState, 'conf.json')), originals.conf)
  assert.equal(existsSync(join(dirs.warpState, 'nested', 'auth.json')), false, 'KeysOnly wipes auth.json')
  assert.equal(readText(join(dirs.warpState, 'settings.json')), originals.settings)
  const backupsDir = join(dirs.warpRoot, 'backups')
  const backups = readdirSync(backupsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  assert.equal(backups.length, 1)
  const backupDir = join(backupsDir, backups[0])
  const manifest = JSON.parse(readText(join(backupDir, 'manifest.json')))
  assert.equal(manifest.status, 'completed')
  assert.equal(manifest.serviceRunning, true)
  assert.equal(manifest.files.length, 4)
  assert.equal(readText(join(backupDir, 'conf.json')), originals.conf)
  assert.equal(readText(join(backupDir, 'warp.db')), originals.db)
  assert.equal(readText(join(backupDir, 'auth.json')), originals.auth)

  // Mutate live files then restore last.
  writeFileSync(join(dirs.warpState, 'conf.json'), 'broken')
  writeFileSync(join(dirs.warpState, 'warp.db'), 'broken-db')
  writeFileSync(join(dirs.warpState, 'nested', 'auth.json'), 'broken-auth')
  const restored = runRestoreSync({ restoreId: 'last', env: process.env, requireRoot: false })
  assert.equal(restored.ok, true, restored.text)
  assert.equal(readText(join(dirs.warpState, 'conf.json')), originals.conf)
  assert.equal(readText(join(dirs.warpState, 'settings.json')), originals.settings)
  assert.equal(readText(join(dirs.warpState, 'warp.db')), originals.db)
  assert.equal(readText(join(dirs.warpState, 'nested', 'auth.json')), originals.auth)
  assert.equal(readText(process.env.FAKE_SVC_STATE).trim(), 'active')

  const byId = runRestoreSync({ restoreId: manifest.id, env: process.env, requireRoot: false })
  assert.equal(byId.ok, true, byId.text)
  const missing = runRestoreSync({ restoreId: 'does-not-exist', env: process.env, requireRoot: false })
  assert.equal(missing.ok, false)
  assert.match(missing.text, /was not found/)
})

test('Full apply re-registers identity and rolls back when a step fails', () => {
  seedWarpState()
  process.env.FAKE_NEW_CONF = '1'
  const originalConf = readText(join(dirs.warpState, 'conf.json'))
  const originalAuth = readText(join(dirs.warpState, 'nested', 'auth.json'))

  const applied = runApplySync({
    mode: 'Full',
    proxy: 'http://127.0.0.1:40000',
    env: process.env,
    requireRoot: false,
  })
  assert.equal(applied.ok, true, applied.text)
  const calls = readText(process.env.FAKE_CALLS)
  assert.match(calls, /registration delete/)
  assert.match(calls, /registration new/)
  assert.match(calls, /registration show/)
  assert.match(calls, /tunnel rotate-keys/)
  assert.match(calls, /proxy port 40000/)
  assert.match(calls, /mode proxy/)
  assert.match(calls, /^connect/m)
  const newConf = JSON.parse(readText(join(dirs.warpState, 'conf.json')))
  assert.equal(newConf.identity, 'new')
  assert.notEqual(newConf.nonce, undefined)
  assert.equal(existsSync(join(dirs.warpState, 'nested', 'auth.json')), false, 'Full deletes auth.json')
  assert.equal(existsSync(join(dirs.warpState, 'conf.json')), true)

  // Failure at proxy port (after Wipe/registration) must restore all originals.
  seedWarpState()
  process.env.FAKE_FAIL_STEP = 'proxy port'
  const failed = runApplySync({
    mode: 'Full',
    proxy: 'http://127.0.0.1:40000',
    env: process.env,
    requireRoot: false,
  })
  assert.equal(failed.ok, false)
  assert.match(failed.text, /Verification failed|proxy port/)
  assert.equal(readText(join(dirs.warpState, 'conf.json')), originalConf)
  assert.equal(readText(join(dirs.warpState, 'nested', 'auth.json')), originalAuth)
  const backups = readdirSync(join(dirs.warpRoot, 'backups'), { withFileTypes: true })
    .filter((e) => e.isDirectory()).map((e) => e.name)
  const manifests = backups.map((b) => JSON.parse(readText(join(dirs.warpRoot, 'backups', b, 'manifest.json'))))
  assert.ok(manifests.some((m) => m.status === 'restored'), 'failed apply must restore its backup')
})

test('rotateInPlace keeps OpenCode open, rotates keys, and verifies free usage', async () => {
  const result = await warp.rotateInPlace('KeysOnly', { timeoutMs: 30000 })
  assert.equal(result.ok, true, result.text)
  assert.equal(result.limited, false)
  assert.match(result.text, /keeping OpenCode open \(NoClose\)/)
  assert.match(result.text, /exit changed: 203\.0\.113\.1 -> 203\.0\.113\.2/)
  assert.match(result.text, /free usage works again\./)
  assert.match(result.text, /done\. back to vibecoding\./)
  assert.equal(existsSync(join(dirs.xdgState, 'opencode', 'warpkit-auth-reset')), false)
  assert.equal(existsSync(join(dirs.xdgState, 'opencode', 'warpkit-usage-reset')), false)
  assert.equal(existsSync(join(dirs.xdgState, 'opencode', 'warpkit-reset.lock')), false)

  const calls = readText(process.env.FAKE_CALLS)
  assert.match(calls, /^connect/m)
  assert.match(calls, /tunnel rotate-keys/)
  assert.match(calls, /^disconnect/m)
  const probeCalls = readText(process.env.FAKE_OPENCODE_CALLS).trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(probeCalls.length >= 4)
  for (const c of probeCalls) {
    assert.ok(c.args.includes('--standalone'))
    assert.ok(c.args.includes('opencode/deepseek-v4.1-flash-free'))
    assert.ok(!c.xdgState || c.xdgState.includes('warpkit-probe-'), 'probe must use isolated XDG dirs')
    assert.equal(c.httpsProxy, null, 'tunnel mode must unset proxy env for the probe')
  }
})

test('rotateInPlace uses the detected local proxy port and proxy env when WARP is in proxy mode', async () => {
  process.env.FAKE_PROXY_MODE = '1'
  process.env.FAKE_PROXY_PORT = '40123'
  const result = await warp.rotateInPlace('KeysOnly', { timeoutMs: 30000 })
  assert.equal(result.ok, true, result.text)
  assert.match(result.text, /WARP is in proxy mode \(port 40123\)/)
  const curlCalls = readText(process.env.FAKE_CURL_CALLS)
  assert.match(curlCalls, /-x http:\/\/127\.0\.0\.1:40123/)
  const probeCalls = readText(process.env.FAKE_OPENCODE_CALLS).trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(probeCalls.some((c) => c.httpsProxy === 'http://127.0.0.1:40123'))
})

test('rotateInPlace reports failure, writes the reset marker, and remembers bad exit buckets', async () => {
  process.env.FAKE_ALWAYS_LIMITED = '1'
  const result = await warp.rotateInPlace('KeysOnly', { timeoutMs: 30000 })
  assert.equal(result.ok, false)
  assert.equal(result.limited, true)
  assert.match(result.text, /rotating the local proxy route \(attempt 1 of 3\)/)
  assert.match(result.text, /rotating the local proxy route \(attempt 3 of 3\)/)
  assert.match(result.text, /the limit was still counted after this route\./)
  assert.ok(existsSync(join(dirs.xdgState, 'opencode', 'warpkit-usage-reset')))
  assert.equal(existsSync(join(dirs.xdgState, 'opencode', 'warpkit-reset.lock')), false)
  const bad = JSON.parse(readText(join(dirs.xdgState, 'opencode', 'warpkit-bad-ips.json')))
  assert.ok(bad['203.0.113.2'] > 0)
  assert.ok(bad['203.0.113.3'] > 0)
  assert.ok(bad['203.0.113.4'] > 0)
})

test('full restart rotates before closing, keeps auth, and relaunches (without killing the test process)', () => {
  process.env.WARPKIT_NO_APP_KILL = '1'
  process.env.WARPKIT_NO_LAUNCH = '1'
  mkdirSync(join(dirs.home, '.local', 'share', 'opencode'), { recursive: true })
  writeFileSync(join(dirs.home, '.local', 'share', 'opencode', 'auth.json'), '{"token":"keep"}')
  mkdirSync(join(dirs.xdgData, 'opencode'), { recursive: true })
  writeFileSync(join(dirs.xdgData, 'opencode', 'auth.json'), '{"token":"keep2"}')
  process.env.FAKE_NEW_CONF = '1'

  const result = runRestartCommand({ mode: 'Full', env: process.env })
  assert.equal(result.ok, true, result.text)
  assert.match(result.text, /closing OpenCode for the fresh restart/)
  assert.match(result.text, /reopening OpenCode on the fresh route/)
  assert.match(result.text, /free usage works again\./)
  assert.match(result.text, /OpenCode relaunched \(launch skipped by WARPKIT_NO_LAUNCH\)\./)
  assert.ok(
    result.text.indexOf('free usage works again') < result.text.indexOf('closing OpenCode for the fresh restart'),
    'rotation must finish before OpenCode is closed',
  )
  assert.equal(readText(join(dirs.home, '.local', 'share', 'opencode', 'auth.json')), '{"token":"keep"}')
  assert.equal(readText(join(dirs.xdgData, 'opencode', 'auth.json')), '{"token":"keep2"}')
  assert.equal(existsSync(join(dirs.xdgState, 'opencode', 'warpkit-auth-reset')), false)
  assert.equal(existsSync(join(dirs.xdgState, 'opencode', 'warpkit-usage-reset')), false)
  assert.equal(existsSync(join(dirs.xdgState, 'opencode', 'warpkit-reset.lock')), false)
  const calls = readText(process.env.FAKE_CALLS)
  assert.match(calls, /tunnel rotate-keys/)
  assert.doesNotMatch(calls, /registration new/)
})


test('non-root warpApply tries sudo -n, falls back to a manual command, and never leaks proxy credentials', () => {
  delete process.env.DISPLAY
  delete process.env.WAYLAND_DISPLAY
  writeExec(join(dirs.bin, 'sudo'), [
    "if (process.env.FAKE_SUDO_LOG) require('fs').appendFileSync(process.env.FAKE_SUDO_LOG, process.argv.slice(2).join(' ') + '\\n');",
    "process.stderr.write('sudo: a password is required\\n');",
    'process.exit(1);',
  ])
  const sudoLog = join(root, 'sudo.log')
  process.env.FAKE_SUDO_LOG = sudoLog
  const result = warp.warpApply({ mode: 'KeysOnly', proxy: 'http://bob:pw@127.0.0.1:40000' })
  delete process.env.FAKE_SUDO_LOG
  assert.equal(result.ok, false)
  assert.match(result.text, /needs root privileges/)
  assert.ok(
    result.text.includes(`sudo ${process.execPath} `),
    `manual command must use the current node binary:\n${result.text}`,
  )
  assert.match(result.text, /warp-linux-cli\.mjs apply --mode KeysOnly --proxy '?http:\/\/\[redacted\]@127\.0\.0\.1:40000'?/)
  assert.ok(!result.text.includes('bob'), 'proxy username must not leak')
  assert.ok(!result.text.includes('pw@'), 'proxy password must not leak')
  const logged = readText(sudoLog)
  assert.ok(!logged.includes('bob:pw'), 'proxy credentials must not be passed in argv')
  assert.ok(logged.includes('[redacted]@127.0.0.1:40000'))
  assert.equal(existsSync(join(dirs.warpRoot, 'backups')), false, 'non-root apply must not mutate state')
  assert.equal(existsSync(process.env.FAKE_CALLS), false)
})

test('non-root warpApply uses pkexec when a display is available', () => {
  process.env.DISPLAY = ':0'
  writeExec(join(dirs.bin, 'sudo'), [
    "process.stderr.write('sudo: a password is required\\n');",
    'process.exit(1);',
  ])
  const pkexecLog = join(root, 'pkexec.log')
  process.env.FAKE_PKEXEC_LOG = pkexecLog
  writeExec(join(dirs.bin, 'pkexec'), [
    "require('fs').appendFileSync(process.env.FAKE_PKEXEC_LOG, process.argv.slice(2).join(' ') + '\\n');",
    "process.stdout.write('pkexec-ok\\n');",
  ])
  const result = warp.warpApply({ mode: 'Full' })
  delete process.env.FAKE_PKEXEC_LOG
  assert.equal(result.ok, true)
  assert.equal(result.text, 'pkexec-ok')
  const logged = readText(pkexecLog)
  assert.match(logged, /warp-linux-cli\.mjs apply --mode Full --proxy http:\/\/127\.0\.0\.1:40000/)
  assert.equal(existsSync(process.env.FAKE_CALLS), false)
})

test('in-place rotation refuses to start when another live reset holds the lock', async () => {
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  try {
    const dir = join(dirs.xdgState, 'opencode')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'warpkit-reset.lock'), JSON.stringify({ pid: holder.pid, mode: 'inplace', startedAt: Date.now() }))
    const result = runRotateCommand({ mode: 'KeysOnly', env: process.env })
    assert.equal(result.ok, false)
    assert.equal(result.code, 3)
    assert.equal(result.busy, true)
    assert.match(result.text, /A WARP reset is already running; ignoring this request\./)
    assert.equal(existsSync(process.env.FAKE_CALLS), false)
    assert.ok(existsSync(join(dir, 'warpkit-reset.lock')), 'foreign lock must be left intact')

    const asyncResult = await warp.rotateInPlace('KeysOnly', { timeoutMs: 30000 })
    assert.equal(asyncResult.ok, false)
    assert.equal(asyncResult.busy, true)
    assert.match(asyncResult.text, /A WARP reset is already running; ignoring this request\./)
  } finally {
    try { holder.kill('SIGKILL'); } catch (_) {}
  }
})

test('CLI rejects unknown modes with exit code 2', () => {
  const r = runCli(['dry', '--mode', 'Junk'])
  assert.equal(r.status, 2)
  assert.match(r.stdout, /warpkit: invalid WARP mode: Junk/)
  assert.equal(existsSync(process.env.FAKE_CALLS), false)
})
