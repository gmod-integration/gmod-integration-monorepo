import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { redis } = await vi.hoisted(async () => {
  const { default: Redis } = await import('ioredis-mock')
  return { redis: new Redis() }
})
vi.mock('../src/index.js', () => ({ default: redis }))
const {
  SERVER_GUARD_BAN_CHANNEL,
  SERVER_SIGNAL_LIMITS,
  SERVER_BAN_DURATIONS_SEC,
  STRIKE_WINDOW_SEC,
  OUTBOUND_MAX_PER_WINDOW,
  MAX_IDENTICAL_COMMANDS,
  banRetryAfterSeconds,
  getServerBan,
  guardOutboundCommand,
  recordServerSignals,
  serverSignalsFor,
} = await import('../src/serverGuard.js')

const now = Date.UTC(2026, 11, 21, 10, 31, 0)
const editSetting = (value: string) => ({ method: 'wsEditSetting', setting: 'ig_maintenance', value })

beforeEach(async () => {
  await redis.flushall()
})
afterEach(() => {
  vi.restoreAllMocks()
})
afterAll(() => redis.disconnect())

/** Pushes one signal just past its limit inside a single window. */
async function cross(serverID: string, signal: 'request' | 'config_push' | 'connection', at = now) {
  let last
  for (let i = 0; i <= SERVER_SIGNAL_LIMITS[signal].max; i++) last = await recordServerSignals(serverID, [signal], at)
  return last!
}

function stubPipeline(result: unknown) {
  const pipeline: any = { exec: vi.fn().mockResolvedValue(result) }
  for (const command of ['get', 'incr', 'expire']) pipeline[command] = vi.fn(() => pipeline)
  vi.spyOn(redis, 'multi').mockReturnValue(pipeline)
}

describe('inbound server signals', () => {
  it('stays quiet while a server behaves normally', async () => {
    for (let i = 0; i < 10; i++)
      expect(await recordServerSignals('s1', ['request', 'config_push', 'connection'], now)).toEqual({
        ban: null,
        issued: false,
      })
    expect(await redis.get('ws:guard:s1:strikes')).toBeNull()
  })

  it('costs one strike when a window first exceeds its limit, not one per extra request', async () => {
    await cross('s1', 'config_push')
    for (let i = 0; i < 50; i++) await recordServerSignals('s1', ['config_push'], now)
    expect(await redis.get('ws:guard:s1:strikes')).toBe('1')
    expect(await redis.ttl('ws:guard:s1:strikes')).toBe(STRIKE_WINDOW_SEC)
  })

  it('bans after three crossed windows (the 2026-12-21 config ping-pong) and publishes it once', async () => {
    const publish = vi.spyOn(redis, 'publish')
    await cross('s1', 'config_push', now)
    await cross('s1', 'config_push', now + 60_000)
    const outcome = await cross('s1', 'config_push', now + 120_000)
    const ban = { reason: 'config_push', level: 1, until: now + 120_000 + SERVER_BAN_DURATIONS_SEC[0]! * 1000 }
    expect(outcome).toEqual({ ban, issued: true })
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      SERVER_GUARD_BAN_CHANNEL,
      JSON.stringify({ serverID: 's1', ...ban }),
    )
    expect(await getServerBan('s1')).toEqual(ban)
    expect(await redis.pttl('ws:guard:s1:ban')).toBeGreaterThan(SERVER_BAN_DURATIONS_SEC[0]! * 1000 - 1000)
    expect(await redis.get('ws:guard:s1:strikes')).toBeNull()
    // While banned, further signals only report the ban.
    expect(await recordServerSignals('s1', ['config_push'], now + 130_000)).toEqual({ ban, issued: false })
  })

  it('treats a gateway rate-limit cut as a violation on every report', async () => {
    expect((await recordServerSignals('s1', ['rate_limited'], now)).ban).toBeNull()
    const outcome = await recordServerSignals('s1', ['rate_limited'], now)
    expect(outcome).toMatchObject({ issued: true, ban: { reason: 'rate_limited', level: 1 } })
  })

  it('names every signal that crossed in the deciding call', async () => {
    await redis.set('ws:guard:s1:strikes', '1')
    for (let i = 0; i < SERVER_SIGNAL_LIMITS.config_push.max; i++)
      await recordServerSignals('s1', ['config_push', 'connection'], now)
    for (let i = SERVER_SIGNAL_LIMITS.config_push.max; i < SERVER_SIGNAL_LIMITS.connection.max; i++)
      await recordServerSignals('s1', ['connection'], now)
    // config_push crosses on this call (21st) and connection crosses too (31st).
    expect(await recordServerSignals('s1', ['config_push', 'connection'], now)).toMatchObject({
      issued: true,
      ban: { reason: 'config_push,connection' },
    })
  })

  it('escalates repeat offenders and caps at the longest duration', async () => {
    const levels = SERVER_BAN_DURATIONS_SEC.length + 1
    for (let level = 1; level <= levels; level++) {
      await redis.del('ws:guard:s1:ban')
      await recordServerSignals('s1', ['rate_limited'], now)
      const { ban } = await recordServerSignals('s1', ['rate_limited'], now)
      const duration = SERVER_BAN_DURATIONS_SEC[Math.min(level, SERVER_BAN_DURATIONS_SEC.length) - 1]!
      expect(ban).toEqual({ reason: 'rate_limited', level, until: now + duration * 1000 })
    }
  })

  it('keeps the ban another replica issued first instead of escalating twice', async () => {
    const existing = { reason: 'request', level: 1, until: now + 1000 }
    const set = redis.set.bind(redis)
    // The other replica wins the race between our ban check and our NX write.
    vi.spyOn(redis, 'set').mockImplementationOnce(async (...args: any[]) => {
      await set('ws:guard:s1:ban', JSON.stringify(existing))
      return set(...(args as [string, string]))
    })
    await recordServerSignals('s1', ['rate_limited'], now)
    expect(await recordServerSignals('s1', ['rate_limited'], now)).toEqual({ ban: existing, issued: false })
    expect(await redis.get('ws:guard:s1:bans')).toBeNull()
  })

  it('ignores an aborted pipeline', async () => {
    stubPipeline(null)
    expect(await recordServerSignals('s1', ['rate_limited'], now)).toEqual({ ban: null, issued: false })
  })

  it('does not share counters between servers', async () => {
    await recordServerSignals('s1', ['rate_limited'], now)
    expect((await recordServerSignals('s2', ['rate_limited'], now)).ban).toBeNull()
  })
})

