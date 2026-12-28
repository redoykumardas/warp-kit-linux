import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const INSTALL_SCRIPT = join(REPO_ROOT, 'scripts', 'quick-install-linux.sh')
const UNINSTALL_SCRIPT = join(REPO_ROOT, 'scripts', 'uninstall-linux.sh')
const WARP_INSTALL_SCRIPT = join(REPO_ROOT, 'scripts', 'install-cloudflare-warp-linux.sh')
const BASE_PATH = process.env.PATH || ''
const NODE_DIR = dirname(process.execPath)
const STAMP_RE = /\.warpkit-bak\.\d{14}$/

let root
let f
let env
let savedPath

function writeExec(file, lines) {
  writeFileSync(file, [`#!${process.execPath}`, ...lines].join('\n') + '\n', 'utf8')
  chmodSync(file, 0o755)
}

function readText(file) {
  return readFileSync(file, 'utf8')
}

function copyFixture(dir, extra = '') {
  mkdirSync(dir, { recursive: true })
  cpSync(join(REPO_ROOT, 'lib'), join(dir, 'lib'), { recursive: true })
  cpSync(join(REPO_ROOT, 'bin'), join(dir, 'bin'), { recursive: true })
  cpSync(join(REPO_ROOT, 'scripts'), join(dir, 'scripts'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'warp-kit-linux',
    version: '0.0.0-fixture',
    type: 'module',
  }, null, 2) + '\n')
  writeFileSync(join(dir, '.warpkit-installed'), 'fixture\n')
  if (extra) writeFileSync(join(dir, extra), 'fixture\n')
}

function makeFixture(opts = {}, existingBase = null) {
  const base = existingBase || mkdtempSync(join(tmpdir(), 'warpkit-installer-'))
  const home = opts.home || join(base, 'home')
  const dirs = {
    root: base,
    fakeBin: join(base, 'fake-bin'),
    home,
    xdgConfig: join(base, 'xdg-config'),
    xdgState: join(base, 'xdg-state'),
    xdgData: join(base, 'xdg-data'),
    xdgCache: join(base, 'xdg-cache'),
    installDir: opts.installDir || join(home, '.local', 'share', 'warp-kit-linux'),
    binDir: opts.binDir || join(home, '.local', 'bin'),
    tmp: join(base, 'tmp'),
    helperRoot: join(base, 'helper-root'),
  }
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true })
  const systemPaths = {
    systemRoot: join(base, 'system-root'),
    warpState: join(base, 'warp-state'),
    warpLogs: join(base, 'warp-logs'),
    warpSource: join(base, 'cloudflare-client.list'),
    warpKeyring: join(base, 'cloudflare-warp-archive-keyring.gpg'),
  }
  const calls = join(base, 'calls.log')
  const aptCalls = join(base, 'apt-calls.log')
  const sudoCalls = join(base, 'sudo-calls.log')

  writeExec(join(dirs.fakeBin, 'warp-cli'), [
    "const fs = require('fs');",
    "const path = require('path');",
    'const args = process.argv.slice(2);',
    "const json = args.includes('-j');",
    "const rest = args.filter((a) => !['--accept-tos', '--no-ansi', '-j'].includes(a));",
    "const sub = rest.join(' ');",
    "if (process.env.FAKE_CALLS) fs.appendFileSync(process.env.FAKE_CALLS, 'warp-cli ' + sub + '\\n');",
    'const fakeDir = process.env.FAKE_STATE_DIR;',
    "const out = (s) => process.stdout.write(String(s) + '\\n');",
    "if (process.env.FAKE_WARP_FAIL === '1') { process.stderr.write('fake warp failure\\n'); process.exit(1); }",
    "if (sub === 'status') {",
    "  if (json) out(JSON.stringify({ status: process.env.FAKE_STATUS || 'Connected' }));",
    "  else out('Status update: ' + (process.env.FAKE_STATUS || 'Connected'));",
    "} else if (sub === 'registration show') {",
    "  out('Device ID: fixture-device');",
    "  out('License: FIXTURE-SECRET-LICENSE');",
    "} else if (sub === 'registration new') {",
    "  out('Success');",
    "} else if (rest[0] === 'proxy' && rest[1] === 'port') {",
    "  if (fakeDir) fs.writeFileSync(path.join(fakeDir, 'proxy-port'), rest[2]);",
    "  out('Success');",
    "} else if (sub === 'mode proxy') {",
    "  if (fakeDir) fs.writeFileSync(path.join(fakeDir, 'mode'), 'proxy');",
    "  out('Success');",
    "} else if (rest[0] === 'settings') {",
    "  const port = fakeDir && fs.existsSync(path.join(fakeDir, 'proxy-port')) ? fs.readFileSync(path.join(fakeDir, 'proxy-port'), 'utf8').trim() : '40000';",
    "  if (fakeDir && fs.existsSync(path.join(fakeDir, 'mode'))) { out('Mode: WarpProxy'); out('WarpProxy on port ' + port); }",
    "  else out('Mode: WarpWithDnsOverHttps');",
    '} else {',
    "  out('Success');",
    '}',
  ])
  writeExec(join(dirs.fakeBin, 'warp-svc'), ["process.exit(0);"])
  writeExec(join(dirs.fakeBin, 'systemctl'), [
    "const fs = require('fs');",
    'const args = process.argv.slice(2);',
    "if (process.env.FAKE_CALLS) fs.appendFileSync(process.env.FAKE_CALLS, 'systemctl ' + args.join(' ') + '\\n');",
    "const out = (s) => process.stdout.write(String(s) + '\\n');",
    "if (args[0] === 'is-active') { out('active'); process.exit(0); }",
    "if (args[0] === 'show') out('loaded');",
    "if (args[0] === 'is-enabled') out('enabled');",
    "else out('ok');",
  ])
  writeExec(join(dirs.fakeBin, 'curl'), [
    "const fs = require('fs');",
    'const args = process.argv.slice(2);',
    "if (process.env.FAKE_CURL_CALLS) fs.appendFileSync(process.env.FAKE_CURL_CALLS, args.join(' ') + '\\n');",
    "process.stdout.write('ip=203.0.113.10\\nwarp=on\\n');",
  ])
  writeExec(join(dirs.fakeBin, 'apt-get'), [
    "const fs = require('fs');",
    "if (process.env.FAKE_APT_CALLS) fs.appendFileSync(process.env.FAKE_APT_CALLS, 'apt-get ' + process.argv.slice(2).join(' ') + '\\n');",
    "process.stdout.write('apt stub ok\\n');",
  ])
  writeExec(join(dirs.fakeBin, 'sudo'), [
    "const fs = require('fs');",
    "const { spawnSync } = require('child_process');",
    'const args = process.argv.slice(2);',
    "if (process.env.FAKE_SUDO_CALLS) fs.appendFileSync(process.env.FAKE_SUDO_CALLS, args.join(' ') + '\\n');",
    "const r = spawnSync(args[0], args.slice(1), { stdio: 'inherit', env: process.env });",
    'process.exit(typeof r.status === \'number\' ? r.status : 1);',
  ])

  const fakeState = join(base, 'fake-state')
  mkdirSync(fakeState, { recursive: true })
  const envBase = {
    ...process.env,
    PATH: `${dirs.fakeBin}:${NODE_DIR}:${BASE_PATH}`,
    HOME: dirs.home,
    XDG_CONFIG_HOME: dirs.xdgConfig,
    XDG_STATE_HOME: dirs.xdgState,
    XDG_DATA_HOME: dirs.xdgData,
    XDG_CACHE_HOME: dirs.xdgCache,
    TMPDIR: dirs.tmp,
    TMP: dirs.tmp,
    TEMP: dirs.tmp,
    WARPKIT_INSTALL_TEST_MODE: '1',
    WARPKIT_UNINSTALL_TEST_MODE: '1',
    WARPKIT_TEST_SANDBOX_ROOT: base,
    WARPKIT_TEST_PINNED_COMMIT: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    WARPKIT_TEST_REPO_URL: 'https://example.invalid/never-cloned.git',
    WARPKIT_TEST_HELPER_ROOT: dirs.helperRoot,
    WARPKIT_HELPER_ROOT: dirs.helperRoot,
    WARPKIT_INSTALL_DIR: dirs.installDir,
    WARPKIT_BIN_DIR: dirs.binDir,
    WARPKIT_SYSTEM_ROOT: systemPaths.systemRoot,
    WARPKIT_WARP_STATE_DIR: systemPaths.warpState,
    WARPKIT_WARP_LOG_DIR: systemPaths.warpLogs,
    WARPKIT_WARP_SOURCE_LIST: systemPaths.warpSource,
    WARPKIT_WARP_KEYRING: systemPaths.warpKeyring,
    FAKE_STATE_DIR: fakeState,
    FAKE_CALLS: calls,
    FAKE_APT_CALLS: aptCalls,
    FAKE_SUDO_CALLS: sudoCalls,
  }
  for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'WARP_KIT_STATE_DIR']) delete envBase[key]
  return { ...dirs, ...systemPaths, fakeState, calls, aptCalls, sudoCalls, env: envBase }
}

