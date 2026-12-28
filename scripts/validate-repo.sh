#!/usr/bin/env bash
# Repository validation used by CI and locally: syntax, package/tarball
# consistency, supported-surface checks, documentation guardrails, and shell
# lint. ShellCheck is required in CI (or when WARPKIT_REQUIRE_SHELLCHECK=1) and
# may only be skipped locally with an explicit message.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> Node syntax checks"
find . -path ./.git -prune -o -path ./node_modules -prune -o -path ./dist -prune -o \
  \( -name '*.mjs' -o -name '*.cjs' -o -name '*.js' \) -print |
  while IFS= read -r file; do
    node --check "$file"
  done

echo "==> Bash syntax checks"
for file in scripts/*.sh; do
  bash -n "$file"
done

echo "==> Package, tarball, workflows, and documentation consistency"
node --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'package.json version must be plain semver')
assert.ok(pkg.bin && pkg.exports && pkg.files, 'package.json is missing bin/exports/files')

// Supported surface only: no legacy export or removed files.
assert.equal(pkg.exports['./gui-experimental'], undefined, 'legacy ./gui-experimental export must stay removed')
assert.equal(existsSync('gui-experimental.cjs'), false, 'legacy gui-experimental.cjs must stay removed')
assert.equal(existsSync('lib/recovery-state.mjs'), false, 'removed lib/recovery-state.mjs must stay absent')
for (const [key, target] of Object.entries(pkg.exports)) {
  const file = target.replace(/^\.\//, '')
  assert.ok(existsSync(file), `exports[${key}] target missing: ${target}`)
}
for (const required of [
  'index.mjs', 'rpc.cjs', 'tui.tsx', 'gui/plugin.toml', 'gui/init.js',
  'gui/locales/en.json', 'bin', 'lib', 'scripts', 'docs', 'CHANGELOG.md',
  'README.md', 'LICENSE',
]) {
  assert.ok(pkg.files.includes(required), `files must include ${required}`)
}
assert.ok(!pkg.files.some((entry) => entry === 'test' || entry.startsWith('test/')), 'tests must not be shipped')

// Plugin manifest and package metadata stay in sync.
const toml = readFileSync('gui/plugin.toml', 'utf8')
const tomlVersion = toml.match(/^version\s*=\s*"([^"]+)"/m)?.[1]
assert.equal(tomlVersion, pkg.version, 'gui/plugin.toml version must match package.json')
for (const required of ['id = "warp-kit"', 'name = "WARP Kit"', 'entry = "init.js"']) {
  assert.ok(toml.includes(required), `gui/plugin.toml missing ${required}`)
}
assert.ok(existsSync(join('gui', 'init.js')), 'GUI entry init.js missing')

// Every test file must be listed in npm test, and every listed file must exist.
const testFiles = readdirSync('test').filter((name) => name.endsWith('.test.mjs')).map((name) => `test/${name}`).sort()
const script = String(pkg.scripts?.test || '')
assert.match(script, /^node --test /)
const listed = script.replace(/^node --test\s+/, '').trim().split(/\s+/).map((p) => p.replace(/^\.\//, '')).sort()
assert.deepEqual(listed, testFiles, 'package.json scripts.test must list every test/*.test.mjs')

// Changelog and workflows.
const changelog = readFileSync('CHANGELOG.md', 'utf8')
assert.ok(changelog.includes(`## [${pkg.version}]`), `CHANGELOG.md needs a section for ${pkg.version}`)
assert.ok(existsSync('.github/workflows/test.yml'), 'test workflow missing')
assert.ok(existsSync('.github/workflows/release.yml'), 'manual release workflow missing')
const testWorkflow = readFileSync('.github/workflows/test.yml', 'utf8')
for (const needle of ['npm run check', 'WARPKIT_REQUIRE_SHELLCHECK', 'shellcheck', 'test:coverage', 'npm pack', '--test-coverage-lines', 'npm run contract']) {
  if (needle === '--test-coverage-lines') {
    assert.ok(String(pkg.scripts?.['test:coverage'] || '').includes(needle), 'coverage script must enforce thresholds')
  } else {
    assert.ok(testWorkflow.includes(needle), `test workflow missing ${needle}`)
  }
}
const releaseWorkflow = readFileSync('.github/workflows/release.yml', 'utf8')
assert.ok(releaseWorkflow.includes('workflow_dispatch'), 'release workflow must be manual dispatch only')
assert.ok(!/^\s*push:/m.test(releaseWorkflow), 'release workflow must not run on push')
for (const needle of ['environment: release', 'attest-build-provenance', '--verify-tag', 'gh release create', 'confirm']) {
  assert.ok(releaseWorkflow.includes(needle), `release workflow missing ${needle}`)
}
assert.ok(!/(?:^|[;&|]\s*)git\s+tag\b/m.test(releaseWorkflow), 'release workflow must never create tags')

// Documentation must not regress to stale claims removed during remediation.
const docs = {
  'README.md': readFileSync('README.md', 'utf8'),
  'docs/TESTING.md': readFileSync('docs/TESTING.md', 'utf8'),
  'docs/OPERATIONS.md': readFileSync('docs/OPERATIONS.md', 'utf8'),
  'docs/AUDIT.md': readFileSync('docs/AUDIT.md', 'utf8'),
}
for (const [name, text] of Object.entries(docs)) {
  for (const stale of [
    '93 tests across 10 files',
    'no automated release workflow',
    'There is currently **no automated release workflow',
    'no release workflow or',
  ]) {
    assert.ok(!text.includes(stale), `${name} contains stale claim: ${stale}`)
  }
}
assert.ok(docs['docs/OPERATIONS.md'].includes('Sign-off'), 'OPERATIONS.md must include a release sign-off record')
assert.ok(docs['docs/AUDIT.md'].includes('Remediation addendum'), 'AUDIT.md must include the remediation addendum')

// `npm pack --dry-run` tarball contents must match exports/files and exclude
// tests/CI/removed legacy files.
const pack = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8' })
assert.equal(pack.status, 0, pack.stderr || pack.stdout)
const report = JSON.parse(pack.stdout)
assert.equal(report.length, 1)
const paths = report[0].files.map((entry) => entry.path)
for (const required of [
  'package.json', 'CHANGELOG.md', 'index.mjs', 'rpc.cjs', 'tui.tsx',
  'gui/plugin.toml', 'gui/init.js', 'gui/locales/en.json',
  'bin/warpkit.mjs', 'lib/warp.mjs', 'lib/warp-linux-cli.mjs', 'lib/fs-safe.mjs',
  'scripts/quick-install-linux.sh', 'scripts/uninstall-linux.sh', 'scripts/validate-repo.sh',
  'docs/TESTING.md', 'docs/OPERATIONS.md', 'docs/AUDIT.md', 'README.md', 'LICENSE',
]) {
  assert.ok(paths.includes(required), `tarball missing ${required}`)
}
for (const [key, target] of Object.entries(pkg.exports)) {
  const path = target.replace(/^\.\//, '')
  assert.ok(paths.includes(path), `tarball missing export ${key} -> ${path}`)
}
for (const forbidden of ['gui-experimental.cjs', 'lib/recovery-state.mjs']) {
  assert.ok(!paths.includes(forbidden), `tarball must not include removed ${forbidden}`)
}
assert.ok(!paths.some((p) => p.startsWith('test/')), 'tarball must not include tests')
assert.ok(!paths.some((p) => p.startsWith('.github/')), 'tarball must not include workflows')
assert.ok(!paths.some((p) => p.startsWith('node_modules/')), 'tarball must not include node_modules')
const bin = report[0].files.find((entry) => entry.path === 'bin/warpkit.mjs')
assert.ok(bin && (bin.mode & 0o111) === 0o111, 'packed bin/warpkit.mjs must stay executable')

const toolFiles = readdirSync('scripts').filter((name) => name.endsWith('.sh') || name.endsWith('.mjs'))
for (const name of toolFiles.filter((n) => n.endsWith('.sh'))) {
  const mode = statSync(join('scripts', name)).mode
  assert.ok(mode & 0o111, `scripts/${name} must be executable`)
}
console.log(`package ${pkg.name}@${pkg.version}: ${paths.length} tarball files, ${listed.length} test files OK`)
NODE

echo "==> ShellCheck"
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck scripts/*.sh
else
  if [ "${WARPKIT_REQUIRE_SHELLCHECK:-0}" = "1" ] || [ "${CI:-}" = "true" ] || [ -n "${GITHUB_ACTIONS:-}" ]; then
    echo "ShellCheck is required in CI; install it (e.g. sudo apt-get install -y shellcheck)." >&2
    exit 1
  fi
  echo "==> ShellCheck not installed; skipped locally (set WARPKIT_REQUIRE_SHELLCHECK=1 to require it)."
fi

echo "All static checks passed."