describe('request classification', () => {
  it.each([
    ['POST', '/servers/s1/config', ['request', 'config_push']],
    ['POST', '/servers/s1/config?x=1', ['request', 'config_push']],
    ['POST', '/v3/servers/s1/config', ['request', 'config_push']],
    ['GET', '/servers/s1/config', ['request']],
    ['POST', '/servers/s1/configuration', ['request']],
    ['POST', '/servers/s1/logs', ['request']],
  ])('%s %s', (method, endpoint, signals) => {
    expect(serverSignalsFor(method, endpoint)).toEqual(signals)
  })
})

describe('stored bans', () => {
  it.each([
    ['missing', null],
    ['not JSON', '{'],
    ['null', 'null'],
    ['without until', JSON.stringify({ reason: 'x', level: 1 })],
    ['without level', JSON.stringify({ reason: 'x', until: 1 })],
    ['without reason', JSON.stringify({ level: 1, until: 1 })],
  ])('reads a %s value as no ban', async (_label, raw) => {
    if (raw !== null) await redis.set('ws:guard:s1:ban', raw)
    expect(await getServerBan('s1')).toBeNull()
  })

  it('reports at least one second to wait', () => {
    expect(banRetryAfterSeconds({ reason: 'x', level: 1, until: now + 1500 }, now)).toBe(2)
    expect(banRetryAfterSeconds({ reason: 'x', level: 1, until: now - 5000 }, now)).toBe(1)
    expect(banRetryAfterSeconds({ reason: 'x', level: 1, until: Date.now() + 10_000 })).toBeGreaterThan(0)
  })
})

describe('outbound commands', () => {
  it('lets distinct and non-idempotent commands through', async () => {
    for (let i = 0; i < 10; i++) {
      expect(await guardOutboundCommand('s1', { method: 'wsPlayerSay', text: 'gg' }, now)).toEqual({
        verdict: 'allowed',
        firstDrop: false,
      })
      expect((await guardOutboundCommand('s1', editSetting(String(i)), now)).verdict).toBe('allowed')
    }
    expect((await guardOutboundCommand('s1', null, now)).verdict).toBe('allowed')
    expect((await guardOutboundCommand('s1', { method: 'wsEditSetting', setting: 1 }, now)).verdict).toBe('allowed')
  })

  it('drops an identical setting after a few repeats and logs only the first drop', async () => {
    for (let i = 0; i < MAX_IDENTICAL_COMMANDS; i++)
      expect((await guardOutboundCommand('s1', editSetting('false'), now)).verdict).toBe('allowed')
    expect(await guardOutboundCommand('s1', editSetting('false'), now)).toEqual({
      verdict: 'duplicate',
      firstDrop: true,
    })
    expect(await guardOutboundCommand('s1', editSetting('false'), now)).toEqual({
      verdict: 'duplicate',
      firstDrop: false,
    })
    // Another value for the same setting is a real change and resets the streak.
    expect((await guardOutboundCommand('s1', editSetting('true'), now)).verdict).toBe('allowed')
    // Another setting has its own streak.
    expect(
      (await guardOutboundCommand('s1', { method: 'wsEditSetting', setting: 'ig_debug', value: 'false' }, now)).verdict,
    ).toBe('allowed')
  })

  it('applies the identical-command limit to player access refreshes', async () => {
    const refresh = { method: 'wsRefreshPlayerAccess' }
    for (let i = 0; i < MAX_IDENTICAL_COMMANDS; i++) await guardOutboundCommand('s1', refresh, now)
    expect((await guardOutboundCommand('s1', refresh, now)).verdict).toBe('duplicate')
  })

  it('trips the flood breaker past the per-window cap', async () => {
    await redis.set(`ws:guard:s1:out:${Math.floor(now / 60_000)}`, String(OUTBOUND_MAX_PER_WINDOW - 1))
    expect((await guardOutboundCommand('s1', { method: 'wsPlayerSay' }, now)).verdict).toBe('allowed')
    expect(await guardOutboundCommand('s1', { method: 'wsPlayerSay' }, now)).toEqual({
      verdict: 'flood',
      firstDrop: true,
    })
    expect(await guardOutboundCommand('s1', { method: 'wsPlayerSay' }, now)).toEqual({
      verdict: 'flood',
      firstDrop: false,
    })
    // The next window starts fresh.
    expect((await guardOutboundCommand('s1', { method: 'wsPlayerSay' }, now + 60_000)).verdict).toBe('allowed')
  })

  it('sends nothing to a banned server', async () => {
    await redis.set('ws:guard:s1:ban', JSON.stringify({ reason: 'request', level: 1, until: now + 1000 }))
    expect(await guardOutboundCommand('s1', { method: 'wsPlayerSay' }, now)).toEqual({
      verdict: 'banned',
      firstDrop: false,
    })
  })

  it('fails open on an aborted pipeline', async () => {
    stubPipeline(null)
    expect((await guardOutboundCommand('s1', { method: 'wsPlayerSay' })).verdict).toBe('allowed')
  })
})
