import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))

function rel(path) {
  return relative(REPO_ROOT, path).split('\\').join('/')
}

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

test('package metadata, exports, bin entries, and shipped files are consistent', () => {
  assert.equal(pkg.name, 'warp-kit-linux')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'version must be plain semver')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.license, 'MIT')
  assert.match(pkg.engines.node, />=\s*18/)

  assert.equal(pkg.main, './index.mjs')
  assert.ok(existsSync(join(REPO_ROOT, pkg.main)), 'main entry must exist')

  for (const [name, target] of Object.entries(pkg.bin || {})) {
    const file = resolve(REPO_ROOT, target)
    assert.ok(existsSync(file), `bin ${name} target missing: ${target}`)
    const text = readFileSync(file, 'utf8')
    assert.match(text, /^#!\/usr\/bin\/env node\n/, `${name} needs a node shebang`)
    assert.ok(statSync(file).mode & 0o111, `${name} must be executable in git/package`)
  }

  for (const [key, target] of Object.entries(pkg.exports || {})) {
    const file = resolve(REPO_ROOT, target)
    assert.ok(existsSync(file), `exports[${key}] missing: ${target}`)
  }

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
  for (const required of ['index.mjs', 'rpc.cjs', 'bin', 'lib', 'scripts', 'docs', 'README.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(required), `files must include ${required}`)
  }
  assert.ok(pkg.files.includes('gui/plugin.toml'))
  assert.ok(pkg.files.includes('gui/icons/*.svg'))
})

test('npm test script runs every test/*.test.mjs file', () => {
  const script = String((pkg.scripts && pkg.scripts.test) || '')
  assert.match(script, /^node --test /)
  const listed = script
    .replace(/^node --test\s+/, '')
    .trim()
    .split(/\s+/)
    .map((p) => p.replace(/^\.\//, ''))
    .sort()
  assert.deepEqual(listed, testFiles(), 'add new test files to package.json scripts.test')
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
})

test('npm pack --dry-run includes runtime files, executable CLI, and excludes tests/CI', () => {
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
    'index.mjs',
    'rpc.cjs',
    'bin/warpkit.mjs',
    'lib/store.mjs',
    'lib/warp.mjs',
    'lib/warp-linux-guardian.mjs',
    'scripts/quick-install-linux.sh',
    'scripts/uninstall-linux.sh',
    'gui/plugin.toml',
    'README.md',
    'docs/TESTING.md',
    'LICENSE',
  ]) {
    assert.ok(paths.includes(required), `tarball missing ${required}`)
  }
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
