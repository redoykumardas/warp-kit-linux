import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))

function testFiles() {
  return readdirSync(join(REPO_ROOT, 'test'))
    .filter((name) => name.endsWith('.test.mjs'))
    .map((name) => `test/${name}`)
    .sort()
}

function sourceModules() {
  const files = [
    'index.mjs',
    'rpc.cjs',
    'gui/init.js',
    ...readdirSync(join(REPO_ROOT, 'bin')).filter((n) => n.endsWith('.mjs')).map((n) => `bin/${n}`),
    ...readdirSync(join(REPO_ROOT, 'lib')).filter((n) => n.endsWith('.mjs')).map((n) => `lib/${n}`),
    ...readdirSync(join(REPO_ROOT, 'test')).filter((n) => n.endsWith('.mjs')).map((n) => `test/${n}`),
  ]
  return [...new Set(files)].sort()
}

function pluginMetadata() {
  const toml = readFileSync(join(REPO_ROOT, 'gui/plugin.toml'), 'utf8')
  return {
    toml,
    id: toml.match(/^id\s*=\s*"([^"]+)"/m)?.[1],
    version: toml.match(/^version\s*=\s*"([^"]+)"/m)?.[1],
    entry: toml.match(/^entry\s*=\s*"([^"]+)"/m)?.[1],
    description: toml.match(/^description\s*=\s*"([^"]+)"/m)?.[1],
  }
}

test('package metadata, supported exports, plugin manifest, and shipped files are consistent', () => {
  assert.equal(pkg.name, 'warp-kit-linux')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'version must be plain semver')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.license, 'MIT')
  assert.match(pkg.engines.node, />=\s*18/)
  assert.equal(pkg.dependencies['@opencode/plugin'], '2.6.7', 'host dependency must stay pinned')

  assert.equal(pkg.main, './index.mjs')
  assert.ok(existsSync(join(REPO_ROOT, pkg.main)), 'main entry must exist')

  for (const [name, target] of Object.entries(pkg.bin || {})) {
    const file = resolve(REPO_ROOT, target)
    assert.ok(existsSync(file), `bin ${name} target missing: ${target}`)
    const text = readFileSync(file, 'utf8')
    assert.match(text, /^#!\/usr\/bin\/env node\n/, `${name} needs a node shebang`)
    assert.ok(statSync(file).mode & 0o111, `${name} must be executable in git/package`)
  }

  // Supported package surface only: the legacy GUI module and its ambiguous
  // export are gone; the active GUI is gui/plugin.toml + gui/init.js.
  assert.deepEqual(Object.keys(pkg.exports).sort(), ['.', './rpc', './tui'])
  assert.equal(pkg.exports['./gui-experimental'], undefined)
  assert.equal(existsSync(join(REPO_ROOT, 'gui-experimental.cjs')), false, 'legacy gui-experimental.cjs must stay removed')
  assert.equal(existsSync(join(REPO_ROOT, 'lib/recovery-state.mjs')), false, 'removed recovery-state module must stay absent')
  for (const [key, target] of Object.entries(pkg.exports || {})) {
    const file = resolve(REPO_ROOT, target)
    assert.ok(existsSync(file), `exports[${key}] missing: ${target}`)
  }

  const plugin = pluginMetadata()
  assert.equal(plugin.id, 'warp-kit')
  assert.equal(plugin.entry, 'init.js')
  assert.ok(existsSync(join(REPO_ROOT, 'gui', plugin.entry)), 'GUI entry file must exist')
  assert.equal(plugin.version, pkg.version, 'gui/plugin.toml version must match package.json')
  assert.ok(!/usage reset plugin/i.test(plugin.description || ''), 'plugin description must not imply quota reset')
  assert.match(plugin.description || '', /cooldown/i)

  // Every shipped file list entry must exist (globs must match at least one file).
  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0)
  for (const entry of pkg.files) {
    if (entry.includes('*')) {
      const dir = join(REPO_ROOT, dirname(entry))
      const prefix = entry.split('/').pop().replace('*', '')
      assert.ok(existsSync(dir), `files glob directory missing: ${entry}`)
      assert.ok(
        readdirSync(dir).some((name) => name.endsWith(prefix.replace(/^\./, '')) || name.includes(prefix)),
        `files glob matched nothing: ${entry}`,
      )
    } else {
      assert.ok(existsSync(join(REPO_ROOT, entry)), `files entry missing: ${entry}`)
    }
  }
  assert.ok(!pkg.files.some((entry) => entry === 'test' || entry.startsWith('test/')),
    'tests must not be shipped in the npm package')
  assert.ok(!pkg.files.includes('gui-experimental.cjs'), 'legacy GUI file must not be shipped')
  for (const required of [
    'index.mjs', 'rpc.cjs', 'tui.tsx', 'bin', 'lib', 'scripts', 'docs',
    'CHANGELOG.md', 'README.md', 'LICENSE', 'gui/plugin.toml', 'gui/init.js',
    'gui/locales/en.json', 'gui/icons/*.svg',
  ]) {
    assert.ok(pkg.files.includes(required), `files must include ${required}`)
  }
})

