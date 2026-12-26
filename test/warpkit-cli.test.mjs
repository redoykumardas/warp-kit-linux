import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runCli } from '../lib/warpkit-cli.mjs'

const CLI = new URL('../bin/warpkit.mjs', import.meta.url).pathname
const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const BASE_PATH = process.env.PATH || ''

let root
let dirs
let baseEnv

function writeExec(file, lines) {
  writeFileSync(file, [`#!${process.execPath}`, ...lines].join('\n') + '\n', 'utf8')
  chmodSync(file, 0o755)
}

function readText(file) {
  return readFileSync(file, 'utf8')
}

function run(args, envExtra = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    cwd: dirs.home,
    env: { ...baseEnv, ...envExtra },
  })
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'warpkit-cli-'))
  const dirsToMake = {
    bin: join(root, 'bin'),
    home: join(root, 'home'),
    xdgState: join(root, 'xdg-state'),
    xdgData: join(root, 'xdg-data'),
    xdgConfig: join(root, 'xdg-config'),
    warpState: join(root, 'warp-state'),
    warpRoot: join(root, 'warpkit-root'),
    fakeState: join(root, 'fake-state'),
    tmpLogs: join(root, 'tmp-logs'),
    stateDir: join(root, 'state'),
  }
  dirs = dirsToMake
  for (const dir of Object.values(dirsToMake)) mkdirSync(dir, { recursive: true })

  writeExec(join(dirs.bin, 'warp-cli'), [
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

  writeExec(join(dirs.bin, 'systemctl'), [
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

  writeExec(join(dirs.bin, 'curl'), [
    "const fs = require('fs');",
    "const path = require('path');",
    'const args = process.argv.slice(2);',
    "if (process.env.FAKE_CURL_CALLS) fs.appendFileSync(process.env.FAKE_CURL_CALLS, args.join(' ') + '\\n');",
    "let idx = 0; try { idx = Number(fs.readFileSync(path.join(process.env.FAKE_STATE_DIR, 'ip-index'), 'utf8')) || 0; } catch (_) {}",
    "process.stdout.write('ip=203.0.113.' + (idx + 1) + '\\nwarp=on\\n');",
  ])

  writeExec(join(dirs.bin, 'opencode'), [
    "const fs = require('fs');",
    "const path = require('path');",
    'const args = process.argv.slice(2);',
    "if (process.env.FAKE_OPENCODE_CALLS) fs.appendFileSync(process.env.FAKE_OPENCODE_CALLS, JSON.stringify({ args, xdgState: process.env.XDG_STATE_HOME, httpsProxy: process.env.HTTPS_PROXY || null }) + '\\n');",
    "let idx = 0; try { idx = Number(fs.readFileSync(path.join(process.env.FAKE_STATE_DIR, 'ip-index'), 'utf8')) || 0; } catch (_) {}",
    "if (process.env.FAKE_ALWAYS_LIMITED === '1' || idx === 0) { process.stderr.write('FreeUsageLimitError: Free usage limit reached\\n'); process.exit(1); }",
    "process.stdout.write('FC_OK\\n');",
  ])

  const svcState = join(root, 'svc-state')
  writeFileSync(svcState, 'active')

  baseEnv = {
    ...process.env,
    PATH: `${dirs.bin}:${BASE_PATH}`,
    HOME: dirs.home,
    XDG_STATE_HOME: dirs.xdgState,
    XDG_DATA_HOME: dirs.xdgData,
    XDG_CONFIG_HOME: dirs.xdgConfig,
    WARP_KIT_STATE_DIR: dirs.stateDir,
    WARPKIT_WARP_STATE_DIR: dirs.warpState,
    WARPKIT_SYSTEM_ROOT: dirs.warpRoot,
    WARPKIT_FAST_TIMING: '1',
    HTTPS_PROXY: 'http://127.0.0.1:40000',
    HTTP_PROXY: 'http://127.0.0.1:40000',
    TMPDIR: dirs.tmpLogs,
    TMP: dirs.tmpLogs,
    TEMP: dirs.tmpLogs,
    FAKE_STATE_DIR: dirs.fakeState,
    FAKE_CALLS: join(root, 'warp-calls.log'),
    FAKE_SYSTEMCTL_CALLS: join(root, 'systemctl-calls.log'),
    FAKE_CURL_CALLS: join(root, 'curl-calls.log'),
    FAKE_OPENCODE_CALLS: join(root, 'opencode-calls.log'),
    FAKE_SVC_STATE: svcState,
    FAKE_LICENSE: 'FAKE-SECRET-LICENSE-VALUE',
  }
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

test('warpkit falls back to help and returns usage errors for bad input', () => {
  const help = run([])
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /warpkit <command> \[options\]/)
  assert.match(help.stdout, /warpkit status/)
  assert.match(help.stdout, /warpkit reset/)

  const version = run(['version'])
  assert.equal(version.status, 0, version.stderr)
  assert.equal(version.stdout.trim(), `warpkit ${PACKAGE.version}`)

  const unknown = run(['frobnicate'])
  assert.equal(unknown.status, 2)
  assert.match(unknown.stderr, /unknown command: frobnicate/)
  assert.match(unknown.stderr, /Run 'warpkit help' for usage\./)

  const badOption = run(['reset', '--bogus'])
  assert.equal(badOption.status, 2)
  assert.match(badOption.stderr, /unknown option: --bogus/)

  const missingValue = run(['dry-run', '--mode'])
  assert.equal(missingValue.status, 2)
  assert.match(missingValue.stderr, /option --mode requires a value/)

  const extra = run(['status', 'extra'])
  assert.equal(extra.status, 2)
  assert.match(extra.stderr, /unexpected argument: extra/)
})

test('status shows WARP and auto-reset state; on/off/toggle/auto persist without touching packs', () => {
  const before = run(['status'])
  assert.equal(before.status, 0, before.stderr)
  assert.match(before.stdout, /Auto-reset: OFF/)
  assert.match(before.stdout, /Prompt packs auto-apply: ON/)
  assert.match(before.stdout, /--- warp-cli status ---/)
  assert.match(before.stdout, /Status update: Connected/)
  assert.match(before.stdout, /--- warp-cli registration show ---/)
  assert.match(before.stdout, /warp-svc: active \(enabled\)/)
  assert.ok(!before.stdout.includes('FAKE-SECRET-LICENSE-VALUE'))
  assert.match(before.stdout, /\[redacted: License\]/)

  const stateFile = join(dirs.stateDir, 'state.json')
  assert.equal(JSON.parse(readText(stateFile)).autoReset, false)

  // status itself calls warp-cli; clear its call log before checking toggles.
  rmSync(baseEnv.FAKE_CALLS, { force: true })

  const on = run(['on'])
  assert.equal(on.status, 0, on.stderr)
  assert.match(on.stdout, /Auto-reset: ON/)
  let state = JSON.parse(readText(stateFile))
  assert.equal(state.autoReset, true)
  assert.equal(state.autoApply, true, 'on must not change prompt-pack auto-apply')

  const auto = run(['auto'])
  assert.equal(auto.status, 0, auto.stderr)
  assert.match(auto.stdout, /Auto-reset: ON/)

  // Turn prompt-pack auto-apply off directly; auto-reset toggles must not touch it.
  const packState = JSON.parse(readText(stateFile))
  packState.autoApply = false
  writeFileSync(stateFile, JSON.stringify(packState, null, 2))

  const toggle = run(['toggle'])
  assert.equal(toggle.status, 0, toggle.stderr)
  assert.match(toggle.stdout, /Auto-reset: OFF/)
  state = JSON.parse(readText(stateFile))
  assert.equal(state.autoReset, false)
  assert.equal(state.autoApply, false)

  const off = run(['off'])
  assert.equal(off.status, 0, off.stderr)
  assert.match(off.stdout, /Auto-reset: OFF/)
  state = JSON.parse(readText(stateFile))
  assert.equal(state.autoReset, false)
  assert.equal(state.autoApply, false)

  const bad = run(['auto', 'maybe'])
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /invalid auto value: maybe/)
  state = JSON.parse(readText(stateFile))
  assert.equal(state.autoReset, false)
  assert.equal(state.autoApply, false)
  assert.equal(existsSync(baseEnv.FAKE_CALLS), false, 'toggles must not call warp-cli')
})

test('dry-run validates input, redacts proxy credentials, and changes nothing', () => {
  const result = run([
    'dry-run',
    '--mode',
    'KeysOnly',
    '--proxy',
    'http://bob:pw@127.0.0.1:40000',
  ])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Mode: KeysOnly/)
  assert.match(result.stdout, /local proxy port 40000/)
  assert.match(result.stdout, /Dry run only\. Nothing was changed\./)
  assert.match(result.stdout, /http:\/\/\[redacted\]@127\.0\.0\.1:40000/)
  assert.ok(!result.stdout.includes('bob'))
  assert.ok(!result.stdout.includes('pw@'))
  assert.equal(existsSync(join(dirs.warpRoot, 'backups')), false)
  assert.equal(existsSync(baseEnv.FAKE_CALLS), false)

  const bad = run(['dry-run', '--mode', 'Junk'])
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /invalid WARP mode: Junk/)
  assert.equal(existsSync(baseEnv.FAKE_CALLS), false)
})

