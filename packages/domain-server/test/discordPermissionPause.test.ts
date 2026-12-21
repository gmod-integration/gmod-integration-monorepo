import { beforeEach, describe, expect, it, vi } from 'vitest'

const store = new Map<string, string>()
const redisMock = {
  get: vi.fn(async (key: string) => store.get(key) ?? null),
  set: vi.fn(async (key: string, value: string) => {
    store.set(key, value)
    return 'OK'
  }),
  del: vi.fn(async (key: string) => Number(store.delete(key))),
}
vi.mock('@gmod/infra-redis', () => ({ default: redisMock }))

const {
  PERMISSION_RECHECK_HOURS,
  cachedPermissionFingerprint,
  clearPermissionPause,
  isDiscordPermissionError,
  permissionPauseState,
  recordPermissionDenied,
} = await import('../src/discordPermissionPause.js')

const HOUR = 60 * 60 * 1000
const AT = Date.UTC(2026, 11, 21, 12)
const KEY = 'discord:permission-pause:status:s1:c1:m1'

beforeEach(() => {
  store.clear()
  redisMock.get.mockClear()
  redisMock.set.mockClear()
  redisMock.del.mockClear()
})

describe('isDiscordPermissionError', () => {
  it('matches Missing Access and Missing Permissions only', () => {
    expect(isDiscordPermissionError({ code: 50001 })).toBe(true)
    expect(isDiscordPermissionError(Object.assign(new Error('Missing Permissions'), { code: 50013 }))).toBe(true)
    for (const error of [{ code: 10008 }, { code: '50013' }, new Error('x'), null, undefined, 'Missing Permissions'])
      expect(isDiscordPermissionError(error)).toBe(false)
  })
})

describe('cachedPermissionFingerprint', () => {
  it('reads the bot permissions in the channel from the gateway cache', () => {
    const me = { id: 'bot' }
    const permissionsFor = vi.fn(() => ({ bitfield: 3072n }))
    const guild = {
      channels: { cache: new Map([['c1', { permissionsFor }]]) },
      members: { me },
    }
    expect(cachedPermissionFingerprint(guild as never, 'c1')).toBe('3072')
    expect(permissionsFor).toHaveBeenCalledWith(me)
  })

  it('is unknown when the channel or the bot member is not cached', () => {
    const permissionsFor = vi.fn()
    expect(cachedPermissionFingerprint({ channels: { cache: new Map() }, members: { me: {} } } as never, 'c1')).toBe(
      'unknown',
    )
    expect(
      cachedPermissionFingerprint(
        { channels: { cache: new Map([['c1', { permissionsFor }]]) }, members: { me: null } } as never,
        'c1',
      ),
    ).toBe('unknown')
    expect(permissionsFor).not.toHaveBeenCalled()
  })

  it('is unknown instead of failing the edit when the cache cannot answer', () => {
    // A thread whose parent channel is not cached.
    const orphanThread = { permissionsFor: vi.fn(() => null) }
    const broken = {
      permissionsFor: vi.fn(() => {
        throw new Error('not resolvable')
      }),
    }
    for (const channel of [orphanThread, broken]) {
      const guild = { channels: { cache: new Map([['c1', channel]]) }, members: { me: { id: 'bot' } } }
      expect(cachedPermissionFingerprint(guild as never, 'c1')).toBe('unknown')
    }
  })
})

