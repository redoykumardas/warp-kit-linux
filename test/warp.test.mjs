import { test } from 'node:test'
import assert from 'node:assert/strict'

// WARP Kit targets Linux only: lib/warp.mjs must expose the native Linux backend.
const warp = await import('../lib/warp.mjs')
const linux = await import('../lib/warp-linux.mjs')

const NAMES = [
  'warpStatus',
  'warpDry',
  'warpApply',
  'warpRestore',
  'warpRestart',
  'warpCloseResetReopen',
  'spawnAutoReset',
  'rotateInPlace',
]

test('lib/warp.mjs exports the WARP helper functions', () => {
  for (const name of NAMES) {
    assert.equal(typeof warp[name], 'function', `${name} must be exported`)
  }
  const exported = Object.keys(warp).filter((key) => typeof warp[key] === 'function').sort()
  assert.deepEqual(exported, [...NAMES].sort())
})

test('lib/warp.mjs uses the native Linux backend for every helper', () => {
  for (const name of NAMES) {
    assert.equal(warp[name], linux[name], `${name} must come from lib/warp-linux.mjs`)
  }
})