test('supported source surface has no dormant legacy quota-rotation or recovery APIs', () => {
  const guardian = readFileSync(join(REPO_ROOT, 'lib/warp-linux-guardian.mjs'), 'utf8')
  assert.doesNotMatch(guardian, /\brequestRecovery\b|forceRotate|limitedBuckets/)
  assert.match(guardian, /requestCooldownRecovery/)
  const usage = readFileSync(join(REPO_ROOT, 'lib/warp-linux-usage.mjs'), 'utf8')
  assert.doesNotMatch(usage, /forceRotate|limitedBuckets|bad-ips|findFreeRoute/i)
  assert.match(usage, /no provider usage probe|No provider usage probe/i)
  // Single RPC schema source: only rpc.cjs defines the contract.
  const gui = readFileSync(join(REPO_ROOT, 'gui/init.js'), 'utf8')
  assert.doesNotMatch(gui, /Rpc\.define/, 'GUI must call the RPC methods defined in rpc.cjs, not redefine schemas')
  assert.match(gui, /require\("@opencode\/plugin"\)/)
})

test('npm test script runs every test/*.test.mjs file and package scripts expose check/coverage/contract', () => {
  const script = String((pkg.scripts && pkg.scripts.test) || '')
  assert.match(script, /^node --test /)
  const listed = script
    .replace(/^node --test\s+/, '')
    .trim()
    .split(/\s+/)
    .map((p) => p.replace(/^\.\//, ''))
    .sort()
  assert.deepEqual(listed, testFiles(), 'add new test files to package.json scripts.test')
  assert.match(String(pkg.scripts.check || ''), /validate-repo\.sh/)
  for (const flag of ['--experimental-test-coverage', '--test-coverage-lines=', '--test-coverage-branches=', '--test-coverage-functions=']) {
    assert.ok(String(pkg.scripts['test:coverage'] || '').includes(flag), `coverage script must include ${flag}`)
  }
  assert.match(String(pkg.scripts.contract || ''), /check-host-contracts\.mjs/)
})

test('CHANGELOG, workflows, and documentation reflect the supported surface and manual release gate', () => {
  const changelog = readFileSync(join(REPO_ROOT, 'CHANGELOG.md'), 'utf8')
  assert.ok(changelog.includes(`## [${pkg.version}]`), 'CHANGELOG must document the current package version')
  assert.match(changelog, /no tag or release is created automatically/i)

  const testWorkflow = readFileSync(join(REPO_ROOT, '.github/workflows/test.yml'), 'utf8')
  for (const needle of [
    'npm run check', 'WARPKIT_REQUIRE_SHELLCHECK', 'shellcheck',
    'npm run test:coverage', 'npm pack', 'npm run contract', 'upload-artifact',
  ]) {
    assert.ok(testWorkflow.includes(needle), `test workflow missing ${needle}`)
  }

  const releaseWorkflow = readFileSync(join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8')
  assert.ok(releaseWorkflow.includes('workflow_dispatch'))
  assert.equal(/^\s*push:/m.test(releaseWorkflow), false, 'release workflow must not trigger on push')
  for (const needle of [
    'environment: release', 'attest-build-provenance', '--verify-tag',
    'gh release create', 'confirm', 'CHANGELOG.md', 'version',
  ]) {
    assert.ok(releaseWorkflow.includes(needle), `release workflow missing ${needle}`)
  }
  assert.doesNotMatch(releaseWorkflow, /(?:^|[;&|]\s*)git\s+tag\b/m, 'release workflow must never create tags')
  assert.ok(releaseWorkflow.includes('refs/tags/$TAG^{commit}'), 'release workflow must compare the tag commit, not the annotated tag object SHA')
  assert.ok(releaseWorkflow.includes('dist/tarball-files.txt'), 'release workflow must inspect a saved tar listing instead of a pipefail-sensitive grep -q pipeline')

  const docs = {
    'README.md': readFileSync(join(REPO_ROOT, 'README.md'), 'utf8'),
    'docs/TESTING.md': readFileSync(join(REPO_ROOT, 'docs/TESTING.md'), 'utf8'),
    'docs/OPERATIONS.md': readFileSync(join(REPO_ROOT, 'docs/OPERATIONS.md'), 'utf8'),
    'docs/AUDIT.md': readFileSync(join(REPO_ROOT, 'docs/AUDIT.md'), 'utf8'),
  }
  for (const [name, text] of Object.entries(docs)) {
    for (const stale of [
      '93 tests across 10 files',
      'no automated release workflow',
      'There is currently **no automated release workflow',
      'no release workflow or',
      'no release workflow, coverage-upload job',
    ]) {
      assert.ok(!text.includes(stale), `${name} contains stale claim: ${stale}`)
    }
  }
  assert.match(docs['docs/TESTING.md'], /11 test files/)
  assert.match(docs['docs/TESTING.md'], /check-host-contracts\.mjs|Host dependency contract/)
  assert.match(docs['docs/OPERATIONS.md'], /Sign-off/)
  assert.match(docs['docs/OPERATIONS.md'], /continues safe cleanup|continues .*cleanup/i)
  assert.match(docs['docs/AUDIT.md'], /Remediation addendum/)
  assert.match(docs['docs/AUDIT.md'], /2026-12-28/)
  assert.match(docs['README.md'], /release workflow|manually dispatched|workflow_dispatch/i)
})

test('all shipped JavaScript/CJS modules and shell scripts pass syntax checks', () => {
  for (const file of sourceModules()) {
    const res = spawnSync(process.execPath, ['--check', join(REPO_ROOT, file)], { encoding: 'utf8' })
    assert.equal(res.status, 0, `node --check ${file}: ${res.stderr}`)
  }
  const scripts = readdirSync(join(REPO_ROOT, 'scripts'))
    .filter((name) => name.endsWith('.sh'))
    .sort()
  assert.ok(scripts.length >= 3)
  for (const name of scripts) {
    const file = join(REPO_ROOT, 'scripts', name)
    const text = readFileSync(file, 'utf8')
    assert.match(text, /^#!\/usr\/bin\/env bash\n/, `${name} needs a bash shebang`)
    assert.ok(statSync(file).mode & 0o111, `${name} must be executable`)
    const res = spawnSync('bash', ['-n', file], { encoding: 'utf8' })
    assert.equal(res.status, 0, `bash -n ${name}: ${res.stderr}`)
  }
  const hostContract = join(REPO_ROOT, 'scripts', 'check-host-contracts.mjs')
  assert.equal(spawnSync(process.execPath, ['--check', hostContract], { encoding: 'utf8' }).status, 0)
})

test('npm pack --dry-run includes runtime files, executable CLI, and excludes tests/CI/legacy files', () => {
  const res = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, res.stderr || res.stdout)
  const report = JSON.parse(res.stdout)
  assert.equal(report.length, 1)
  const pack = report[0]
  assert.equal(pack.name, pkg.name)
  assert.equal(pack.version, pkg.version)
  assert.equal(pack.filename, `${pkg.name}-${pkg.version}.tgz`)
  const paths = pack.files.map((entry) => entry.path)
  for (const required of [
    'package.json',
    'CHANGELOG.md',
    'index.mjs',
    'rpc.cjs',
    'tui.tsx',
    'bin/warpkit.mjs',
    'lib/store.mjs',
    'lib/warp.mjs',
    'lib/warp-linux-guardian.mjs',
    'lib/fs-safe.mjs',
    'lib/network-audit.mjs',
    'lib/provider-health.mjs',
    'lib/provider-policy.mjs',
    'scripts/quick-install-linux.sh',
    'scripts/install-cloudflare-warp-linux.sh',
    'scripts/uninstall-linux.sh',
    'scripts/validate-repo.sh',
    'scripts/check-host-contracts.mjs',
    'gui/plugin.toml',
    'gui/init.js',
    'gui/locales/en.json',
    'README.md',
    'docs/TESTING.md',
    'docs/OPERATIONS.md',
    'docs/AUDIT.md',
    'LICENSE',
  ]) {
    assert.ok(paths.includes(required), `tarball missing ${required}`)
  }
  for (const [key, target] of Object.entries(pkg.exports)) {
    const path = target.replace(/^\.\//, '')
    assert.ok(paths.includes(path), `tarball missing export ${key} (${path})`)
  }
  assert.ok(!paths.includes('gui-experimental.cjs'), 'legacy GUI file must not be packed')
  assert.ok(!paths.includes('lib/recovery-state.mjs'), 'removed recovery-state module must not be packed')
  assert.ok(!paths.some((p) => p.startsWith('test/')), 'tests must not be packed')
  assert.ok(!paths.some((p) => p.startsWith('.github/')), 'workflows must not be packed')
  assert.ok(!paths.some((p) => p.startsWith('node_modules/')), 'node_modules must not be packed')
  const bin = pack.files.find((entry) => entry.path === 'bin/warpkit.mjs')
  assert.equal(bin.mode & 0o111, 0o111, 'packed CLI must stay executable')

  // The packed CLI itself is runnable from an extracted directory.
  const tmp = spawnSync('mktemp', ['-d'], { encoding: 'utf8' })
  assert.equal(tmp.status, 0, tmp.stderr)
  const dir = tmp.stdout.trim()
  try {
    const packRes = spawnSync('npm', ['pack', '--pack-destination', dir, '--ignore-scripts'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
    assert.equal(packRes.status, 0, packRes.stderr)
    const tgz = join(dir, `${pkg.name}-${pkg.version}.tgz`)
    const untar = spawnSync('tar', ['-xzf', tgz, '-C', dir], { encoding: 'utf8' })
    assert.equal(untar.status, 0, untar.stderr)
    const version = spawnSync(process.execPath, [join(dir, 'package', 'bin', 'warpkit.mjs'), 'version'], {
      encoding: 'utf8',
    })
    assert.equal(version.status, 0, version.stderr)
    assert.equal(version.stdout.trim(), `warpkit ${pkg.version}`)
  } finally {
    spawnSync('rm', ['-rf', dir])
  }
})