describe('permission pause', () => {
  it('is clear until Discord denies the call', async () => {
    await expect(permissionPauseState('status:s1:c1:m1', '3072', AT)).resolves.toBe('clear')
  })

  it('holds while the permissions stay the same, and lets one retry through when they change', async () => {
    await expect(recordPermissionDenied('status:s1:c1:m1', '3072', AT)).resolves.toEqual(new Date(AT + HOUR))
    expect(redisMock.set).toHaveBeenCalledWith(KEY, expect.any(String), 'EX', 7 * 24 * 60 * 60)
    await expect(permissionPauseState('status:s1:c1:m1', '3072', AT + HOUR - 1)).resolves.toBe('paused')
    await expect(permissionPauseState('status:s1:c1:m1', '19456', AT + 1)).resolves.toBe('retry')
    // Other messages are not affected.
    await expect(permissionPauseState('status:s2:c1:m2', '3072', AT + 1)).resolves.toBe('clear')
  })

  it('re-checks unchanged permissions after 1 hour, then 6, then every 24 hours', async () => {
    expect(PERMISSION_RECHECK_HOURS).toEqual([1, 6, 24])
    let at = AT
    for (const hours of [1, 6, 24, 24]) {
      const recheck = await recordPermissionDenied('status:s1:c1:m1', '3072', at)
      expect(recheck).toEqual(new Date(at + hours * HOUR))
      await expect(permissionPauseState('status:s1:c1:m1', '3072', at + hours * HOUR - 1)).resolves.toBe('paused')
      await expect(permissionPauseState('status:s1:c1:m1', '3072', at + hours * HOUR)).resolves.toBe('retry')
      at += hours * HOUR
    }
  })

  it('starts the re-check schedule again when the changed permissions are still denied', async () => {
    await recordPermissionDenied('status:s1:c1:m1', '3072', AT)
    await recordPermissionDenied('status:s1:c1:m1', '3072', AT + HOUR)
    await expect(recordPermissionDenied('status:s1:c1:m1', '19456', AT + 2 * HOUR)).resolves.toEqual(
      new Date(AT + 3 * HOUR),
    )
    expect(JSON.parse(store.get(KEY)!)).toEqual({ fingerprint: '19456', deniedAt: AT + 2 * HOUR, denials: 1 })
  })

  it('is lifted once the call succeeds', async () => {
    await recordPermissionDenied('status:s1:c1:m1', '3072', AT)
    await clearPermissionPause('status:s1:c1:m1')
    expect(redisMock.del).toHaveBeenCalledWith(KEY)
    await expect(permissionPauseState('status:s1:c1:m1', '3072', AT + 1)).resolves.toBe('clear')
  })

  it('ignores a malformed record instead of pausing on it', async () => {
    for (const raw of [
      'not json',
      'null',
      '"text"',
      JSON.stringify({ fingerprint: 3072, deniedAt: AT, denials: 1 }),
      JSON.stringify({ fingerprint: '3072', deniedAt: 'yesterday', denials: 1 }),
      JSON.stringify({ fingerprint: '3072', deniedAt: AT, denials: 0 }),
      JSON.stringify({ fingerprint: '3072', deniedAt: AT, denials: 1.5 }),
    ]) {
      store.set(KEY, raw)
      await expect(permissionPauseState('status:s1:c1:m1', '3072', AT + 1)).resolves.toBe('clear')
      // A new denial replaces it with a valid first record.
      await recordPermissionDenied('status:s1:c1:m1', '3072', AT)
      expect(JSON.parse(store.get(KEY)!)).toEqual({ fingerprint: '3072', deniedAt: AT, denials: 1 })
    }
  })

  it('fails open when Redis is unavailable', async () => {
    const down = new Error('redis down')
    redisMock.get.mockRejectedValueOnce(down)
    await expect(permissionPauseState('status:s1:c1:m1', '3072', AT)).resolves.toBe('clear')
    redisMock.get.mockRejectedValueOnce(down)
    await expect(recordPermissionDenied('status:s1:c1:m1', '3072', AT)).resolves.toBeNull()
    redisMock.set.mockRejectedValueOnce(down)
    await expect(recordPermissionDenied('status:s1:c1:m1', '3072', AT)).resolves.toBeNull()
    redisMock.del.mockRejectedValueOnce(down)
    await expect(clearPermissionPause('status:s1:c1:m1')).resolves.toBeUndefined()
  })

  it('uses the current time by default', async () => {
    vi.useFakeTimers({ now: AT })
    try {
      await expect(recordPermissionDenied('status:s1:c1:m1', '3072')).resolves.toEqual(new Date(AT + HOUR))
      await expect(permissionPauseState('status:s1:c1:m1', '3072')).resolves.toBe('paused')
    } finally {
      vi.useRealTimers()
    }
  })
})