test('apply/restore explain sudo in non-TTY mode and delegate with redacted args', async () => {
  const manual = run([
    'apply',
    '--mode',
    'Full',
    '--proxy',
    'http://bob:pw@127.0.0.1:40000',
  ])
  assert.equal(manual.status, 2)
  assert.match(manual.stderr, /needs root privileges/)
  assert.match(manual.stderr, /Run this in a terminal/)
  assert.match(
    manual.stderr,
    /warp-linux-cli\.mjs apply --mode Full --proxy '?http:\/\/\[redacted\]@127\.0\.0\.1:40000'?/,
  )
  assert.ok(!manual.stderr.includes('bob'))
  assert.ok(!manual.stderr.includes('pw@'))
  assert.equal(existsSync(join(dirs.warpRoot, 'backups')), false)
  assert.equal(existsSync(baseEnv.FAKE_CALLS), false)

  const fullReset = run(['reset', '--full'])
  assert.equal(fullReset.status, 2)
  assert.match(fullReset.stderr, /warp-linux-cli\.mjs apply --mode Full/)
  assert.equal(existsSync(join(dirs.warpRoot, 'backups')), false)

  const calls = []
  let out = ''
  let err = ''
  const opts = (extra = {}) => ({
    env: baseEnv,
    stdout: (s) => { out += s },
    stderr: (s) => { err += s },
    spawnElevated: async (req) => {
      calls.push(req)
      return { status: 0, stdout: 'elevated-ok\n' }
    },
    ...extra,
  })

  let code = await runCli(
    ['apply', '--mode', 'KeysOnly', '--proxy', 'http://bob:pw@127.0.0.1:40000'],
    opts(),
  )
  assert.equal(code, 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].args.join(' '), 'apply --mode KeysOnly --proxy http://[redacted]@127.0.0.1:40000')
  assert.ok(!calls[0].args.join(' ').includes('bob'))
  assert.match(out, /elevated-ok/)

  out = ''
  err = ''
  code = await runCli(['restore'], opts())
  assert.equal(code, 0)
  assert.equal(calls[1].args.join(' '), 'restore --id last')

  code = await runCli(['restore', '--id', 'abc123'], opts())
  assert.equal(code, 0)
  assert.equal(calls[2].args.join(' '), 'restore --id abc123')

  code = await runCli(['restore', '../../etc'], opts())
  assert.equal(code, 2)
  assert.equal(calls.length, 3)
  assert.match(err, /invalid WARP restore id/)
})

