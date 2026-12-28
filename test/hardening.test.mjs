import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs, {
  chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const BOOT = mkdtempSync(join(tmpdir(), 'warpkit-hardening-boot-'))
process.env.WARP_KIT_STATE_DIR = BOOT
const store = await import('../lib/store.mjs')
const fsSafe = await import('../lib/fs-safe.mjs')
const policy = await import('../lib/provider-policy.mjs')
const health = await import('../lib/provider-health.mjs')
const networkAudit = await import('../lib/network-audit.mjs')
const net = await import('../lib/network-intelligence.mjs')
const common = await import('../lib/warp-linux-common.mjs')
const reset = await import('../lib/warp-linux-reset.mjs')
const { runCli } = await import('../lib/warpkit-cli.mjs')
rmSync(BOOT, { recursive: true, force: true })

const STORE_URL = pathToFileURL(fileURLToPath(new URL('../lib/store.mjs', import.meta.url))).href
const modeOf = (file) => statSync(file).mode & 0o777

function writeExec(file, lines) {
  writeFileSync(file, [`#!${process.execPath}`, ...lines].join('\n') + '\n', 'utf8')
  chmodSync(file, 0o755)
}

function makeFakeNetworkTools() {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const ip = join(bin, 'ip')
  writeExec(ip, [
    "const args = process.argv.slice(2);",
    "const joined = args.join(' ');",
    "if (joined.includes('addr show')) {",
    "  process.stdout.write(JSON.stringify([",
    "    { ifname: 'eth0', ifindex: 2, operstate: 'UP', flags: ['BROADCAST', 'UP'], address: 'aa:bb:cc:dd:ee:ff', addr_info: [{ family: 'inet', local: '172.16.0.2', prefixlen: 30, scope: 'global' }] },",
    "    { ifname: 'lo', ifindex: 1, operstate: 'UNKNOWN', flags: ['LOOPBACK', 'UP'], address: '00:00:00:00:00:00', addr_info: [{ family: 'inet', local: '127.0.0.1', prefixlen: 8, scope: 'host' }] },",
    "  ]));",
    "} else if (joined.includes('route show default')) {",
    "  process.stdout.write(JSON.stringify(args.includes('-6') ? [] : [{ dst: 'default', gateway: '172.16.0.1', dev: 'eth0', metric: 1024, prefsrc: '172.16.0.2' }]));",
    "} else { process.stdout.write('[]'); }",
  ])
  const curl = join(bin, 'curl')
  writeExec(curl, [
    "const fs = require('fs');",
    'const args = process.argv.slice(2);',
    "let stdin = ''; try { stdin = fs.readFileSync(0, 'utf8'); } catch (_) {}",
    "if (process.env.FAKE_CURL_CALLS) fs.appendFileSync(process.env.FAKE_CURL_CALLS, JSON.stringify({ args, stdin }) + '\\n');",
    "const m = stdin.match(/proxy = \"([^\"]+)\"/);",
    "const proxy = m ? m[1] : null;",
    "const direct = args.includes('--noproxy');",
    "let ip = '203.0.113.50'; let warp = 'on';",
    "if (proxy && proxy.includes('example-proxy')) { ip = '203.0.113.10'; warp = 'off'; }",
    "else if (proxy) { ip = '203.0.113.60'; warp = 'on'; }",
    "else if (direct) { ip = '172.16.0.2'; warp = 'off'; }",
    "process.stdout.write('ip=' + ip + '\\nwarp=' + warp + '\\nloc=US\\n');",
  ])
  const nmcli = join(bin, 'nmcli')
  writeExec(nmcli, ["process.stdout.write('not running\\n');"])
  const systemctl = join(bin, 'systemctl')
  writeExec(systemctl, ["process.stdout.write('inactive\\n');", 'process.exit(3);'])
  return { bin, ip, curl, nmcli, systemctl }
}

let dir
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'warpkit-hardening-'))
  process.env.WARP_KIT_STATE_DIR = dir
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  delete process.env.WARP_KIT_STATE_DIR
})

test('atomicWriteFileSync writes owner-only files and leaves no temp files', () => {
  const file = join(dir, 'nested', 'data.json')
  fsSafe.atomicWriteFileSync(file, '{"ok":true}')
  assert.equal(readFileSync(file, 'utf8'), '{"ok":true}')
  assert.equal(modeOf(file), 0o600)
  fsSafe.atomicWriteFileSync(file, '{"ok":false}')
  assert.equal(readFileSync(file, 'utf8'), '{"ok":false}')
  const leftovers = readdirSync(join(dir, 'nested')).filter((n) => n.includes('.tmp-'))
  assert.deepEqual(leftovers, [])
})

test('withFileLock reclaims dead-pid and stale lock files and times out cleanly', () => {
  const lock = join(dir, 'x.lock')
  writeFileSync(lock, JSON.stringify({ pid: 2147483646, token: 'dead', createdAt: 1 }))
  assert.equal(fsSafe.withFileLock(lock, () => 42), 42)
  assert.equal(existsSync(lock), false, 'lock must be released')

  writeFileSync(lock, 'not-json')
  const old = new Date(Date.now() - 60_000)
  utimesSync(lock, old, old)
  assert.equal(fsSafe.withFileLock(lock, () => 'recovered', { staleMs: 10 }), 'recovered')

  assert.throws(
    () => fsSafe.withFileLock(lock, () => {
      fsSafe.withFileLock(lock, () => 'nested', { timeoutMs: 60 })
    }),
    /timed out waiting for lock/,
  )
  assert.equal(existsSync(lock), false, 'outer lock must still be released after inner timeout')
})

test('state.json is atomic, mode 600, and corrupt state is backed up before reset', () => {
  store.setAutoApply(false)
  const stateFile = join(dir, 'state.json')
  assert.equal(modeOf(stateFile), 0o600)
  assert.equal(store.readState().autoApply, false)

  const corrupt = '{ definitely not json'
  writeFileSync(stateFile, corrupt)
  const recovered = store.readState()
  assert.equal(recovered.autoApply, true)
  assert.equal(recovered.packs.length, 4)
  const backups = readdirSync(dir).filter((n) => n.startsWith('state.json.corrupt-'))
  assert.equal(backups.length, 1, 'corrupt state must be preserved for recovery')
  assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), corrupt)
  assert.equal(modeOf(join(dir, backups[0])), 0o600)
  assert.equal(modeOf(stateFile), 0o600)
})

test('invalid state shape is backed up instead of silently discarded', () => {
  const bad = JSON.stringify({ packs: 'nope', active: [], autoApply: true })
  writeFileSync(join(dir, 'state.json'), bad)
  const state = store.readState()
  assert.equal(state.packs.length, 4)
  const backups = readdirSync(dir).filter((n) => n.startsWith('state.json.corrupt-'))
  assert.equal(backups.length, 1)
  assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), bad)
})

test('concurrent store updates from multiple processes do not lose writes', async () => {
  store.readState()
  const ids = Array.from({ length: 8 }, (_, i) => `concurrent-${i}`)
  const runs = ids.map((id) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--input-type=module',
      '-e',
      `import { addPack } from ${JSON.stringify(STORE_URL)}; addPack({ id: process.argv[1], title: 't', body: 'b' });`,
      id,
    ], { env: { ...process.env, WARP_KIT_STATE_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] })
    let err = ''
    child.stderr.on('data', (chunk) => { err += chunk })
    child.on('error', reject)
    child.on('exit', (code) => resolve({ code, err }))
  }))
  const results = await Promise.all(runs)
  for (const r of results) assert.equal(r.code, 0, r.err)
  const state = store.readState()
  const got = state.packs.map((p) => p.id)
  for (const id of ids) assert.ok(got.includes(id), `missing ${id}`)
  assert.equal(state.packs.length, 4 + ids.length)
})