function runScript(script, args, fixture = f, envExtra = {}) {
  return spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    cwd: fixture.root,
    env: { ...fixture.env, ...envExtra },
  })
}

function configPath(fixture = f) {
  return join(fixture.xdgConfig, 'opencode', 'opencode.json')
}

function writeConfig(fixture, value) {
  const file = configPath(fixture)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
}

function seedRc(files = ['.bashrc', '.zshrc', '.profile']) {
  const contents = {
    '.bashrc': '# user bashrc\nexport USER_BASHRC=1\n',
    '.zshrc': '# user zshrc\nexport USER_ZSHRC=1\n',
    '.profile': '# user profile\nexport USER_PROFILE=1\n',
  }
  for (const name of files) writeFileSync(join(f.home, name), contents[name])
}

function configBackups(fixture = f) {
  const dir = dirname(configPath(fixture))
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => name.startsWith('opencode.json.warpkit-bak.') && STAMP_RE.test(name))
}

function assertBashSyntax(file) {
  const res = spawnSync('bash', ['-n', file], { encoding: 'utf8' })
  assert.equal(res.status, 0, `bash -n ${file}: ${res.stderr}`)
}

beforeEach(() => {
  savedPath = process.env.PATH
  root = mkdtempSync(join(tmpdir(), 'warpkit-installer-test-'))
  f = makeFixture({}, root)
  env = f.env
})

afterEach(() => {
  process.env.PATH = savedPath
  rmSync(root, { recursive: true, force: true })
})