test('reset performs the quick in-place rotation without needing root', () => {
  const result = run(['reset'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /keeping OpenCode open \(NoClose\)/)
  assert.match(result.stdout, /exit changed: 203\.0\.113\.1 -> 203\.0\.113\.2/)
  assert.match(result.stdout, /free usage works again\./)
  const calls = readText(baseEnv.FAKE_CALLS)
  assert.match(calls, /^connect/m)
  assert.match(calls, /tunnel rotate-keys/)
  assert.match(calls, /^disconnect/m)
  assert.equal(existsSync(join(dirs.xdgState, 'opencode', 'warpkit-reset.lock')), false)
})

test('reset exits 3 and leaves a live lock alone when another reset is running', () => {
  const lockDir = join(dirs.xdgState, 'opencode')
  const lockFile = join(lockDir, 'warpkit-reset.lock')
  mkdirSync(lockDir, { recursive: true })
  writeFileSync(
    lockFile,
    JSON.stringify({ pid: process.pid, mode: 'inplace', startedAt: Date.now() }),
  )

  const result = run(['reset'])
  assert.equal(result.status, 3, result.stdout + result.stderr)
  assert.match(result.stdout, /A WARP reset is already running; ignoring this request\./)
  assert.ok(existsSync(lockFile), 'foreign lock must be left intact')
  assert.equal(existsSync(baseEnv.FAKE_CALLS), false)
})

test('restart requires confirmation unless --yes is given', async () => {
  const blocked = run(['restart'])
  assert.equal(blocked.status, 2)
  assert.match(blocked.stderr, /needs confirmation/)
  assert.match(blocked.stderr, /--yes/)
  assert.equal(existsSync(baseEnv.FAKE_CALLS), false)

  let asked = ''
  let out = ''
  const cancelled = await runCli(['restart', '--mode', 'Full'], {
    env: baseEnv,
    stdout: (s) => { out += s },
    stderr: (s) => { out += s },
    confirm: async (question) => {
      asked = question
      return false
    },
  })
  assert.equal(cancelled, 1)
  assert.match(asked, /closes OpenCode/)
  assert.match(out, /Cancelled\./)
  assert.equal(existsSync(baseEnv.FAKE_CALLS), false)

  const confirmed = run(['restart', '--yes', '--mode', 'Full'], {
    WARPKIT_NO_APP_KILL: '1',
    WARPKIT_NO_LAUNCH: '1',
  })
  assert.equal(confirmed.status, 0, confirmed.stdout + confirmed.stderr)
  assert.match(confirmed.stdout, /free usage works again\./)
  assert.match(confirmed.stdout, /closing OpenCode for the fresh restart/)
  assert.match(confirmed.stdout, /reopening OpenCode on the fresh route/)
  assert.match(confirmed.stdout, /OpenCode relaunched \(launch skipped by WARPKIT_NO_LAUNCH\)\./)
  assert.equal(existsSync(join(dirs.xdgState, 'opencode', 'warpkit-auth-reset')), false)
})

test('doctor checks the installation and fails when WARP is disconnected', () => {
  const configDir = join(dirs.xdgConfig, 'opencode')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(
    join(configDir, 'opencode.json'),
    JSON.stringify({ plugins: [REPO_ROOT] }, null, 2) + '\n',
  )
  assert.equal(run(['on']).status, 0)

  const healthy = run(['doctor'])
  assert.equal(healthy.status, 0, healthy.stdout + healthy.stderr)
  assert.match(healthy.stdout, /WARP Kit doctor/)
  assert.match(healthy.stdout, /\[ok\] Node\.js/)
  assert.match(healthy.stdout, /\[ok\] warp-cli/)
  assert.match(healthy.stdout, /\[ok\] warp-svc: active/)
  assert.match(healthy.stdout, /\[ok\] WARP status: Connected/)
  assert.match(healthy.stdout, /\[ok\] opencode CLI/)
  assert.match(healthy.stdout, /\[ok\] OpenCode plugin config/)
  assert.match(healthy.stdout, /\[ok\] Auto-reset: ON/)
  assert.match(healthy.stdout, /Result: healthy/)

  const disconnected = run(['doctor'], { FAKE_STATUS: 'Disconnected' })
  assert.equal(disconnected.status, 1)
  assert.match(disconnected.stdout, /\[fail\] WARP status: Disconnected/)
  assert.match(disconnected.stdout, /check\(s\) failed/)

  // Older installs / `opencode plugin` wrote the deprecated singular `plugin` key.
  writeFileSync(
    join(configDir, 'opencode.json'),
    JSON.stringify({ plugin: [REPO_ROOT] }, null, 2) + '\n',
  )
  const legacyKey = run(['doctor'])
  assert.equal(legacyKey.status, 0, legacyKey.stdout + legacyKey.stderr)
  assert.match(legacyKey.stdout, /\[ok\] OpenCode plugin config/)

  rmSync(join(configDir, 'opencode.json'))
  const missingConfig = run(['doctor'])
  assert.equal(missingConfig.status, 1)
  assert.match(missingConfig.stdout, /\[fail\] OpenCode plugin config: not found/)
})

test('logs prints recent tails and validates --lines', () => {
  writeFileSync(
    join(dirs.tmpLogs, 'warpkit-auto.log'),
    'auto one\nauto two\nauto three\n',
  )
  writeFileSync(
    join(dirs.tmpLogs, 'warpkit-reset-20260101-010101.log'),
    'reset one\nreset two\n',
  )

  const result = run(['logs', '--lines', '2'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /WARP Kit logs/)
  assert.match(result.stdout, /warpkit-auto\.log \(last 2 lines\)/)
  assert.match(result.stdout, /auto two\nauto three/)
  assert.match(result.stdout, /warpkit-reset-20260101-010101\.log \(last 2 lines\)/)
  assert.match(result.stdout, /reset one\nreset two/)

  const bad = run(['logs', '--lines', '0'])
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /--lines must be an integer between 1 and 500/)

  const emptyDir = join(root, 'empty-tmp')
  const empty = run(['logs'], { TMPDIR: emptyDir, TMP: emptyDir, TEMP: emptyDir })
  assert.equal(empty.status, 0, empty.stderr)
  assert.match(empty.stdout, /No WARP Kit logs found yet\./)
})