test('providerFallback is validated, persisted, and migration-safe', () => {
  const state = store.readState()
  assert.deepEqual(state.providerFallback, { enabled: false, models: [] })
  assert.throws(() => store.setProviderFallback(true, []), /requires at least one/)
  assert.throws(() => store.setProviderFallback(true, ['bad model']), /invalid fallback model/)
  const saved = store.setProviderFallback(true, ['opencode/other', 'opencode/other', 'anthropic/claude'])
  assert.equal(saved.enabled, true)
  assert.deepEqual(saved.models, ['opencode/other', 'anthropic/claude'])
  assert.deepEqual(store.readState().providerFallback, saved)
})

test('provider error classification separates quota, auth, rate limit, network, and unknown', () => {
  const free = policy.classifyProviderError({
    type: 'provider.free-limit',
    message: 'Free usage limit reached',
    status: 429,
  })
  assert.equal(free.kind, 'quota')
  assert.equal(free.quota, true)
  assert.equal(free.retryable, false)
  assert.equal(policy.isQuotaError({ status: 402, message: 'payment' }), true)
  assert.equal(policy.isQuotaError({ message: 'FreeUsageLimitError' }), true)
  assert.equal(policy.classifyProviderError({ status: 401 }).kind, 'auth')
  assert.equal(policy.classifyProviderError({ status: 429, message: 'Too Many Requests' }).kind, 'rate_limit')
  assert.equal(policy.classifyProviderError({ message: 'getaddrinfo ENOTFOUND api.example' }).kind, 'network')
  assert.equal(policy.classifyProviderError({ status: 503 }).kind, 'server')
  // Explicit HTTP status/type/statusCode must beat fuzzy body text.
  assert.equal(
    policy.classifyProviderError({ status: 429, message: 'Too Many Requests: request timed out' }).kind,
    'rate_limit',
  )
  assert.equal(
    policy.classifyProviderError({ status: 503, message: 'upstream request timeout' }).kind,
    'server',
  )
  const nestedQuota = {
    message: 'provider request failed',
    data: { statusCode: 429, error: { type: 'provider.free-limit', message: 'Free usage limit reached' } },
  }
  assert.equal(policy.classifyProviderError(nestedQuota).kind, 'quota')
  assert.equal(policy.classifyProviderError(nestedQuota).status, 429)
  assert.equal(policy.classifyProviderError(nestedQuota).type, 'provider.free-limit')
  assert.equal(policy.isQuotaError({ response: { status: 402 } }), true)
  assert.equal(policy.classifyProviderError({ response: { status: 402 } }).kind, 'billing')
  assert.equal(policy.classifyProviderError({ message: 'unexpected wobble' }).kind, 'unknown')
  assert.equal(policy.classifyProviderError(null).kind, 'unknown')
  assert.equal(policy.isQuotaError(null), false)
})

test('provider fallback requires explicit opt-in and an exact model allowlist', () => {
  assert.equal(policy.resolveAuthorizedFallback({}, 'opencode/a'), null)
  assert.equal(policy.resolveAuthorizedFallback({ providerFallback: { enabled: false, models: ['x/y'] } }, 'opencode/a'), null)
  const state = { providerFallback: { enabled: true, models: ['opencode/other'] } }
  assert.equal(policy.resolveAuthorizedFallback(state, 'opencode/current'), 'opencode/other')
  assert.equal(policy.resolveAuthorizedFallback(state, 'opencode/other'), null)
  assert.equal(policy.isAuthorizedFallbackModel(state, 'opencode/other'), true)
  assert.equal(policy.isAuthorizedFallbackModel(state, 'opencode/current'), false)
  assert.equal(policy.isAuthorizedFallbackModel(state, 'bad model'), false)
})

test('network intelligence handles trace warp=off, proxy repair, and foreign proxy detection', () => {
  assert.deepEqual(net.mergeNoProxy('example.com, 127.0.0.1'), 'example.com,127.0.0.1,localhost,::1')
  assert.equal(net.isLocalProxyUrl('http://127.0.0.1:40000'), true)
  assert.equal(net.isLocalProxyUrl('   '), true)
  assert.equal(net.isLocalProxyUrl('http://proxy.corp:8080'), false)
  assert.equal(net.hasForeignProxy({ HTTPS_PROXY: 'http://proxy.corp:8080' }), 'HTTPS_PROXY')
  assert.equal(net.hasForeignProxy({ WARP_KIT_PROXY: 'http://proxy.corp:8080' }), 'WARP_KIT_PROXY')
  assert.equal(net.hasForeignProxy({ HTTPS_PROXY: 'http://127.0.0.1:40000', WARP_KIT_PROXY: 'http://127.0.0.1:40000' }), null)

  const env = { HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: 'corp.local' }
  const res = net.applyWarpProxyEnv(env, 'http://127.0.0.1:40123')
  assert.equal(res.changed, true)
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:40123')
  assert.equal(env.http_proxy, 'http://127.0.0.1:40123')
  assert.equal(env.NO_PROXY, 'corp.local,127.0.0.1,localhost,::1')
  assert.equal(net.applyWarpProxyEnv(env, 'http://127.0.0.1:40123').changed, false)
  net.clearProxyEnv(env)
  assert.equal(env.HTTPS_PROXY, undefined)
  assert.equal(env.WARP_KIT_PROXY, undefined)

  const trace = net.parseCloudflareTrace('ip=203.0.113.9\nwarp=off\nloc=XX\n')
  const route = net.classifyTraceRoute(trace)
  assert.equal(route.ok, false)
  assert.match(route.reason, /warp=off/)
  assert.equal(net.classifyTraceRoute({}).ok, false)
  assert.equal(net.classifyTraceRoute({ ip: '203.0.113.9', warp: 'on' }).ok, true)
})

test('warpkit fallback CLI shows and configures the explicit allowlist', async () => {
  const out = []
  const err = []
  const opts = {
    env: { ...process.env, WARP_KIT_STATE_DIR: dir },
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  }
  assert.equal(await runCli(['fallback'], opts), 0)
  assert.match(out.join(''), /Provider fallback: OFF/)
  assert.equal(await runCli(['fallback', 'on'], opts), 2)
  assert.match(err.join(''), /requires at least one explicitly authorized model/)
  assert.equal(await runCli(['fallback', 'on', 'opencode/other-model'], opts), 0)
  assert.match(out.join(''), /Provider fallback: ON \(opencode\/other-model\)/)
  assert.equal(await runCli(['fallback', 'off'], opts), 0)
  assert.equal(store.readState().providerFallback.enabled, false)
  assert.deepEqual(store.readState().providerFallback.models, ['opencode/other-model'])
})


