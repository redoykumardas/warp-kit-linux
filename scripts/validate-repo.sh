#!/usr/bin/env bash
# Repository validation used by CI and locally: syntax, package metadata, shell lint.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> Node syntax checks"
find . -path ./.git -prune -o -path ./node_modules -prune -o \
  \( -name '*.mjs' -o -name '*.cjs' -o -name '*.js' \) -print |
  while IFS= read -r file; do
    node --check "$file"
  done

echo "==> Bash syntax checks"
for file in scripts/*.sh; do
  bash -n "$file"
done

echo "==> Package metadata consistency"
node --input-type=module <<'NODE'
import { readFileSync } from 'node:fs';
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) throw new Error('package.json version must be plain semver');
if (!pkg.bin || !pkg.exports || !pkg.files) throw new Error('package.json is missing bin/exports/files');
console.log(`package ${pkg.name}@${pkg.version} metadata OK`);
NODE

if command -v shellcheck >/dev/null 2>&1; then
  echo "==> ShellCheck"
  shellcheck scripts/*.sh
else
  echo "==> ShellCheck not installed (skipped)"
fi

echo "All static checks passed."