test('quick installer installs CLI/config/state/shell blocks idempotently and handles BIN_DIR changes', () => {
  copyFixture(f.installDir)
  seedRc()
  writeConfig(f, {
    $schema: 'https://opencode.ai/config.json',
    theme: 'dark',
    plugin: ['@existing/plugin', '/home/someone/warp-kit-linux'],
    plugins: ['@new/plugin', 'warp-kit-linux', 'opencode-warp-kit'],
  })

  const res = runScript(INSTALL_SCRIPT, [])
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.match(res.stdout, /WARP is connected/)
  assert.match(res.stdout, /Auto-reset: ON/)
  assert.match(res.stdout, /Done! WARP Kit is installed and connected/)
  assert.doesNotMatch(res.stdout, /FIXTURE-SECRET-LICENSE/)
  assert.doesNotMatch(res.stderr, /failed/i)

  const link = join(f.binDir, 'warpkit')
  assert.equal(lstatSync(link).isSymbolicLink(), true)
  assert.equal(readlinkSync(link), join(f.installDir, 'bin', 'warpkit.mjs'))

  const config = JSON.parse(readText(configPath(f)))
  assert.equal(config.$schema, 'https://opencode.ai/config.json')
  assert.equal(config.theme, 'dark')
  assert.deepEqual(config.plugin, ['@existing/plugin', f.installDir])
  assert.deepEqual(config.plugins, ['@new/plugin'])
  const backups = configBackups(f)
  assert.equal(backups.length, 1)
  const backupData = JSON.parse(readText(join(dirname(configPath(f)), backups[0])))
  assert.deepEqual(backupData.plugin, ['@existing/plugin', '/home/someone/warp-kit-linux'])

  const state = JSON.parse(readText(join(f.xdgConfig, 'opencode', 'warp-kit', 'state.json')))
  assert.equal(state.autoReset, true)
  assert.equal(state.packs.length, 4)

  const calls = readText(f.calls)
  assert.match(calls, /warp-cli proxy port 40000/)
  assert.match(calls, /warp-cli mode proxy/)
  assert.match(calls, /warp-cli connect/)
  assert.doesNotMatch(calls, /registration new/)

  const proxyMarkers = /^# >>> warp-kit proxy >>>$/gm
  const pathMarkers = /^# >>> warp-kit path >>>$/gm
  for (const rc of ['bashrc', 'zshrc', 'profile']) {
    const file = join(f.home, `.${rc}`)
    const text = readText(file)
    assert.match(text, new RegExp(`USER_${rc.toUpperCase()}=1`), 'user shell line must survive')
    assert.equal((text.match(proxyMarkers) || []).length, 1, `${rc} proxy block once`)
    assert.equal((text.match(pathMarkers) || []).length, 1, `${rc} path block once`)
    assert.match(text, /opencode\(\)/)
    assert.match(text, new RegExp(f.binDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assertBashSyntax(file)
  }

  // Existing NO_PROXY entries are preserved, and the launch wrapper merges too.
  const probeBinDir = join(f.root, 'shell-probe')
  mkdirSync(probeBinDir, { recursive: true })
  writeExec(join(probeBinDir, 'opencode'), [
    "process.stdout.write([process.env.HTTPS_PROXY, process.env.NO_PROXY, process.env.no_proxy].join('|'));",
  ])
  const bashrcProbe = join(f.home, '.bashrc')
  const sourced = spawnSync('bash', ['-c', `source ${JSON.stringify(bashrcProbe)}; printf '%s' "$NO_PROXY"`], {
    encoding: 'utf8',
    env: { ...f.env, NO_PROXY: 'corp.local,10.0.0.0/8', no_proxy: 'corp.local,10.0.0.0/8' },
  })
  assert.equal(sourced.status, 0, sourced.stderr)
  assert.equal(sourced.stdout, 'corp.local,10.0.0.0/8,127.0.0.1,localhost,::1')
  const wrapped = spawnSync('bash', ['-c', `source ${JSON.stringify(bashrcProbe)}; opencode`], {
    encoding: 'utf8',
    env: {
      ...f.env,
      PATH: `${probeBinDir}:${f.env.PATH}`,
      NO_PROXY: 'corp.local',
      no_proxy: 'corp.local',
    },
  })
  assert.equal(wrapped.status, 0, wrapped.stderr)
  assert.match(wrapped.stdout, /^http:\/\/127\.0\.0\.1:40000\|corp\.local,127\.0\.0\.1,localhost,::1\|corp\.local,127\.0\.0\.1,localhost,::1$/)

  // Running again keeps the same config and exactly one of each shell block.
  const rerun = runScript(INSTALL_SCRIPT, [])
  assert.equal(rerun.status, 0, `${rerun.stdout}\n${rerun.stderr}`)
  const configAgain = JSON.parse(readText(configPath(f)))
  assert.deepEqual(configAgain.plugin, config.plugin)
  assert.deepEqual(configAgain.plugins, config.plugins)
  for (const rc of ['bashrc', 'zshrc', 'profile']) {
    const text = readText(join(f.home, `.${rc}`))
    assert.equal((text.match(proxyMarkers) || []).length, 1)
    assert.equal((text.match(pathMarkers) || []).length, 1)
  }

  // Changing the command folder replaces the old PATH block with the new one.
  const binDir2 = join(f.home, '.local', 'other-bin')
  const moved = runScript(INSTALL_SCRIPT, [], f, { WARPKIT_BIN_DIR: binDir2 })
  assert.equal(moved.status, 0, `${moved.stdout}\n${moved.stderr}`)
  const bashrc = readText(join(f.home, '.bashrc'))
  assert.equal((bashrc.match(pathMarkers) || []).length, 1)
  assert.match(bashrc, /other-bin/)
  const pathBlock = bashrc.split('# >>> warp-kit path >>>')[1].split('# <<< warp-kit path <<<')[0]
  assert.doesNotMatch(pathBlock, new RegExp(f.binDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.equal(readlinkSync(join(binDir2, 'warpkit')), join(f.installDir, 'bin', 'warpkit.mjs'))
})

test('quick installer creates .profile when no shell rc exists and preserves manual invariants', () => {
  copyFixture(f.installDir)
  // Fresh HOME with no startup files; config/state dirs stay under the same
  // test sandbox.
  const home = join(root, 'empty-home')
  mkdirSync(home, { recursive: true })
  const runEnv = { HOME: home }
  const res = runScript(INSTALL_SCRIPT, [], f, runEnv)
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.match(res.stdout, /Created/)
  const profile = readText(join(home, '.profile'))
  assert.match(profile, /# >>> warp-kit proxy >>>/)
  assert.match(profile, /# >>> warp-kit path >>>/)
  assertBashSyntax(join(home, '.profile'))

  // Uninstall must remove the created profile, empty config, and all state.
  const uninstall = runScript(UNINSTALL_SCRIPT, [], f, runEnv)
  assert.equal(uninstall.status, 0, `${uninstall.stdout}\n${uninstall.stderr}`)
  assert.equal(existsSync(join(home, '.profile')), false)
  assert.equal(existsSync(f.installDir), false)
  assert.equal(existsSync(join(f.binDir, 'warpkit')), false)
  assert.equal(existsSync(join(f.xdgConfig, 'opencode', 'opencode.json')), false)
  assert.equal(existsSync(join(f.xdgConfig, 'opencode', 'warp-kit')), false)
})

test('quick installer handles help, bad options, non-Linux, unsafe folders, and malformed config', () => {
  const help = runScript(INSTALL_SCRIPT, ['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /WARP Kit quick installer/)
  const badOpt = runScript(INSTALL_SCRIPT, ['--bogus'])
  assert.equal(badOpt.status, 2)
  assert.match(badOpt.stderr, /unknown option: --bogus/)
  assert.match(badOpt.stderr, /Usage:/)

  // Non-Linux is rejected before touching anything.
  writeExec(join(f.fakeBin, 'uname'), ["process.stdout.write('Darwin\\n');"])
  const nonLinux = runScript(INSTALL_SCRIPT, [])
  assert.equal(nonLinux.status, 1)
  assert.match(nonLinux.stderr, /Linux only/)
  writeExec(join(f.fakeBin, 'uname'), ["process.stdout.write('Linux\\n');"])

  // A non-WARP-Kit folder is never cloned over or deleted.
  writeFileSync(join(f.installDir, 'important.txt'), 'keep\n')
  const unsafe = runScript(INSTALL_SCRIPT, [])
  assert.equal(unsafe.status, 1)
  assert.match(unsafe.stderr, /exists and is not a pinned warp-kit git checkout/)
  assert.equal(readText(join(f.installDir, 'important.txt')), 'keep\n')

  // A malformed opencode.json aborts with a clear error and is left untouched.
  rmSync(join(f.installDir, 'important.txt'), { force: true })
  copyFixture(f.installDir)
  seedRc()
  writeConfig(f, '{"broken":')
  const malformed = runScript(INSTALL_SCRIPT, [])
  assert.equal(malformed.status, 1)
  assert.match(malformed.stderr, /cannot parse/)
  assert.equal(readText(configPath(f)), '{"broken":')
  assert.equal(configBackups(f).length, 0)
})

test('installer failure in WARP verification exits non-zero without showing a false success or enabling auto-reset', () => {
  copyFixture(f.installDir)
  seedRc()
  writeConfig(f, { plugin: [] })
  // Keep the bounded wait loop fast without touching any real state.
  writeExec(join(f.fakeBin, 'sleep'), ['process.exit(0);'])
  const res = runScript(INSTALL_SCRIPT, [], f, { FAKE_WARP_FAIL: '1' })
  assert.notEqual(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.doesNotMatch(res.stdout, /Done! WARP Kit is installed/)
  const stateFile = join(f.xdgConfig, 'opencode', 'warp-kit', 'state.json')
  assert.equal(existsSync(stateFile), false, 'auto-reset must not be enabled before WARP verification succeeds')
})

test('uninstaller removes every WARP Kit artifact and restores shell files', () => {
  copyFixture(f.installDir)
  seedRc()
  writeConfig(f, {
    $schema: 'https://opencode.ai/config.json',
    theme: 'dark',
    plugin: ['@existing/plugin', '/home/someone/warp-kit-linux'],
    plugins: ['@new/plugin', 'warp-kit-linux'],
  })
  const install = runScript(INSTALL_SCRIPT, [])
  assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`)
  const installed = JSON.parse(readText(configPath(f)))
  assert.deepEqual(installed.plugin, ['@existing/plugin', f.installDir])
  assert.ok(installed.plugin.includes(f.installDir))

  // Simulate runtime artifacts produced after install.
  writeFileSync(join(f.xdgConfig, 'opencode', 'warp-kit', 'subagent-snapshot.json'), '[]\n')
  mkdirSync(join(f.xdgState, 'opencode'), { recursive: true })
  for (const name of ['warpkit-reset.lock', 'warpkit-bad-ips.json', 'warpkit-usage-reset', 'warpkit-opencode-launch.log']) {
    writeFileSync(join(f.xdgState, 'opencode', name), 'runtime\n')
  }
  writeFileSync(join(f.tmp, 'warpkit-auto.log'), 'auto\n')
  writeFileSync(join(f.tmp, 'warpkit-reset-20260101-000000.log'), 'reset\n')
  mkdirSync(join(f.tmp, 'warpkit-probe-123'), { recursive: true })
  writeFileSync(join(f.tmp, 'warpkit-probe-123', 'file'), 'probe\n')
  mkdirSync(join(f.systemRoot, 'backups', 'old'), { recursive: true })
  writeFileSync(join(f.systemRoot, 'backups', 'old', 'manifest.json'), '{}\n')
  mkdirSync(join(f.systemRoot, 'logs'), { recursive: true })
  writeFileSync(join(f.systemRoot, 'logs', 'warp-reset.log'), 'log\n')
  writeFileSync(
    join(f.xdgConfig, 'opencode', 'opencode.json.bak.20260101000000'),
    JSON.stringify({ plugin: ['/home/someone/warp-kit-linux'] }) + '\n',
  )
  const unrelatedLegacyBackup = join(f.xdgConfig, 'opencode', 'opencode.json.bak.20250101000000')
  writeFileSync(unrelatedLegacyBackup, JSON.stringify({ theme: 'light' }) + '\n')

  const uninstall = runScript(UNINSTALL_SCRIPT, [])
  assert.equal(uninstall.status, 0, `${uninstall.stdout}\n${uninstall.stderr}`)
  assert.match(uninstall.stdout, /Removed WARP Kit from/)
  assert.match(uninstall.stdout, /Done! WARP Kit is completely uninstalled/)

  const config = JSON.parse(readText(configPath(f)))
  assert.equal(config.$schema, 'https://opencode.ai/config.json')
  assert.equal(config.theme, 'dark')
  assert.deepEqual(config.plugin, ['@existing/plugin'])
  assert.deepEqual(config.plugins, ['@new/plugin'])
  assert.equal('plugins' in config, true)
  assert.equal(configBackups(f).length, 0)
  assert.equal(existsSync(unrelatedLegacyBackup), true)
  assert.equal(existsSync(join(f.xdgConfig, 'opencode', 'opencode.json.bak.20260101000000')), false)
  assert.equal(existsSync(join(f.xdgConfig, 'opencode', 'warp-kit')), false)
  for (const name of ['warpkit-reset.lock', 'warpkit-bad-ips.json', 'warpkit-usage-reset', 'warpkit-opencode-launch.log']) {
    assert.equal(existsSync(join(f.xdgState, 'opencode', name)), false)
  }
  assert.equal(existsSync(join(f.tmp, 'warpkit-auto.log')), false)
  assert.equal(existsSync(join(f.tmp, 'warpkit-reset-20260101-000000.log')), false)
  assert.equal(existsSync(join(f.tmp, 'warpkit-probe-123')), false)
  assert.equal(existsSync(f.systemRoot), false)
  assert.equal(existsSync(f.installDir), false)
  assert.equal(existsSync(join(f.binDir, 'warpkit')), false)
  assert.equal(existsSync(f.aptCalls), false, 'default uninstall must keep pre-existing WARP')

  const originalRc = {
    bashrc: '# user bashrc\nexport USER_BASHRC=1\n',
    zshrc: '# user zshrc\nexport USER_ZSHRC=1\n',
    profile: '# user profile\nexport USER_PROFILE=1\n',
  }
  for (const rc of ['bashrc', 'zshrc', 'profile']) {
    const file = join(f.home, `.${rc}`)
    const text = readText(file)
    assert.equal(text, originalRc[rc])
    assertBashSyntax(file)
  }

  // Second uninstall is a safe no-op.
  const again = runScript(UNINSTALL_SCRIPT, [])
  assert.equal(again.status, 0, `${again.stdout}\n${again.stderr}`)
  assert.match(again.stdout, /No OpenCode config|not listed|No warpkit command|No plugin folder|No state folder/)
})

test('uninstaller removes legacy plugin key entries and leaves unrelated config alone', () => {
  // No plugin folder/symlink needed for config cleanup.
  const installDir = join(f.home, '.local', 'share', 'warp-kit-linux')
  writeConfig(f, {
    plugin: ['opencode-warp-kit', '~/.local/share/warp-kit-linux', '@other/plugin'],
    plugins: ['warp-kit-linux', 'warp-kit-linux-helpers'],
  })
  const res = runScript(UNINSTALL_SCRIPT, [], f, { WARPKIT_INSTALL_DIR: installDir })
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  const config = JSON.parse(readText(configPath(f)))
  assert.deepEqual(config.plugin, ['@other/plugin'])
  assert.deepEqual(config.plugins, ['warp-kit-linux-helpers'])
  assert.equal(configBackups(f).length, 0)
})

test('uninstaller refuses to delete non-WARP-Kit folders, foreign symlinks, and malformed configs', () => {
  // Non-WARP-Kit folder and symlink pointing somewhere else are left untouched.
  writeFileSync(join(f.installDir, 'notes.txt'), 'keep\n')
  const other = join(root, 'other-target.mjs')
  writeFileSync(other, '// other\n')
  mkdirSync(f.binDir, { recursive: true })
  symlinkSync(other, join(f.binDir, 'warpkit'))
  seedRc()
  writeConfig(f, { plugin: ['@other/plugin'] })

  const safe = runScript(UNINSTALL_SCRIPT, [])
  assert.equal(safe.status, 0, `${safe.stdout}\n${safe.stderr}`)
  assert.match(safe.stderr, /does not look like a WARP Kit install/)
  assert.match(safe.stderr, /points somewhere else/)
  assert.equal(readText(join(f.installDir, 'notes.txt')), 'keep\n')
  assert.equal(lstatSync(join(f.binDir, 'warpkit')).isSymbolicLink(), true)
  assert.equal(readlinkSync(join(f.binDir, 'warpkit')), other)
  assert.deepEqual(JSON.parse(readText(configPath(f))).plugin, ['@other/plugin'])
  assert.equal(configBackups(f).length, 0)

  // Malformed config is left untouched, but safe non-config cleanup still
  // runs and the failure is reported with a non-zero exit status.
  rmSync(join(f.installDir, 'notes.txt'), { force: true })
  copyFixture(f.installDir)
  writeConfig(f, '{not json')
  const malformed = runScript(UNINSTALL_SCRIPT, [])
  assert.equal(malformed.status, 1)
  assert.match(malformed.stderr, /cannot parse/)
  assert.equal(readText(configPath(f)), '{not json')
  assert.equal(existsSync(f.installDir), false, 'safe plugin cleanup continues after config failure')
})

test('uninstaller refuses dangerous path overrides before removing anything', () => {
  copyFixture(f.installDir)
  seedRc()
  writeConfig(f, { plugin: [f.installDir] })
  const sentinel = join(f.xdgConfig, 'opencode', 'warp-kit', 'state.json')
  mkdirSync(dirname(sentinel), { recursive: true })
  writeFileSync(sentinel, '{"keep":true}\n')
  const cases = [
    [{ WARPKIT_SYSTEM_ROOT: '/' }, /refuses to target \//i],
    [{ WARPKIT_SYSTEM_ROOT: '/var' }, /protected system path/i],
    [{ WARPKIT_SYSTEM_ROOT: f.home }, /HOME or an ancestor of HOME/i],
    [{ WARPKIT_INSTALL_DIR: f.home }, /HOME or an ancestor of HOME/i],
    [{ WARP_KIT_STATE_DIR: '/' }, /overrides are not supported/i],
    [{ WARP_KIT_STATE_DIR: dirname(f.xdgConfig) }, /overrides are not supported/i],
    [{ WARPKIT_WARP_STATE_DIR: '/' }, /refuses to target \//i],
    [{ WARPKIT_WARP_LOG_DIR: '/var/log' }, /protected system path/i],
    [{ WARPKIT_BIN_DIR: f.home }, /HOME or an ancestor of HOME/i],
    [{ WARPKIT_INSTALL_DIR: 'relative/path' }, /absolute path/i],
    [{ WARPKIT_INSTALL_DIR: '/tmp/../etc' }, /\. or \.\. path components/i],
    [{ WARPKIT_WARP_STATE_DIR: '/var/lib/../etc' }, /\. or \.\. path components/i],
    [{ TMPDIR: '/tmp/../etc', TMP: '/tmp/../etc', TEMP: '/tmp/../etc' }, /\. or \.\. path components/i],
    [{ TMPDIR: '/etc', TMP: '/etc', TEMP: '/etc' }, /unsafe path/i],
    [{ TMPDIR: 'relative-tmp', TMP: 'relative-tmp', TEMP: 'relative-tmp' }, /TMPDIR\/TMP\/TEMP must be an absolute path/i],
  ]
  for (const [extra, expected] of cases) {
    const res = runScript(UNINSTALL_SCRIPT, [], f, extra)
    assert.equal(res.status, 2, `${JSON.stringify(extra)}: ${res.stdout}\n${res.stderr}`)
    assert.match(res.stderr, expected)
    assert.equal(existsSync(sentinel), true, 'state must survive refused uninstall')
    assert.equal(existsSync(join(f.installDir, 'lib', 'warp.mjs')), true, 'install must survive refused uninstall')
    assert.deepEqual(JSON.parse(readText(configPath(f))).plugin, [f.installDir])
  }
})

test('uninstaller removes a dangling warpkit symlink left by a deleted plugin folder', () => {
  symlinkSync(join(f.installDir, 'bin', 'warpkit.mjs'), join(f.binDir, 'warpkit'))
  const res = runScript(UNINSTALL_SCRIPT, [])
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.equal(existsSync(join(f.binDir, 'warpkit')), false)
  assert.equal(existsSync(f.binDir), false)
  assert.match(res.stdout, /Removed .*warpkit/)
})

test('uninstaller --remove-warp purges cloudflare-mesh and removes repo/keyring/state', () => {
  seedRc()
  mkdirSync(f.warpState, { recursive: true })
  writeFileSync(join(f.warpState, 'warp.db'), 'warp\n')
  mkdirSync(f.warpLogs, { recursive: true })
  writeFileSync(join(f.warpLogs, 'warp.log'), 'log\n')
  writeFileSync(f.warpSource, 'deb ...\n')
  writeFileSync(f.warpKeyring, 'key\n')
  const res = runScript(UNINSTALL_SCRIPT, ['--remove-warp'])
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.match(readText(f.calls), /warp-cli disconnect/)
  assert.match(readText(f.calls), /systemctl disable --now warp-svc/)
  assert.match(readText(f.aptCalls), /purge -y cloudflare-mesh/)
  assert.equal(existsSync(f.warpState), false)
  assert.equal(existsSync(f.warpLogs), false)
  assert.equal(existsSync(f.warpSource), false)
  assert.equal(existsSync(f.warpKeyring), false)
  assert.match(res.stdout, /Done! WARP Kit is completely uninstalled/)
})

test('uninstaller removes WARP only when installer installed it, unless --keep-warp', () => {
  copyFixture(f.installDir)
  seedRc()
  writeFileSync(join(f.installDir, '.warpkit-warp-installed'), 'owned\n')
  const auto = runScript(UNINSTALL_SCRIPT, [])
  assert.equal(auto.status, 0, `${auto.stdout}\n${auto.stderr}`)
  assert.match(auto.stdout, /installed Cloudflare WARP on this machine/)
  assert.match(readText(f.aptCalls), /purge -y cloudflare-mesh/)

  // Recreate the marker/install and verify --keep-warp overrides auto-removal.
  rmSync(f.aptCalls, { force: true })
  copyFixture(f.installDir)
  writeFileSync(join(f.installDir, '.warpkit-warp-installed'), 'owned\n')
  const keep = runScript(UNINSTALL_SCRIPT, ['--keep-warp'])
  assert.equal(keep.status, 0, `${keep.stdout}\n${keep.stderr}`)
  assert.equal(existsSync(f.aptCalls), false)
  assert.match(keep.stdout, /Cloudflare WARP itself was kept/)
})

function installMockTools(fixture, opts = {}) {
  const callsFile = opts.callsFile || join(fixture.root, 'warp-install-calls.log')
  for (const name of ['install', 'gpg']) {
    writeExec(join(fixture.fakeBin, name), [
      "const fs = require('fs');",
      "const path = require('path');",
      'const args = process.argv.slice(2);',
      "if (process.env.FAKE_INSTALL_CALLS) fs.appendFileSync(process.env.FAKE_INSTALL_CALLS, " + JSON.stringify(name + ' ') + " + args.join(' ') + '\\n');",
      name === 'install' ? `
      let isDir = false; let mode = null; const pos = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-d') isDir = true;
        else if (a === '-m') mode = args[++i];
        else if (a === '-o' || a === '-g') i++;
        else pos.push(a);
      }
      const systemPath = (p) => p.startsWith('/usr/') || p.startsWith('/etc/') || p.startsWith('/var/');
      if (isDir) { for (const p of pos) { if (!systemPath(p)) fs.mkdirSync(p, { recursive: true }); } }
      else if (pos.length >= 2) {
        const src = pos[pos.length - 2]; const dst = pos[pos.length - 1];
        if (!systemPath(dst)) {
          fs.copyFileSync(src, dst);
          if (mode) fs.chmodSync(dst, parseInt(mode, 8));
        }
      }` : `
      const show = args.includes('--show-keys');
      if (show) {
        const fpr = process.env.FAKE_GPG_FPR || 'C068A2B5771775193CBE1F2F6E2DD2174FA1C3BA';
        process.stdout.write('pub:u:255:1:1234:1::u:::scESC::::::\\n');
        process.stdout.write('fpr:::::::::' + fpr + ':\\n');
        process.stdout.write('uid:::::::::Cloudflare WARP:\\n');
      } else if (args.includes('--dearmor')) {
        const out = args[args.indexOf('--output') + 1];
        if (out) fs.writeFileSync(out, 'FAKE-DEARMORED-KEY\\n');
      }`,
    ])
  }
  writeExec(join(fixture.fakeBin, 'curl'), [
    "const fs = require('fs');",
    'const args = process.argv.slice(2);',
    "if (process.env.FAKE_INSTALL_CALLS) fs.appendFileSync(process.env.FAKE_INSTALL_CALLS, 'curl ' + args.join(' ') + '\\n');",
    "const outIdx = args.indexOf('--output');",
    "if (outIdx >= 0) { fs.writeFileSync(args[outIdx + 1], 'FAKE-GPG-KEY\\n'); }",
    "else process.stdout.write('ip=203.0.113.10\\nwarp=on\\n');",
  ])
  return callsFile
}

test('installer marks WARP as installer-owned when it installs Cloudflare WARP', () => {
  copyFixture(f.installDir)
  mkdirSync(join(f.installDir, 'scripts'), { recursive: true })
  cpSync(WARP_INSTALL_SCRIPT, join(f.installDir, 'scripts', 'install-cloudflare-warp-linux.sh'))
  // Isolate PATH from any real warp-cli on the host, keeping only needed tools.
  const minimalBin = join(f.root, 'minimal-bin')
  mkdirSync(minimalBin, { recursive: true })
  for (const name of [
    'bash', 'env', 'git', 'grep', 'uname', 'mkdir', 'chmod', 'ln', 'touch',
    'mktemp', 'awk', 'cat', 'rm', 'dirname', 'seq', 'sleep', 'id', 'realpath',
    'stat', 'readlink', 'rmdir', 'sync', 'ls', 'mv', 'cp',
  ]) {
    const found = spawnSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' })
    assert.equal(found.status, 0, `host command missing: ${name}`)
    symlinkSync(found.stdout.trim(), join(minimalBin, name))
  }
  symlinkSync(process.execPath, join(minimalBin, 'node'))
  const isolatedPath = `${f.fakeBin}:${minimalBin}`
  const cliStub = join(f.root, 'warp-cli.stub')
  const svcStub = join(f.root, 'warp-svc.stub')
  cpSync(join(f.fakeBin, 'warp-cli'), cliStub)
  cpSync(join(f.fakeBin, 'warp-svc'), svcStub)
  rmSync(join(f.fakeBin, 'warp-cli'))
  rmSync(join(f.fakeBin, 'warp-svc'))
  installMockTools(f)
  writeExec(join(f.fakeBin, 'apt-get'), [
    "const fs = require('fs');",
    "const path = require('path');",
    'const args = process.argv.slice(2);',
    "if (process.env.FAKE_APT_CALLS) fs.appendFileSync(process.env.FAKE_APT_CALLS, 'apt-get ' + args.join(' ') + '\\n');",
    "if (args[0] === 'install' && args.includes('cloudflare-mesh')) {",
    "  fs.copyFileSync(process.env.FAKE_WARP_CLI_STUB, path.join(process.env.FAKE_BIN, 'warp-cli'));",
    "  fs.copyFileSync(process.env.FAKE_WARP_SVC_STUB, path.join(process.env.FAKE_BIN, 'warp-svc'));",
    "  fs.chmodSync(path.join(process.env.FAKE_BIN, 'warp-cli'), 0o755);",
    "  fs.chmodSync(path.join(process.env.FAKE_BIN, 'warp-svc'), 0o755);",
    '}',
    "process.stdout.write('apt stub ok\\n');",
  ])
  const res = runScript(INSTALL_SCRIPT, [], f, {
    PATH: isolatedPath,
    FAKE_BIN: f.fakeBin,
    FAKE_WARP_CLI_STUB: cliStub,
    FAKE_WARP_SVC_STUB: svcStub,
  })
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.match(res.stdout, /Installing Cloudflare WARP/)
  assert.match(res.stdout, /Verified Cloudflare WARP key fingerprint/)
  assert.match(readText(f.aptCalls), /apt-get install -y cloudflare-mesh/)
  assert.equal(existsSync(join(f.installDir, '.warpkit-warp-installed')), true)
  // The root-owned helper modules were installed as data files.
  for (const module of ['warp-linux-cli.mjs', 'warp-linux-common.mjs', 'warp-linux-reset.mjs', 'warp-linux-usage.mjs', 'fs-safe.mjs', 'network-intelligence.mjs']) {
    assert.equal(existsSync(join(f.helperRoot, 'lib', module)), true, `helper missing ${module}`)
  }

  // Default uninstall now removes WARP automatically because the marker exists.
  const uninstall = runScript(UNINSTALL_SCRIPT, [], f, { PATH: isolatedPath })
  assert.equal(uninstall.status, 0, `${uninstall.stdout}\n${uninstall.stderr}`)
  assert.match(uninstall.stdout, /installed Cloudflare WARP on this machine/)
  assert.match(readText(f.aptCalls), /apt-get purge -y cloudflare-mesh/)
  assert.equal(existsSync(f.installDir), false)
  assert.equal(existsSync(f.helperRoot), false)
  assert.equal(existsSync(join(f.xdgConfig, 'opencode', 'opencode.json')), false)
})

test('Cloudflare WARP install script verifies the pinned key fingerprint before installing', () => {
  installMockTools(f)
  const callsFile = join(f.root, 'warp-install-calls.log')
  const res = runScript(WARP_INSTALL_SCRIPT, [], f, {
    FAKE_INSTALL_CALLS: callsFile,
    FAKE_APT_CALLS: callsFile,
  })
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.match(res.stdout, /Distro:/)
  assert.match(res.stdout, /Verified Cloudflare WARP key fingerprint: C068A2B5771775193CBE1F2F6E2DD2174FA1C3BA/)
  assert.match(res.stdout, /Installed\. Verify with:/)
  const calls = readText(callsFile)
  assert.match(calls, /apt-get update/)
  assert.match(calls, /apt-get install -y curl gnupg ca-certificates|apt-get install -y cloudflare-mesh/)
  assert.match(calls, /apt-get install -y cloudflare-mesh/)
  assert.match(calls, /curl .*--proto =https.*--output/)
  assert.match(calls, /gpg .*--show-keys --with-colons/)
  assert.match(calls, /gpg .*--dearmor --output/)
  assert.match(calls, /install -d -m 0755 \/usr\/share\/keyrings/)
  assert.match(calls, /install -m 0644 .* \/usr\/share\/keyrings\/cloudflare-warp-archive-keyring\.gpg/)
  assert.match(calls, /install -m 0644 .* \/etc\/apt\/sources\.list\.d\/cloudflare-client\.list/)
  // The downloaded key is never piped straight into a root gpg invocation.
  assert.doesNotMatch(calls, /sudo gpg --yes --dearmor/)
})

test('Cloudflare WARP install script refuses a key with the wrong fingerprint', () => {
  installMockTools(f)
  const callsFile = join(f.root, 'warp-install-calls.log')
  const res = runScript(WARP_INSTALL_SCRIPT, [], f, {
    FAKE_INSTALL_CALLS: callsFile,
    FAKE_APT_CALLS: callsFile,
    FAKE_GPG_FPR: 'DEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEF',
  })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /fingerprint mismatch/)
  assert.match(res.stderr, /C068A2B5771775193CBE1F2F6E2DD2174FA1C3BA/)
  const calls = existsSync(callsFile) ? readText(callsFile) : ''
  assert.doesNotMatch(calls, /install -m 0644 .*cloudflare-warp-archive-keyring/)
  assert.doesNotMatch(calls, /apt-get install -y cloudflare-mesh/)
})

function git(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'WARP Kit Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'WARP Kit Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  })
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`)
  return res.stdout.trim()
}

test('public uninstaller rejects destructive overrides and test mode requires a sandbox root', () => {
  copyFixture(f.installDir)
  seedRc()
  writeConfig(f, { plugin: [f.installDir] })
  const marker = join(f.installDir, 'lib', 'warp.mjs')
  const userDir = join(f.home, 'unrelated-user-dir')
  mkdirSync(userDir, { recursive: true })
  writeFileSync(join(userDir, 'keep.txt'), 'keep\n')
  // Start from the clean public environment (no test path overrides at all),
  // then inject one destructive override per case.
  const publicEnv = { ...f.env, WARPKIT_UNINSTALL_TEST_MODE: '0' }
  for (const key of [
    'WARPKIT_INSTALL_DIR', 'WARPKIT_BIN_DIR', 'WARPKIT_SYSTEM_ROOT',
    'WARPKIT_HELPER_ROOT', 'WARPKIT_WARP_STATE_DIR', 'WARPKIT_WARP_LOG_DIR',
    'WARPKIT_WARP_SOURCE_LIST', 'WARPKIT_WARP_KEYRING',
    'WARPKIT_TEST_HELPER_ROOT', 'WARPKIT_TEST_REPO_URL', 'WARPKIT_TEST_PINNED_COMMIT',
  ]) {
    delete publicEnv[key]
  }

  const overrideCases = [
    [{ WARPKIT_INSTALL_DIR: userDir }, /refusing to use destructive override WARPKIT_INSTALL_DIR/],
    [{ WARPKIT_BIN_DIR: userDir }, /refusing to use destructive override WARPKIT_BIN_DIR/],
    [{ WARPKIT_SYSTEM_ROOT: join(root, 'nested', 'warpkit') }, /refusing to use destructive override WARPKIT_SYSTEM_ROOT/],
    [{ WARPKIT_HELPER_ROOT: join(root, 'nested', 'helper') }, /refusing to use destructive override WARPKIT_HELPER_ROOT/],
    [{ WARPKIT_WARP_STATE_DIR: userDir }, /refusing to use destructive override WARPKIT_WARP_STATE_DIR/],
  ]
  for (const [extra, expected] of overrideCases) {
    const res = spawnSync('bash', [UNINSTALL_SCRIPT], {
      encoding: 'utf8',
      cwd: f.root,
      env: { ...publicEnv, ...extra },
    })
    assert.equal(res.status, 2, `${JSON.stringify(extra)}\n${res.stdout}\n${res.stderr}`)
    assert.match(res.stderr, expected)
    assert.equal(readText(join(userDir, 'keep.txt')), 'keep\n')
    assert.equal(existsSync(marker), true)
    assert.equal(existsSync(join(f.binDir, 'warpkit')), false)
  }

  // Test mode refuses to run without an existing non-symlink sandbox root.
  const noSandbox = runScript(UNINSTALL_SCRIPT, [], f, { WARPKIT_UNINSTALL_TEST_MODE: '1', WARPKIT_TEST_SANDBOX_ROOT: '' })
  assert.equal(noSandbox.status, 2)
  assert.match(noSandbox.stderr, /test mode requires WARPKIT_TEST_SANDBOX_ROOT/)
  const missingSandbox = runScript(UNINSTALL_SCRIPT, [], f, {
    WARPKIT_UNINSTALL_TEST_MODE: '1',
    WARPKIT_TEST_SANDBOX_ROOT: join(root, 'missing-sandbox'),
  })
  assert.equal(missingSandbox.status, 2)
  const linkSandbox = join(root, 'link-sandbox')
  symlinkSync(root, linkSandbox)
  const symlinkSandbox = runScript(UNINSTALL_SCRIPT, [], f, {
    WARPKIT_UNINSTALL_TEST_MODE: '1',
    WARPKIT_TEST_SANDBOX_ROOT: linkSandbox,
  })
  assert.equal(symlinkSandbox.status, 2)
  assert.equal(existsSync(marker), true)
})

test('uninstaller preserves an unmarked empty .profile and removes only manifest-recorded backups', () => {
  copyFixture(f.installDir)
  seedRc()
  writeConfig(f, { plugin: [] })
  const install = runScript(INSTALL_SCRIPT, [])
  assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`)
  const backups = configBackups(f)
  assert.equal(backups.length, 1)
  const recordedBackup = join(dirname(configPath(f)), backups[0])
  const unrelatedBackup = join(dirname(configPath(f)), 'opencode.json.warpkit-bak.20200101000000')
  writeFileSync(unrelatedBackup, JSON.stringify({ theme: 'unrelated' }) + '\n')
  const manifest = join(f.installDir, '.warpkit-config-backups')
  assert.match(readText(manifest), /opencode\.json\.warpkit-bak\./)

  // An unmarked empty profile is user state, not a WARP Kit artifact.
  writeFileSync(join(f.home, '.profile'), '')
  const uninstall = runScript(UNINSTALL_SCRIPT, [])
  assert.equal(uninstall.status, 0, `${uninstall.stdout}\n${uninstall.stderr}`)
  assert.equal(existsSync(recordedBackup), false, 'installer-recorded backup must be removed')
  assert.equal(readText(unrelatedBackup), JSON.stringify({ theme: 'unrelated' }) + '\n')
  assert.equal(existsSync(join(f.home, '.profile')), true, 'unmarked empty profile must be preserved')
  assert.match(uninstall.stdout, /Preserved empty .*\.profile/)
})

test('installer refuses symlinked shell rc files and preserves them unchanged', () => {
  copyFixture(f.installDir)
  writeConfig(f, { plugin: [] })
  const target = join(root, 'user-real-bashrc')
  writeFileSync(target, '# user bashrc target\nexport KEEP=1\n')
  symlinkSync(target, join(f.home, '.bashrc'))
  const res = runScript(INSTALL_SCRIPT, [])
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.match(res.stderr, /\.bashrc is a symlink; leaving it unchanged/)
  assert.equal(lstatSync(join(f.home, '.bashrc')).isSymbolicLink(), true)
  assert.equal(readText(target), '# user bashrc target\nexport KEEP=1\n')
  // No regular rc existed, so a new .profile is created for the desired coverage.
  assert.match(readText(join(f.home, '.profile')), /# >>> warp-kit proxy >>>/)
  assert.match(readText(join(f.home, '.profile')), /# >>> warp-kit path >>>/)
})

test('failed atomic shell rc rewrite aborts install and leaves the original rc intact', () => {
  copyFixture(f.installDir)
  seedRc(['.bashrc', '.zshrc', '.profile'])
  writeConfig(f, { plugin: [] })
  const original = readText(join(f.home, '.bashrc'))
  const realMv = spawnSync('bash', ['-c', 'command -v mv'], { encoding: 'utf8' }).stdout.trim()
  assert.ok(realMv, 'host mv must exist')
  writeExec(join(f.fakeBin, 'mv'), [
    "const { spawnSync } = require('child_process');",
    'const args = process.argv.slice(2);',
    "if (args.some((a) => a.includes('.warpkit-tmp.'))) {",
    "  process.stderr.write('simulated mv failure\\n');",
    '  process.exit(1);',
    '}',
    `const r = spawnSync(${JSON.stringify(realMv)}, args, { stdio: 'inherit', env: process.env });`,
    "process.exit(typeof r.status === 'number' ? r.status : 1);",
  ])
  const res = runScript(INSTALL_SCRIPT, [])
  assert.notEqual(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.match(res.stderr, /simulated mv failure/)
  assert.equal(readText(join(f.home, '.bashrc')), original)
  assert.deepEqual(readdirSync(f.home).filter((name) => name.includes('.warpkit-tmp.')), [])
  assert.equal(existsSync(join(f.xdgConfig, 'opencode', 'warp-kit', 'state.json')), false)
})

test('installer validates the pin, refuses fetch failure, dirty trees, and mismatched remotes', () => {
  const invalid = runScript(INSTALL_SCRIPT, [], f, { WARPKIT_TEST_PINNED_COMMIT: 'not-a-commit' })
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /Installer pin is invalid/)
  assert.equal(existsSync(join(f.installDir, '.warpkit-installed')), false)

  // Fresh directory + unreachable local repo: fetch failure must abort before
  // marking the install or touching config/state.
  rmSync(f.installDir, { recursive: true, force: true })
  const fetchFail = runScript(INSTALL_SCRIPT, [], f, {
    WARPKIT_TEST_REPO_URL: join(root, 'missing-repo.git'),
    WARPKIT_TEST_PINNED_COMMIT: 'b'.repeat(40),
  })
  assert.equal(fetchFail.status, 1)
  assert.match(fetchFail.stderr, /Could not fetch pinned commit/)
  assert.equal(existsSync(join(f.installDir, '.warpkit-installed')), false)

  // Dirty checkout with the expected remote is refused and preserved.
  const dirtyDir = join(root, 'dirty-checkout', 'warp-kit-linux')
  copyFixture(dirtyDir)
  git(dirtyDir, ['init', '-q'])
  git(dirtyDir, ['remote', 'add', 'origin', 'https://example.invalid/never-cloned.git'])
  git(dirtyDir, ['add', '-A'])
  git(dirtyDir, ['commit', '-q', '-m', 'fixture'])
  writeFileSync(join(dirtyDir, 'lib', 'warp.mjs'), '// user local edit\n')
  const dirty = runScript(INSTALL_SCRIPT, [], f, { WARPKIT_INSTALL_DIR: dirtyDir })
  assert.equal(dirty.status, 1)
  assert.match(dirty.stderr, /has local changes; refusing to overwrite/)
  assert.equal(readText(join(dirtyDir, 'lib', 'warp.mjs')), '// user local edit\n')
  assert.equal(existsSync(join(dirtyDir, '.warpkit-config-backups')), false)

  // Arbitrary untracked files are local changes too; only known regular
  // installer markers are tolerated.
  const untrackedDir = join(root, 'untracked-checkout', 'warp-kit-linux')
  copyFixture(untrackedDir)
  rmSync(join(untrackedDir, '.warpkit-installed'), { force: true })
  git(untrackedDir, ['init', '-q'])
  git(untrackedDir, ['remote', 'add', 'origin', 'https://example.invalid/never-cloned.git'])
  git(untrackedDir, ['add', '-A'])
  git(untrackedDir, ['commit', '-q', '-m', 'fixture'])
  writeFileSync(join(untrackedDir, 'notes.txt'), 'keep me\n')
  const untracked = runScript(INSTALL_SCRIPT, [], f, { WARPKIT_INSTALL_DIR: untrackedDir })
  assert.equal(untracked.status, 1)
  assert.match(untracked.stderr, /has local changes; refusing to overwrite/)
  assert.equal(readText(join(untrackedDir, 'notes.txt')), 'keep me\n')
  rmSync(join(untrackedDir, 'notes.txt'))
  symlinkSync(join(untrackedDir, 'package.json'), join(untrackedDir, '.warpkit-installed'))
  const symlinkMarker = runScript(INSTALL_SCRIPT, [], f, { WARPKIT_INSTALL_DIR: untrackedDir })
  assert.equal(symlinkMarker.status, 1)
  assert.match(symlinkMarker.stderr, /has local changes; refusing to overwrite/)
  rmSync(join(untrackedDir, '.warpkit-installed'))

  // Clean checkout with a different remote is refused instead of retargeted.
  const wrongDir = join(root, 'wrong-checkout', 'warp-kit-linux')
  copyFixture(wrongDir)
  git(wrongDir, ['init', '-q'])
  git(wrongDir, ['remote', 'add', 'origin', 'https://example.invalid/other-project.git'])
  git(wrongDir, ['add', '-A'])
  git(wrongDir, ['commit', '-q', '-m', 'fixture'])
  const wrong = runScript(INSTALL_SCRIPT, [], f, { WARPKIT_INSTALL_DIR: wrongDir })
  assert.equal(wrong.status, 1)
  assert.match(wrong.stderr, /unexpected git remote/)
  assert.equal(readText(join(wrongDir, 'package.json')).includes('warp-kit-linux'), true)
})

test('installer clones and checks out a local pinned commit exactly', () => {
  const source = join(root, 'source-repo')
  copyFixture(source)
  rmSync(join(source, '.warpkit-installed'), { force: true })
  git(source, ['init', '-q'])
  git(source, ['add', '-A'])
  git(source, ['commit', '-q', '-m', 'pinned fixture'])
  git(source, ['branch', '-M', 'main'])
  const commit = git(source, ['rev-parse', 'HEAD'])

  const res = runScript(INSTALL_SCRIPT, [], f, {
    WARPKIT_TEST_REPO_URL: source,
    WARPKIT_TEST_PINNED_COMMIT: commit,
  })
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.equal(git(f.installDir, ['rev-parse', 'HEAD']), commit)
  const symbolic = spawnSync('git', ['-C', f.installDir, 'symbolic-ref', '-q', 'HEAD'], { encoding: 'utf8' })
  assert.notEqual(symbolic.status, 0, 'install must check out a detached pinned commit, not a mutable branch')
  assert.equal(existsSync(join(f.installDir, '.warpkit-installed')), true)
  for (const module of ['warp-linux-cli.mjs', 'warp-linux-common.mjs', 'warp-linux-reset.mjs', 'warp-linux-usage.mjs', 'fs-safe.mjs', 'network-intelligence.mjs']) {
    assert.equal(existsSync(join(f.helperRoot, 'lib', module)), true, `helper missing ${module}`)
  }
  const config = JSON.parse(readText(configPath(f)))
  assert.deepEqual(config.plugin, [f.installDir])

  // Installer-owned markers (including legacy untracked ones from before
  // .gitignore added them) must not block a later pinned upgrade.
  const rerun = runScript(INSTALL_SCRIPT, [], f, {
    WARPKIT_TEST_REPO_URL: source,
    WARPKIT_TEST_PINNED_COMMIT: commit,
  })
  assert.equal(rerun.status, 0, `${rerun.stdout}\n${rerun.stderr}`)
  assert.equal(git(f.installDir, ['rev-parse', 'HEAD']), commit)
  assert.equal(existsSync(join(f.installDir, '.warpkit-installed')), true)
  assert.equal(existsSync(join(f.installDir, '.warpkit-config-backups')), true)
})

test('installer refuses a symlinked privileged helper destination before root install', () => {
  copyFixture(f.installDir)
  seedRc()
  writeConfig(f, { plugin: [] })
  const foreign = join(root, 'foreign-helper-target')
  mkdirSync(foreign, { recursive: true })
  writeFileSync(join(foreign, 'keep.txt'), 'keep\n')
  symlinkSync(foreign, join(f.helperRoot, 'lib'))
  const res = runScript(INSTALL_SCRIPT, [])
  assert.equal(res.status, 1)
  assert.match(res.stderr, /Privileged helper path must not be a symlink/)
  assert.equal(readText(join(foreign, 'keep.txt')), 'keep\n')
  assert.deepEqual(readdirSync(foreign), ['keep.txt'])
  assert.equal(existsSync(join(f.helperRoot, 'lib', 'warp-linux-cli.mjs')), false)
})