test('provider Retry-After parsing and error classification are conservative and bounded', () => {
  const now = 1_800_000_000_000
  const delta = policy.classifyProviderError({
    type: 'provider.free-limit',
    message: 'Free usage limit reached',
    status: 429,
    headers: { 'Retry-After': '125' },
  }, now)
  assert.equal(delta.kind, 'quota')
  assert.equal(delta.retryAfterMs, 125000)
  assert.equal(delta.retryAfterUntil, now + 125000)
  assert.equal(delta.retryAfterRaw, '125')

  const head = policy.classifyProviderError({
    status: 429,
    message: 'Too Many Requests',
    headers: new Headers({ 'retry-after': '60' }),
  }, now)
  assert.equal(head.kind, 'rate_limit')
  assert.equal(head.retryable, true)
  assert.equal(head.retryAfterMs, 60000)

  const date = new Date(now + 90000).toUTCString()
  const dated = policy.classifyProviderError({ status: 503, headers: { 'retry-after': date } }, now)
  assert.equal(dated.kind, 'server')
  assert.equal(dated.retryAfterRaw, date)
  assert.ok(dated.retryAfterMs >= 89000 && dated.retryAfterMs <= 91000)

  const body = policy.classifyProviderError({
    status: 429,
    message: 'rate limited',
    response: { body: JSON.stringify({ error: { retry_after: 45 } }) },
  }, now)
  assert.equal(body.retryAfterMs, 45000)

  const wrapped = policy.classifyProviderError({
    type: 'provider.free-limit',
    message: 'FreeUsageLimitError retry-after: 30',
  }, now)
  assert.equal(wrapped.retryAfterMs, 30000)

  const field = policy.classifyProviderError({ status: 429, retryAfterMs: 1234 }, now)
  assert.equal(field.retryAfterMs, 1234)

  const capped = policy.classifyProviderError({ status: 429, headers: { 'retry-after': '99999999' } }, now)
  assert.equal(capped.retryAfterMs, 7 * 24 * 60 * 60 * 1000)

  assert.equal(policy.parseRetryAfter('not-a-date', now), null)
  assert.equal(policy.parseRetryAfter('', now), null)
  const past = policy.parseRetryAfter(new Date(now - 5000).toUTCString(), now)
  assert.equal(past.ms, 0)

  const billing = policy.classifyProviderError({ status: 402, message: 'payment required' }, now)
  assert.equal(billing.kind, 'billing')
  assert.equal(billing.quota, false)
  assert.equal(billing.retryable, false)
  assert.equal(policy.classifyProviderError({ status: 403, message: 'forbidden' }, now).kind, 'auth')
  const dns = policy.classifyProviderError({ message: 'getaddrinfo ENOTFOUND api.example' }, now)
  assert.equal(dns.kind, 'network')
  assert.equal(dns.reason, 'dns')
  assert.equal(policy.classifyProviderError({ message: 'CERT_HAS_EXPIRED' }, now).kind, 'network')
  assert.equal(policy.classifyProviderError({ message: 'CERT_HAS_EXPIRED' }, now).retryable, false)
  assert.equal(policy.classifyProviderError({ message: 'request timed out' }, now).kind, 'timeout')
  assert.equal(policy.classifyProviderError({ code: 'ECONNREFUSED' }, now).kind, 'network')
  assert.equal(policy.retryDelayMs({ kind: 'quota', retryable: false }, { now, quotaCooldownMs: 5000 }), 5000)
  assert.equal(policy.retryDelayMs(billing, { now }), 0)
})

