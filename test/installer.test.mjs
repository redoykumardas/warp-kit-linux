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
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'warp-kit-linux',
    version: '0.0.0-fixture',
    type: 'module',
  }, null, 2) + '\n')
  if (extra) writeFileSync(join(dir, extra), 'fixture\n')
}

function makeFixture(opts = {}) {
  const base = mkdtempSync(join(tmpdir(), 'warpkit-installer-'))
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
    WARPKIT_INSTALL_DIR: dirs.installDir,
    WARPKIT_BIN_DIR: dirs.binDir,
    WARPKIT_REPO_URL: 'https://example.invalid/never-cloned.git',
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
  f = makeFixture()
  f.root = root
  env = f.env
})

afterEach(() => {
  process.env.PATH = savedPath
  rmSync(root, { recursive: true, force: true })
  const base = f.root
  if (base && base !== root) rmSync(base, { recursive: true, force: true })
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
  // Fresh HOME with no startup files, separate config dirs.
  const home = join(root, 'empty-home')
  mkdirSync(home, { recursive: true })
  const fresh = makeFixture({ home, installDir: f.installDir })
  // Keep the new home's startup files isolated from the primary fixture.
  fresh.xdgConfig = f.xdgConfig
  fresh.env.XDG_CONFIG_HOME = f.xdgConfig
  fresh.env.XDG_STATE_HOME = f.xdgState
  fresh.env.XDG_DATA_HOME = f.xdgData
  fresh.env.XDG_CACHE_HOME = f.xdgCache
  const res = runScript(INSTALL_SCRIPT, [], fresh)
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.match(res.stdout, /Created/)
  const profile = readText(join(home, '.profile'))
  assert.match(profile, /# >>> warp-kit proxy >>>/)
  assert.match(profile, /# >>> warp-kit path >>>/)
  assertBashSyntax(join(home, '.profile'))

  // Uninstall must remove the created profile, empty config, and all state.
  const uninstall = runScript(UNINSTALL_SCRIPT, [], fresh)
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
  assert.match(unsafe.stderr, /exists and is not a warp-kit checkout/)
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

test('installer failure in WARP verification exits non-zero without showing a false success', () => {
  copyFixture(f.installDir)
  seedRc()
  writeConfig(f, { plugin: [] })
  const res = runScript(INSTALL_SCRIPT, [], f, { FAKE_WARP_FAIL: '1' })
  assert.notEqual(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.doesNotMatch(res.stdout, /Done! WARP Kit is installed/)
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

  // Malformed config aborts before deleting the install or rewriting config.
  rmSync(join(f.installDir, 'notes.txt'), { force: true })
  copyFixture(f.installDir)
  writeConfig(f, '{not json')
  const malformed = runScript(UNINSTALL_SCRIPT, [])
  assert.equal(malformed.status, 1)
  assert.match(malformed.stderr, /cannot parse/)
  assert.equal(readText(configPath(f)), '{not json')
  assert.equal(existsSync(f.installDir), true)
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

test('installer marks WARP as installer-owned when it installs Cloudflare WARP', () => {
  copyFixture(f.installDir)
  mkdirSync(join(f.installDir, 'scripts'), { recursive: true })
  cpSync(WARP_INSTALL_SCRIPT, join(f.installDir, 'scripts', 'install-cloudflare-warp-linux.sh'))
  // Isolate PATH from any real warp-cli on the host, keeping only needed tools.
  const minimalBin = join(f.root, 'minimal-bin')
  mkdirSync(minimalBin, { recursive: true })
  for (const name of [
    'bash', 'env', 'git', 'grep', 'uname', 'mkdir', 'chmod', 'ln', 'touch',
    'mktemp', 'awk', 'cat', 'rm', 'dirname', 'seq', 'sleep',
  ]) {
    const found = spawnSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' })
    assert.equal(found.status, 0, `host command missing: ${name}`)
    symlinkSync(found.stdout.trim(), join(minimalBin, name))
  }
  const isolatedPath = `${f.fakeBin}:${NODE_DIR}:${minimalBin}`
  // Make WARP look absent, and have the fake apt install recreate the stubs.
  const cliStub = join(f.root, 'warp-cli.stub')
  const svcStub = join(f.root, 'warp-svc.stub')
  cpSync(join(f.fakeBin, 'warp-cli'), cliStub)
  cpSync(join(f.fakeBin, 'warp-svc'), svcStub)
  rmSync(join(f.fakeBin, 'warp-cli'))
  rmSync(join(f.fakeBin, 'warp-svc'))
  writeFileSync(join(f.fakeBin, 'install'), '#!/usr/bin/env bash\nexit 0\n')
  chmodSync(join(f.fakeBin, 'install'), 0o755)
  for (const name of ['gpg', 'tee']) {
    writeFileSync(join(f.fakeBin, name), '#!/usr/bin/env bash\ncat >/dev/null\nexit 0\n')
    chmodSync(join(f.fakeBin, name), 0o755)
  }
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
  assert.match(readText(f.aptCalls), /apt-get install -y cloudflare-mesh/)
  assert.equal(existsSync(join(f.installDir, '.warpkit-warp-installed')), true)

  // Default uninstall now removes WARP automatically because the marker exists.
  const uninstall = runScript(UNINSTALL_SCRIPT, [], f, { PATH: isolatedPath })
  assert.equal(uninstall.status, 0, `${uninstall.stdout}\n${uninstall.stderr}`)
  assert.match(uninstall.stdout, /installed Cloudflare WARP on this machine/)
  assert.match(readText(f.aptCalls), /apt-get purge -y cloudflare-mesh/)
  assert.equal(existsSync(f.installDir), false)
  assert.equal(existsSync(join(f.xdgConfig, 'opencode', 'opencode.json')), false)
})

test('Cloudflare WARP install script uses stubbed apt/curl/gpg commands and prints next steps', () => {
  // Isolate all privileged/system commands behind fake executables. The
  // script's heredoc/write paths are redirected through the fake tee and
  // install stubs, so no real system state is changed.
  for (const name of ['install', 'gpg', 'tee']) {
    writeExec(join(f.fakeBin, name), [
      "const fs = require('fs');",
      "if (process.env.FAKE_INSTALL_CALLS) fs.appendFileSync(process.env.FAKE_INSTALL_CALLS, " + JSON.stringify(name + ' ') + " + process.argv.slice(2).join(' ') + '\\n');",
      "if (" + JSON.stringify(name) + " === 'curl') process.stdout.write('FAKE KEY\\n');",
      "process.stdout.write('');",
    ])
  }
  // Fake curl already exists; create a version that logs and outputs a key.
  writeExec(join(f.fakeBin, 'curl'), [
    "const fs = require('fs');",
    "if (process.env.FAKE_INSTALL_CALLS) fs.appendFileSync(process.env.FAKE_INSTALL_CALLS, 'curl ' + process.argv.slice(2).join(' ') + '\\n');",
    "process.stdout.write('FAKE-GPG-KEY\\n');",
  ])
  const callsFile = join(f.root, 'warp-install-calls.log')
  const res = runScript(WARP_INSTALL_SCRIPT, [], f, {
    FAKE_INSTALL_CALLS: callsFile,
    FAKE_APT_CALLS: callsFile,
  })
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.match(res.stdout, /Distro:/)
  assert.match(res.stdout, /Installed\. Verify with:/)
  const calls = readText(callsFile)
  assert.match(calls, /apt-get update/)
  assert.match(calls, /apt-get install -y cloudflare-mesh/)
  assert.match(calls, /curl -fsSL https:\/\/pkg\.cloudflareclient\.com\/pubkey\.gpg/)
  assert.match(calls, /gpg --yes --dearmor --output \/usr\/share\/keyrings\/cloudflare-warp-archive-keyring\.gpg/)
  assert.match(calls, /tee \/etc\/apt\/sources\.list\.d\/cloudflare-client\.list/)
})