test('provider health stores cooldown per provider/model without secrets and never shortens longer Retry-After', () => {
  const now = 1_800_000_000_000
  const secretError = {
    type: 'provider.free-limit',
    status: 429,
    message: 'Free usage limit reached Bearer SECRET-TOKEN',
    headers: { 'retry-after': '3600', authorization: 'Bearer SECRET-TOKEN' },
    exitIp: '203.0.113.9',
  }
  const first = health.recordProviderFailure({
    provider: 'opencode',
    model: 'opencode/deepseek-v4.1-flash-free',
    error: secretError,
    now,
  })
  assert.equal(first.recorded, true)
  assert.equal(first.key, 'opencode:opencode/deepseek-v4.1-flash-free')
  assert.equal(first.until, now + 3600000)
  assert.equal(first.entry.source, 'retry-after')
  assert.equal(first.entry.kind, 'quota')

  const file = join(dir, 'provider-health.json')
  assert.equal(existsSync(file), true)
  assert.equal(modeOf(file), 0o600)
  const raw = readFileSync(file, 'utf8')
  assert.ok(!raw.includes('SECRET-TOKEN'))
  assert.ok(!raw.includes('203.0.113.9'))
  assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.tmp-')), [])

  // A follow-up failure without Retry-After must not shorten the 1h cooldown
  // learned from the provider.
  const second = health.recordProviderFailure({
    provider: 'opencode',
    model: 'opencode/deepseek-v4.1-flash-free',
    error: { type: 'provider.free-limit', message: 'Free usage limit reached' },
    quotaCooldownMs: 60000,
    now: now + 1000,
  })
  assert.equal(second.until, first.until)
  assert.equal(second.entry.source, 'retry-after')

  const active = health.listProviderCooldowns(now + 2000)
  assert.equal(active.length, 1)
  assert.equal(active[0].key, first.key)
  assert.equal(active[0].remainingMs, 3598000)
  assert.equal(health.listProviderCooldowns(now + 4000000).length, 0)
  assert.equal(health.listProviderCooldowns(now + 4000000, { includeExpired: true }).length, 1)

  const byKey = health.getProviderCooldown(first.key, now + 1000)
  assert.equal(byKey.active, true)
  assert.equal(byKey.until, first.until)
  const byInput = health.getProviderCooldown({ provider: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' }, now + 1000)
  assert.equal(byInput.active, true)

  // Rate-limit errors get the short default cooldown; unknown errors are never
  // given a fabricated reset time.
  const rl = health.recordProviderFailure({
    provider: 'p',
    model: 'm',
    error: { status: 429, message: 'Too Many Requests' },
    now,
  })
  assert.equal(rl.recorded, true)
  assert.equal(rl.until, now + 60000)
  const unknown = health.recordProviderFailure({
    provider: 'p',
    model: 'u',
    error: { message: 'unexpected wobble' },
    now,
  })
  assert.equal(unknown.recorded, false)
  assert.equal(unknown.until, null)
  assert.equal(health.getProviderCooldown('p:u', now).active, false)

  assert.equal(health.clearProviderCooldown(first.key), true)
  assert.equal(health.clearProviderCooldown(first.key), false)
  assert.equal(health.clearAllProviderHealth(), true)
  assert.equal(health.clearAllProviderHealth(), false)
  assert.equal(existsSync(file), false)

  // A corrupt provider-health.json is preserved before being replaced, so a
  // transient write or manual edit cannot silently destroy cooldown history.
  writeFileSync(file, '{ broken provider health')
  const recovered = health.recordProviderFailure({
    provider: 'p',
    model: 'm',
    error: { status: 429, message: 'Too Many Requests' },
    now,
  })
  assert.equal(recovered.recorded, true)
  const corruptBackups = readdirSync(dir).filter((n) => n.startsWith('provider-health.json.corrupt-'))
  assert.equal(corruptBackups.length, 1)
  assert.equal(readFileSync(join(dir, corruptBackups[0]), 'utf8'), '{ broken provider health')
  assert.equal(modeOf(join(dir, corruptBackups[0])), 0o600)
  assert.equal(health.listProviderCooldowns(now).length, 1)
  assert.equal(health.clearAllProviderHealth(), true)
  assert.equal(health.formatDuration(90000), '1m 30s')
  assert.equal(health.formatDuration(3600000), '1h')
})

test('network, egress, and warp configuration are validated and migrated safely', () => {
  const initial = store.readState()
  assert.deepEqual(initial.network, { ...store.DEFAULT_NETWORK_CONFIG })
  assert.deepEqual(initial.egress, { ...store.DEFAULT_EGRESS_CONFIG })
  assert.deepEqual(initial.warp, { ...store.DEFAULT_WARP_CONFIG })

  // Legacy state with only the required pack fields migrates in memory with
  // defaults and never loses packs.
  const legacy = {
    packs: [{ id: 'legacy-pack', title: 'Legacy', body: 'keep me', tags: [] }],
    active: ['legacy-pack'],
    autoApply: false,
  }
  writeFileSync(join(dir, 'state.json'), JSON.stringify(legacy))
  const migrated = store.readState()
  assert.equal(migrated.packs.length, 1)
  assert.equal(migrated.packs[0].body, 'keep me')
  assert.equal(migrated.active[0], 'legacy-pack')
  assert.deepEqual(migrated.network, { ...store.DEFAULT_NETWORK_CONFIG })
  assert.deepEqual(migrated.egress, { ...store.DEFAULT_EGRESS_CONFIG })
  assert.deepEqual(migrated.warp, { ...store.DEFAULT_WARP_CONFIG })

  const netCfg = store.setNetworkConfig({ preferredFamily: 'ipv6', monitoring: false })
  assert.equal(netCfg.preferredFamily, 'ipv6')
  assert.equal(netCfg.monitoring, false)
  assert.throws(() => store.setNetworkConfig({ mode: 'magic' }), /managed or observe/)
  assert.throws(() => store.setNetworkConfig({ monitoring: 'yes' }), /must be boolean/)
  assert.throws(() => store.setNetworkConfig({ nope: true }), /unknown network setting/)
  assert.throws(() => store.setNetworkConfig(null), /invalid network config/)

  assert.throws(() => store.setEgressConfig({ mode: 'bogus' }), /direct, gateway or proxy/)
  assert.throws(() => store.setEgressConfig({ mode: 'proxy' }), /requires egress\.proxyUrl/)
  assert.throws(() => store.setEgressConfig({ proxyUrl: 'ftp://proxy.example:21' }), /http\(s\).*socks5/)
  assert.throws(() => store.setEgressConfig({ expectedExitIp: 'not-an-ip' }), /IPv4 or IPv6/)
  assert.throws(() => store.setEgressConfig({ unknown: true }), /unknown egress setting/)
  const proxy = store.setEgressConfig({
    mode: 'proxy',
    proxyUrl: 'socks5h://user:pass@proxy.example:1080',
    expectedExitIp: '203.0.113.10',
  })
  assert.equal(proxy.mode, 'proxy')
  assert.equal(proxy.proxyUrl, 'socks5h://user:pass@proxy.example:1080')
  assert.equal(proxy.expectedExitIp, '203.0.113.10')
  const gateway = store.setEgressConfig({
    mode: 'gateway',
    dedicatedGateway: 'wg0',
    proxyUrl: '',
    expectedExitIp: '',
  })
  assert.equal(gateway.mode, 'gateway')
  assert.equal(gateway.dedicatedGateway, 'wg0')
  assert.equal(gateway.proxyUrl, null)
  assert.equal(gateway.expectedExitIp, null)
  assert.throws(() => store.setEgressConfig({ dedicatedGateway: '', mode: 'gateway' }), /requires dedicatedGateway or expectedExitIp/)
  const direct = store.setEgressConfig({ ...store.DEFAULT_EGRESS_CONFIG })
  assert.equal(direct.mode, 'direct')

  assert.throws(() => store.setWarpConfig({ mode: 'bad' }), /proxy or tunnel/)
  assert.throws(() => store.setWarpConfig({ proxyAddress: 'localhost' }), /host:port/)
  assert.throws(() => store.setWarpConfig({ enabled: 'yes' }), /must be boolean/)
  const warpCfg = store.setWarpConfig({ mode: 'tunnel', enabled: false, proxyAddress: '127.0.0.1:40123' })
  assert.equal(warpCfg.mode, 'tunnel')
  assert.equal(warpCfg.enabled, false)
  assert.equal(warpCfg.proxyAddress, '127.0.0.1:40123')
})

test('network audit reports interfaces, DNS, proxy redaction, and verifies expected egress', () => {
  const tools = makeFakeNetworkTools()
  const resolv = join(dir, 'resolv.conf')
  writeFileSync(resolv, 'nameserver 1.1.1.1\nnameserver 8.8.8.8\nsearch example.internal\n')
  const missingDbus = join(dir, 'no-dbus.sock')
  const env = {
    ...process.env,
    PATH: `${tools.bin}:${process.env.PATH || ''}`,
    WARPKIT_IP: tools.ip,
    WARPKIT_CURL: tools.curl,
    WARPKIT_RESOLV_CONF: resolv,
    WARPKIT_DBUS_SOCKET: missingDbus,
    HTTP_PROXY: 'http://127.0.0.1:40000',
    HTTPS_PROXY: 'http://127.0.0.1:40000',
    NO_PROXY: '127.0.0.1,localhost',
    WARP_KIT_PROXY: 'http://127.0.0.1:40000',
  }
  const state = {
    network: { ...store.DEFAULT_NETWORK_CONFIG },
    egress: {
      ...store.DEFAULT_EGRESS_CONFIG,
      mode: 'direct',
      expectedExitIp: '172.16.0.2',
    },
    warp: { ...store.DEFAULT_WARP_CONFIG },
  }

  const noProbe = networkAudit.auditNetwork({ env, state, probe: false })
  assert.equal(noProbe.readOnly, true)
  assert.equal(noProbe.backend.preferred, 'iproute2')
  assert.equal(noProbe.interfaces.available, true)
  assert.equal(noProbe.interfaces.interfaces[0].name, 'eth0')
  assert.equal(noProbe.routes.routes[0].gateway, '172.16.0.1')
  assert.deepEqual(noProbe.dns.nameservers, ['1.1.1.1', '8.8.8.8'])
  assert.equal(noProbe.proxy.foreignProxyKey, null)
  assert.equal(noProbe.probes, null)
  assert.equal(noProbe.status, 'unverified')
  assert.equal(noProbe.ok, true)

  const probed = networkAudit.auditNetwork({ env, state, probe: true })
  assert.equal(probed.probes.direct.ok, true)
  assert.equal(probed.probes.direct.ip, '172.16.0.2')
  assert.equal(probed.probes.warp.ok, true)
  assert.equal(probed.probes.warp.ip, '203.0.113.60')
  assert.equal(probed.probes.warp.warp, 'on')
  assert.equal(probed.status, 'ok')
  assert.equal(probed.ok, true)
  assert.equal(probed.egress.verified, true)
  const text = networkAudit.formatNetworkAudit(probed)
  assert.match(text, /Network \/ egress audit \(read-only; no host changes\)/)
  assert.match(text, /Result: OK/)

  // Proxy mode with credentials: output (including JSON) must redact the URL,
  // and a mismatched exit IP is an explicit failure, not success.
  const proxyState = {
    ...state,
    warp: { enabled: false, mode: 'proxy', proxyAddress: '127.0.0.1:40000' },
    egress: {
      ...store.DEFAULT_EGRESS_CONFIG,
      mode: 'proxy',
      proxyUrl: 'http://bob:super-secret@example-proxy:8080',
      expectedExitIp: '203.0.113.99',
    },
  }
  const failed = networkAudit.auditNetwork({ env, state: proxyState, probe: true })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.ok, false)
  assert.equal(failed.egress.config.proxyUrl, 'http://[redacted]@example-proxy:8080')
  assert.ok(!JSON.stringify(failed).includes('super-secret'))
  assert.ok(!JSON.stringify(failed).includes('bob:'))
  assert.ok(failed.checks.some((c) => c.level === 'fail' && /observed 203\.0\.113\.10, expected 203\.0\.113\.99/.test(c.detail)))
  const failedText = networkAudit.formatNetworkAudit(failed)
  assert.ok(!failedText.includes('super-secret'))
  assert.match(failedText, /Result: FAILED/)

  // NetworkManager is verified from runtime commands (nmcli/systemctl), and a
  // regular file or stale PID file must not count as activation or D-Bus.
  const nmBin = join(dir, 'nm-bin')
  mkdirSync(nmBin, { recursive: true })
  writeExec(join(nmBin, 'nmcli'), ["process.stdout.write('running\\n');"])
  writeExec(join(nmBin, 'systemctl'), ["process.stdout.write('active\\n');"])
  const regularDbus = join(dir, 'not-a-socket')
  writeFileSync(regularDbus, 'regular file')
  const nmEnv = {
    ...env,
    PATH: nmBin,
    WARPKIT_DBUS_SOCKET: regularDbus,
  }
  const backend = networkAudit.detectNetworkBackend(nmEnv)
  assert.equal(backend.preferred, 'networkmanager')
  assert.equal(backend.networkManager.active, true)
  assert.equal(backend.networkManager.status, 'active')
  assert.equal(backend.networkManager.verifiedBy, 'nmcli')
  assert.equal(backend.networkManager.dbusSocket, false, 'regular file is not a D-Bus socket')
  assert.equal(backend.networkManager.nmcli, join(nmBin, 'nmcli'))
  assert.equal(backend.readOnly, true)

  // A stale PID file with no working runtime commands stays unknown.
  const emptyBin = join(dir, 'empty-bin')
  mkdirSync(emptyBin, { recursive: true })
  const stale = networkAudit.detectNetworkBackend({
    ...env,
    PATH: emptyBin,
    WARPKIT_NM_PID_FILE: (() => {
      const p = join(dir, 'stale.pid')
      writeFileSync(p, '123\n')
      return p
    })(),
    WARPKIT_DBUS_SOCKET: join(dir, 'missing.sock'),
  })
  assert.equal(stale.networkManager.active, null)
  assert.equal(stale.networkManager.status, 'unknown')
  assert.equal(stale.preferred, 'iproute2')

  // A hung nmcli is bounded by a timeout and falls back to systemctl.
  const timeoutBin = join(dir, 'timeout-bin')
  mkdirSync(timeoutBin, { recursive: true })
  writeExec(join(timeoutBin, 'nmcli'), ["setTimeout(() => {}, 5000);"])
  writeExec(join(timeoutBin, 'systemctl'), ["process.stdout.write('active\\n');"])
  const started = Date.now()
  const fallback = networkAudit.detectNetworkBackend({ ...env, PATH: timeoutBin })
  assert.ok(Date.now() - started < 4500, 'nmcli query must be bounded by a timeout')
  assert.equal(fallback.networkManager.active, true)
  assert.equal(fallback.networkManager.verifiedBy, 'systemd')
  assert.equal(networkAudit.sanitizeProxyUrl('http://u:p@host:1'), 'http://[redacted]@host:1')
  assert.equal(networkAudit.sanitizeProxyUrl('http://u:p@ss@host:1/path'), 'http://[redacted]@host:1/path')
  assert.equal(networkAudit.sanitizeProxyUrl('user:pass@host:3128'), '[redacted]@host:3128')
  assert.equal(networkAudit.sanitizeProxyUrl('user:p@ss@host:3128/path'), '[redacted]@host:3128/path')
  assert.equal(networkAudit.sanitizeProxyUrl('http://host:1/path@example'), 'http://host:1/path@example')
  assert.equal(networkAudit.sanitizeProxyUrl(''), null)
  assert.equal(
    common.redact('proxy=user:pass@host:3128 url=http://u:p@ss@host:1/x mail=user@example.com'),
    'proxy=[redacted]@host:3128 url=http://[redacted]@host:1/x mail=user@example.com',
  )

  // Proxy env with scheme-less credentials must still be redacted and whitespace ignored.
  const envSummary = networkAudit.proxyEnvironmentSummary({
    HTTPS_PROXY: 'alice:top-secret@proxy.example:8080',
    http_proxy: '   ',
    WARP_KIT_PROXY: 'http://127.0.0.1:40000',
  })
  assert.equal(envSummary.configured, true)
  assert.ok(!JSON.stringify(envSummary).includes('top-secret'))
  assert.ok(!JSON.stringify(envSummary).includes('alice'))
  assert.equal(envSummary.entries.length, 2)
})

test('network backend detects a real D-Bus unix socket', async () => {
  const { createServer } = await import('node:net')
  const sock = join(dir, 'dbus-real.sock')
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(sock, resolve)
  })
  try {
    const backend = networkAudit.detectNetworkBackend({ ...process.env, WARPKIT_DBUS_SOCKET: sock })
    assert.equal(backend.networkManager.dbusSocket, true)
    const missing = networkAudit.detectNetworkBackend({ ...process.env, WARPKIT_DBUS_SOCKET: join(dir, 'absent.sock') })
    assert.equal(missing.networkManager.dbusSocket, false)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('egress verification fails closed for unverified/failed probes and WARP warp=off', () => {
  const interfaces = [
    { name: 'eth0', up: true, addresses: [] },
    { name: 'wg0', up: true, addresses: [] },
  ]
  const routes = [{ family: 'ipv4', gateway: '172.16.0.1', dev: 'eth0' }]
  const goodProbe = { ok: true, ip: '203.0.113.5', warp: 'off', loc: 'US', reason: null }
  const badProbe = { ok: false, ip: null, warp: null, loc: null, reason: 'trace request failed' }

  const direct = { ...store.DEFAULT_EGRESS_CONFIG, mode: 'direct' }
  let res = networkAudit.evaluateEgress({ config: direct, interfaces, routes, probes: { direct: goodProbe } })
  assert.equal(res.status, 'unverified')
  assert.equal(res.verified, false)
  res = networkAudit.evaluateEgress({ config: direct, interfaces, routes, probes: { direct: badProbe } })
  assert.equal(res.status, 'failed')
  assert.equal(res.ok, false)
  assert.equal(res.verified, false)
  // Explicit opt-out without a probe may report config-ok, but never verified.
  res = networkAudit.evaluateEgress({
    config: { ...direct, requireVerification: false },
    interfaces,
    routes,
    probes: null,
  })
  assert.equal(res.status, 'ok')
  assert.equal(res.verified, false)

  const gateway = {
    ...store.DEFAULT_EGRESS_CONFIG,
    mode: 'gateway',
    dedicatedGateway: 'wg0',
    expectedExitIp: null,
  }
  // A present interface is not proof the egress exit is verified, and a failed
  // probe must never be hidden just because expectedExitIp is unset.
  res = networkAudit.evaluateEgress({ config: gateway, interfaces, routes, probes: { direct: badProbe } })
  assert.equal(res.status, 'failed')
  assert.equal(res.ok, false)
  assert.equal(res.verified, false)
  res = networkAudit.evaluateEgress({ config: gateway, interfaces, routes, probes: { direct: goodProbe } })
  assert.equal(res.status, 'unverified')
  assert.equal(res.verified, false)
  res = networkAudit.evaluateEgress({ config: gateway, interfaces, routes, probes: null })
  assert.equal(res.status, 'unverified')
  assert.equal(res.verified, false)

  const gatewayExpected = { ...gateway, expectedExitIp: '203.0.113.5' }
  res = networkAudit.evaluateEgress({
    config: gatewayExpected,
    interfaces,
    routes,
    probes: { direct: goodProbe },
  })
  assert.equal(res.status, 'ok')
  assert.equal(res.verified, true)
  res = networkAudit.evaluateEgress({
    config: gatewayExpected,
    interfaces,
    routes,
    probes: { direct: { ...goodProbe, ip: '203.0.113.9' } },
  })
  assert.equal(res.status, 'failed')
  assert.equal(res.verified, false)
  // The returned config is safe to print/JSON-serialize directly.
  res = networkAudit.evaluateEgress({
    config: { ...store.DEFAULT_EGRESS_CONFIG, mode: 'proxy', proxyUrl: 'http://u:secret@proxy:8080' },
    interfaces,
    routes,
    probes: null,
  })
  assert.equal(res.config.proxyUrl, 'http://[redacted]@proxy:8080')
  assert.ok(!JSON.stringify(res).includes('secret'))

  // A WARP proxy trace that reports warp=off is a failure, not WARP success.
  const tools = makeFakeNetworkTools()
  const resolv = join(dir, 'warp-off-resolv.conf')
  writeFileSync(resolv, 'nameserver 1.1.1.1\n')
  const badCurl = join(dir, 'warp-off-curl')
  writeExec(badCurl, [
    "process.stdout.write('ip=203.0.113.55\\nwarp=off\\nloc=US\\n');",
  ])
  const env = {
    ...process.env,
    PATH: `${tools.bin}:${process.env.PATH || ''}`,
    WARPKIT_IP: tools.ip,
    WARPKIT_CURL: badCurl,
    WARPKIT_RESOLV_CONF: resolv,
    WARPKIT_DBUS_SOCKET: join(dir, 'no-dbus.sock'),
  }
  const state = {
    network: { ...store.DEFAULT_NETWORK_CONFIG },
    egress: { ...store.DEFAULT_EGRESS_CONFIG, requireVerification: false },
    warp: { ...store.DEFAULT_WARP_CONFIG, enabled: true, mode: 'proxy', proxyAddress: '127.0.0.1:40000' },
  }
  const audit = networkAudit.auditNetwork({ env, state, probe: true })
  assert.equal(audit.probes.warp.ok, false)
  assert.equal(audit.status, 'failed')
  assert.equal(audit.ok, false)
  assert.ok(audit.checks.some((c) => c.level === 'fail' && c.label === 'WARP route'))
})

test('warpkit egress, provider, and network CLI commands validate input and redact credentials', async () => {
  const out = []
  const err = []
  const run = async (args, extraEnv = {}) => {
    out.length = 0
    err.length = 0
    const code = await runCli(args, {
      env: { ...process.env, WARP_KIT_STATE_DIR: dir, ...extraEnv },
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    })
    return { code, out: out.join(''), err: err.join('') }
  }

  let res = await run(['egress'])
  assert.equal(res.code, 0, res.err)
  assert.match(res.out, /Egress mode: direct/)
  assert.match(res.out, /Expected exit IP: \(none\)/)

  res = await run([
    'egress', 'set',
    '--mode', 'proxy',
    '--proxy', 'http://bob:secret-pass@example-proxy:8080',
    '--expect-ip', '203.0.113.10',
  ])
  assert.equal(res.code, 0, res.err)
  assert.match(res.out, /Egress mode: proxy/)
  assert.match(res.out, /Proxy URL: http:\/\/\[redacted\]@example-proxy:8080/)
  assert.ok(!res.out.includes('secret-pass'))
  assert.ok(!res.out.includes('bob:'))

  res = await run(['egress', 'set', '--mode', 'bogus'])
  assert.equal(res.code, 2)
  assert.match(res.err, /egress\.mode must be direct, gateway or proxy/)
  res = await run(['egress', 'set', '--mode', 'proxy', '--proxy', 'none'])
  assert.equal(res.code, 2)
  assert.match(res.err, /requires egress\.proxyUrl/)

  res = await run(['provider'])
  assert.equal(res.code, 0, res.err)
  assert.match(res.out, /No active provider cooldowns\./)
  const now = Date.now()
  health.recordProviderFailure({
    provider: 'opencode',
    model: 'deepseek-v4.1-flash-free',
    error: { type: 'provider.free-limit', message: 'Free usage limit reached', headers: { 'retry-after': '120' } },
    now,
  })
  res = await run(['provider'])
  assert.equal(res.code, 0, res.err)
  assert.match(res.out, /opencode:deepseek-v4\.1-flash-free: LIMITED until .*\[quota\/quota_exhausted\]/)
  res = await run(['provider', 'clear', 'opencode:deepseek-v4.1-flash-free'])
  assert.equal(res.code, 0, res.err)
  assert.match(res.out, /Cleared provider cooldown/)
  res = await run(['provider', 'clear', 'all'])
  assert.equal(res.code, 0, res.err)
  assert.match(res.out, /Cleared all recorded provider cooldowns\.|No provider cooldown records to clear\./)
  res = await run(['provider', 'clear', 'all'])
  assert.equal(res.code, 0, res.err)
  assert.match(res.out, /No provider cooldown records to clear\./)

  // network --probe --json with fake network tools and redacted proxy config.
  const tools = makeFakeNetworkTools()
  const resolv = join(dir, 'cli-resolv.conf')
  writeFileSync(resolv, 'nameserver 1.1.1.1\n')
  const netEnv = {
    PATH: `${tools.bin}:${process.env.PATH || ''}`,
    WARPKIT_IP: tools.ip,
    WARPKIT_CURL: tools.curl,
    WARPKIT_RESOLV_CONF: resolv,
    WARPKIT_DBUS_SOCKET: join(dir, 'none.sock'),
    HTTPS_PROXY: 'http://127.0.0.1:40000',
    HTTP_PROXY: 'http://127.0.0.1:40000',
    WARP_KIT_PROXY: 'http://127.0.0.1:40000',
  }
  res = await run(['network', '--probe', '--json'], netEnv)
  assert.equal(res.code, 0, res.err + res.out)
  const audit = JSON.parse(res.out)
  assert.equal(audit.readOnly, true)
  assert.equal(audit.egress.config.mode, 'proxy')
  assert.equal(audit.egress.config.proxyUrl, 'http://[redacted]@example-proxy:8080')
  assert.equal(audit.probes.direct.ok, true)
  assert.equal(audit.probes.egressProxy.ok, true)
  assert.equal(audit.probes.egressProxy.ip, '203.0.113.10')
  assert.equal(audit.status, 'ok')
  assert.ok(!res.out.includes('secret-pass'))
  assert.ok(!res.out.includes('bob:'))

  res = await run(['network', '--json'], netEnv)
  assert.equal(res.code, 0, res.err)
  const noProbe = JSON.parse(res.out)
  assert.equal(noProbe.probes, null)
  assert.ok(!res.out.includes('secret-pass'))

  res = await run(['egress', 'reset'])
  assert.equal(res.code, 0, res.err)
  assert.match(res.out, /Egress mode: direct/)
})

test('private log files refuse symlinks, enforce 0600/0700, and never follow targets', () => {
  const logDir = join(dir, 'xdg-state', 'opencode', 'warpkit-logs')
  const log = join(logDir, 'auto.log')
  const victim = join(dir, 'victim.txt')
  mkdirSync(logDir, { recursive: true, mode: 0o755 })
  writeFileSync(victim, 'keep-me\n')
  chmodSync(victim, 0o644)
  symlinkSync(victim, log)

  assert.throws(() => common.openPrivateAppendLog(log), /ELOOP|symlink|too many/i)
  common.appendLogLine(log, 'secret session data')
  assert.equal(readFileSync(victim, 'utf8'), 'keep-me\n')
  assert.equal(modeOf(victim), 0o644)
  unlinkSync(log)

  writeFileSync(log, 'old\n')
  chmodSync(log, 0o644)
  const fd = common.openPrivateAppendLog(log)
  try {
    writeFileSync(fd, 'new\n')
  } finally {
    closeSync(fd)
  }
  assert.equal(readFileSync(log, 'utf8'), 'old\nnew\n')
  assert.equal(modeOf(log), 0o600)
  assert.equal(modeOf(logDir), 0o700)

  const realDir = join(dir, 'real-dir')
  mkdirSync(realDir, { recursive: true })
  const linkDir = join(dir, 'link-dir')
  symlinkSync(realDir, linkDir)
  assert.throws(() => common.ensurePrivateDir(linkDir), /symlinked private directory/)
  assert.throws(() => common.ensurePrivateDir(victim), /non-directory|symlinked|EEXIST/)
})

test('clearAllProviderHealth preserves corrupt provider-health.json evidence', () => {
  const file = join(dir, 'provider-health.json')
  writeFileSync(file, '{ definitely corrupt provider health')
  assert.equal(health.clearAllProviderHealth(), true)
  assert.equal(existsSync(file), false)
  assert.deepEqual(health.listProviderCooldowns(), [])
  const backups = readdirSync(dir).filter((name) => name.startsWith('provider-health.json.corrupt-'))
  assert.equal(backups.length, 1)
  assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), '{ definitely corrupt provider health')
  assert.equal(modeOf(join(dir, backups[0])), 0o600)
})

test('lock write failure removes the half-created lock and fsyncs the parent directory', () => {
  const lock = join(dir, 'broken.lock')
  const origWrite = fs.writeFileSync
  const origFsync = fs.fsyncSync
  let fsyncCalls = 0
  fs.fsyncSync = (fd) => {
    fsyncCalls++
    return origFsync(fd)
  }
  fs.writeFileSync = (target, data, opts) => {
    if (typeof target === 'number') {
      const err = new Error('simulated ENOSPC')
      err.code = 'ENOSPC'
      throw err
    }
    return origWrite(target, data, opts)
  }
  try {
    assert.throws(() => fsSafe.withFileLock(lock, () => 'never'), /simulated ENOSPC/)
  } finally {
    fs.writeFileSync = origWrite
    fs.fsyncSync = origFsync
  }
  assert.equal(existsSync(lock), false, 'failed lock creation must remove its own lock file')
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.includes('.stale-') || name.includes('.release-')),
    [],
  )
  assert.ok(fsyncCalls >= 1, 'failed lock cleanup must fsync the parent directory')
})

test('atomic writes fsync both the file and its parent directory', () => {
  const file = join(dir, 'durable', 'state.json')
  const origFsync = fs.fsyncSync
  let fsyncCalls = 0
  fs.fsyncSync = (fd) => {
    fsyncCalls++
    return origFsync(fd)
  }
  try {
    fsSafe.atomicWriteFileSync(file, '{"ok":true}')
  } finally {
    fs.fsyncSync = origFsync
  }
  assert.equal(readFileSync(file, 'utf8'), '{"ok":true}')
  assert.ok(fsyncCalls >= 2, 'atomic write must fsync the temp file and its parent directory')
})

test('stale lock reclamation preserves a live replacement and release never removes a foreign lock', () => {
  const lock = join(dir, 'race.lock')
  const staleRaw = JSON.stringify({ pid: 2147483646, token: 'dead', createdAt: 1 })
  writeFileSync(lock, staleRaw)
  const staleStat = lstatSync(lock)
  const staleSnap = {
    exists: true,
    unsafe: false,
    holder: JSON.parse(staleRaw),
    ino: staleStat.ino,
    dev: staleStat.dev,
    mtimeMs: staleStat.mtimeMs,
    raw: staleRaw,
  }

  // A live contender replaces the stale lock between snapshot and reclamation.
  unlinkSync(lock)
  const liveRaw = JSON.stringify({ pid: process.pid, token: 'live-replacement', createdAt: Date.now() })
  writeFileSync(lock, liveRaw)
  assert.equal(fsSafe.reclaimStaleLock(lock, staleSnap, 10), false)
  assert.equal(readFileSync(lock, 'utf8'), liveRaw, 'live replacement must survive')
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.stale-')), [])

  // An unchanged stale lock is removed along with its aside path.
  unlinkSync(lock)
  writeFileSync(lock, staleRaw)
  const freshStat = lstatSync(lock)
  const freshSnap = { ...staleSnap, ino: freshStat.ino, dev: freshStat.dev, mtimeMs: freshStat.mtimeMs }
  assert.equal(fsSafe.reclaimStaleLock(lock, freshSnap, 10), true)
  assert.equal(existsSync(lock), false)
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.stale-')), [])

  // If the lock file is swapped while held, release must not delete the new one.
  const replacementRaw = JSON.stringify({ pid: process.pid, token: 'someone-else', createdAt: Date.now() })
  const result = fsSafe.withFileLock(lock, () => {
    unlinkSync(lock)
    writeFileSync(lock, replacementRaw)
    return 'ok'
  })
  assert.equal(result, 'ok')
  assert.equal(readFileSync(lock, 'utf8'), replacementRaw)
})

test('privileged helper validation rejects missing, user-owned, symlinked, and incomplete helpers', () => {
  const helperDir = join(dir, 'helper')
  mkdirSync(helperDir, { recursive: true })
  const script = join(helperDir, 'warp-linux-cli.mjs')
  writeFileSync(script, '// privileged helper fixture\n')
  chmodSync(script, 0o755)
  const env = {
    ...process.env,
    HOME: join(dir, 'empty-home'),
    TMPDIR: join(dir, 'unrelated-tmp'),
    WARPKIT_HELPER_PATH: script,
  }

  const missing = common.validatePrivilegedHelper(join(helperDir, 'missing.mjs'), env)
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /does not exist/)

  let trust = common.validateInstalledHelper(env)
  assert.equal(trust.ok, false)
  assert.match(trust.reason, /not root-owned|safe non-writable/i)

  const link = join(helperDir, 'link.mjs')
  symlinkSync(script, link)
  trust = common.validateInstalledHelper({ ...env, WARPKIT_HELPER_PATH: link })
  assert.equal(trust.ok, false)
  assert.match(trust.reason, /not root-owned|safe non-writable/i)

  // Simulate an otherwise root-trusted helper directory with one module
  // missing; validation must reject before root execution can import it.
  const origLstat = fs.lstatSync
  const rootFile = (isDirectory = false) => ({
    uid: 0,
    mode: isDirectory ? 0o040755 : 0o100644,
    isFile: () => !isDirectory,
    isDirectory: () => isDirectory,
    isSymbolicLink: () => false,
  })
  const missingModule = 'warp-linux-common.mjs'
  fs.lstatSync = (target) => {
    if (String(target).endsWith(missingModule)) {
      const err = new Error('ENOENT')
      err.code = 'ENOENT'
      throw err
    }
    const isDir = !String(target).endsWith('.mjs') && !String(target).endsWith('node') && !String(target).endsWith('nodejs') &&
      String(target) !== realpathSync(process.execPath)
    return rootFile(isDir)
  }
  try {
    trust = common.validateInstalledHelper(env)
  } finally {
    fs.lstatSync = origLstat
  }
  assert.equal(trust.ok, false)
  assert.match(trust.reason, /module missing|not root-owned/i)
})

function makeRestoreFixture() {
  const base = join(dir, 'restore-fixture')
  const warpStateDir = join(base, 'warp-state')
  const rootDir = join(base, 'warp-root')
  const binDir = join(base, 'bin')
  const home = join(base, 'home')
  const xdgState = join(base, 'xdg-state')
  for (const d of [warpStateDir, join(warpStateDir, 'nested'), rootDir, binDir, home, xdgState]) {
    mkdirSync(d, { recursive: true })
  }
  const svcState = join(base, 'svc-state')
  writeFileSync(svcState, 'active')
  writeExec(join(binDir, 'systemctl'), [
    "const fs = require('fs');",
    'const args = process.argv.slice(2);',
    "if (process.env.FAKE_SYSTEMCTL_LOG) fs.appendFileSync(process.env.FAKE_SYSTEMCTL_LOG, args.join(' ') + '\\n');",
    "const stateFile = process.env.FAKE_SVC_STATE;",
    "const read = () => { try { return fs.readFileSync(stateFile, 'utf8').trim(); } catch (_) { return 'inactive'; } };",
    "const write = (v) => fs.writeFileSync(stateFile, v);",
    "if (args[0] === 'is-active') { const s = read(); process.stdout.write(s + '\\n'); process.exit(s === 'active' ? 0 : 3); }",
    "if (args[0] === 'stop') {",
    "  if (process.env.FAKE_STOP_FAIL === '1') { process.stderr.write('stop failed\\n'); process.exit(1); }",
    "  if (process.env.FAKE_STOP_NOOP !== '1') write('inactive');",
    "  process.stdout.write('ok\\n'); process.exit(0);",
    '}',
    "if (args[0] === 'start') {",
    "  if (process.env.FAKE_START_FAIL === '1') { process.stderr.write('start failed\\n'); process.exit(1); }",
    "  write('active'); process.stdout.write('ok\\n'); process.exit(0);",
    '}',
    'process.exit(0);',
  ])
  const baseEnv = {
    ...process.env,
    HOME: home,
    XDG_STATE_HOME: xdgState,
    WARPKIT_WARP_STATE_DIR: warpStateDir,
    WARPKIT_SYSTEM_ROOT: rootDir,
    WARPKIT_SYSTEMCTL: join(binDir, 'systemctl'),
    PATH: `${binDir}:${process.env.PATH || ''}`,
    FAKE_SVC_STATE: svcState,
    FAKE_SYSTEMCTL_LOG: join(base, 'systemctl.log'),
  }
  const live = {
    'conf.json': 'live-conf\n',
    'warp.db': 'live-db\n',
    'nested/auth.json': 'live-auth\n',
  }
  for (const [rel, content] of Object.entries(live)) writeFileSync(join(warpStateDir, rel), content)
  return { base, warpStateDir, rootDir, backupsDir: join(rootDir, 'backups'), svcState, baseEnv, live }
}

function writeRestoreBackup(fx, name, id, files, opts = {}) {
  const backupDir = join(fx.backupsDir, name)
  mkdirSync(backupDir, { recursive: true })
  const entries = []
  let i = 0
  for (const [rel, content] of Object.entries(files)) {
    const backupName = `file-${i++}.bak`
    writeFileSync(join(backupDir, backupName), content)
    entries.push({
      source: join(fx.warpStateDir, rel),
      backup: backupName,
      sha256: createHash('sha256').update(content).digest('hex'),
    })
  }
  if (opts.tamperHash && entries[0]) entries[0].sha256 = '0'.repeat(64)
  const manifest = {
    version: '1.0-linux',
    id,
    created: new Date().toISOString(),
    status: opts.status || 'completed',
    serviceName: 'warp-svc',
    serviceRunning: opts.serviceRunning !== false,
    files: entries,
  }
  writeFileSync(join(backupDir, 'manifest.json'), opts.badManifestJson ? '{ not json' : JSON.stringify(manifest, null, 2))
  return { backupDir, manifest }
}

function readLiveFiles(fx) {
  const out = {}
  for (const rel of Object.keys(fx.live)) out[rel] = readFileSync(join(fx.warpStateDir, rel), 'utf8')
  return out
}

function listRestoreTempFiles(fx) {
  const found = []
  const walk = (root) => {
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      const full = join(root, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.name.includes('.warpkit-restore-') || ent.name.includes('.warpkit-rollback-')) found.push(full)
    }
  }
  walk(fx.warpStateDir)
  return found
}

test('restore aborts with zero live mutations when stop fails or the service stays active', () => {
  const fx = makeRestoreFixture()
  const newFiles = { 'conf.json': 'new-conf\n', 'warp.db': 'new-db\n', 'nested/auth.json': 'new-auth\n' }
  writeRestoreBackup(fx, '20260101-000000-stop0001', 'stop0001', newFiles)
  const origFast = process.env.WARPKIT_FAST_TIMING
  process.env.WARPKIT_FAST_TIMING = '1'
  try {
    for (const [extra, expected] of [
      [{ FAKE_STOP_FAIL: '1' }, /systemctl stop warp-svc failed|stop failed/],
      [{ FAKE_STOP_NOOP: '1' }, /still active after stop/],
    ]) {
      const res = reset.runRestoreSync({
        restoreId: 'stop0001',
        env: { ...fx.baseEnv, ...extra },
        requireRoot: false,
      })
      assert.equal(res.ok, false, res.text)
      assert.match(res.text, expected)
      assert.deepEqual(readLiveFiles(fx), fx.live, 'stop failure must leave live files byte-for-byte unchanged')
      assert.equal(readFileSync(fx.svcState, 'utf8').trim(), 'active')
      assert.deepEqual(listRestoreTempFiles(fx), [])
    }
  } finally {
    if (origFast === undefined) delete process.env.WARPKIT_FAST_TIMING
    else process.env.WARPKIT_FAST_TIMING = origFast
  }
})

test('restore rolls back byte-for-byte after start failure and a mid-swap rename failure', () => {
  const fx = makeRestoreFixture()
  const newFiles = { 'conf.json': 'new-conf\n', 'warp.db': 'new-db\n', 'nested/auth.json': 'new-auth\n' }
  writeRestoreBackup(fx, '20260101-000000-swap0001', 'swap0001', newFiles)
  const origFast = process.env.WARPKIT_FAST_TIMING
  process.env.WARPKIT_FAST_TIMING = '1'
  try {
    const startFail = reset.runRestoreSync({
      restoreId: 'swap0001',
      env: { ...fx.baseEnv, FAKE_START_FAIL: '1' },
      requireRoot: false,
    })
    assert.equal(startFail.ok, false, startFail.text)
    assert.match(startFail.text, /systemctl start warp-svc failed|files rolled back/)
    assert.deepEqual(readLiveFiles(fx), fx.live)
    assert.equal(readFileSync(fx.svcState, 'utf8').trim(), 'inactive')
    assert.deepEqual(listRestoreTempFiles(fx), [])

    // Reset service to active, then fail the second live swap rename.
    writeFileSync(fx.svcState, 'active')
    const origRename = fs.renameSync
    let swapRenames = 0
    fs.renameSync = (from, to) => {
      if (String(from).includes('.warpkit-restore-') && Object.keys(fx.live).some((rel) => to === join(fx.warpStateDir, rel))) {
        swapRenames++
        if (swapRenames === 2) throw new Error('simulated mid-swap failure')
      }
      return origRename(from, to)
    }
    let midFail
    try {
      midFail = reset.runRestoreSync({ restoreId: 'swap0001', env: fx.baseEnv, requireRoot: false })
    } finally {
      fs.renameSync = origRename
    }
    assert.equal(midFail.ok, false, midFail.text)
    assert.match(midFail.text, /restore swap failed and was rolled back/)
    assert.equal(swapRenames, 2)
    assert.deepEqual(readLiveFiles(fx), fx.live, 'already-swapped files must be rolled back on mid-swap failure')
    assert.deepEqual(listRestoreTempFiles(fx), [])
  } finally {
    if (origFast === undefined) delete process.env.WARPKIT_FAST_TIMING
    else process.env.WARPKIT_FAST_TIMING = origFast
  }
})

test('restore last skips in-progress, malformed, and hash-mismatched newer backups', () => {
  const fx = makeRestoreFixture()
  const good = { 'conf.json': 'good-conf\n', 'warp.db': 'good-db\n', 'nested/auth.json': 'good-auth\n' }
  writeRestoreBackup(fx, '20260101-000000-good1111', 'good1111', good)
  writeRestoreBackup(fx, '20260102-000000-inprog22', 'inprog22', { ...good, 'conf.json': 'partial\n' }, { status: 'in_progress' })
  writeRestoreBackup(fx, '20260103-000000-tamper33', 'tamper33', { ...good, 'conf.json': 'tampered\n' }, { tamperHash: true })
  writeRestoreBackup(fx, '20260104-000000-badjson4', 'badjson4', { ...good, 'conf.json': 'badjson\n' }, { badManifestJson: true })
  const origFast = process.env.WARPKIT_FAST_TIMING
  process.env.WARPKIT_FAST_TIMING = '1'
  try {
    const badHash = reset.runRestoreSync({
      restoreId: 'tamper33',
      env: fx.baseEnv,
      requireRoot: false,
    })
    assert.equal(badHash.ok, false)
    assert.match(badHash.text, /hash mismatch/i)
    assert.deepEqual(readLiveFiles(fx), fx.live)
    assert.equal(existsSync(fx.baseEnv.FAKE_SYSTEMCTL_LOG), false, 'invalid backup must fail before stopping the service')

    const inProgress = reset.runRestoreSync({
      restoreId: 'inprog22',
      env: fx.baseEnv,
      requireRoot: false,
    })
    assert.equal(inProgress.ok, false)
    assert.match(inProgress.text, /status 'in_progress'/)
    assert.deepEqual(readLiveFiles(fx), fx.live)

    const restored = reset.runRestoreSync({ restoreId: 'last', env: fx.baseEnv, requireRoot: false })
    assert.equal(restored.ok, true, restored.text)
    assert.match(restored.text, /Restoring backup good1111/)
    assert.deepEqual(readLiveFiles(fx), good)
    assert.deepEqual(listRestoreTempFiles(fx), [])
  } finally {
    if (origFast === undefined) delete process.env.WARPKIT_FAST_TIMING
    else process.env.WARPKIT_FAST_TIMING = origFast
  }
})
