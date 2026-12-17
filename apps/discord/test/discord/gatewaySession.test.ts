import { beforeEach, describe, expect, it, vi } from 'vitest'

const gmLogMock = vi.fn()
vi.mock('@gmod/shared/logger.js', () => ({ gmLog: gmLogMock }))

const { preflightBotToken, sessionReserve, DiscordTokenError, DiscordSessionBudgetError } =
  await import('../../src/discord/gatewaySession.js')

const MEMBERS = 1 << 14
const MESSAGE_CONTENT = 1 << 18
const MEMBERS_LIMITED = 1 << 15
const MESSAGE_CONTENT_LIMITED = 1 << 19

type Reply = { status: number; body?: unknown; raw?: string } | Error

function json(status: number, body: unknown = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** fetch mock answering /applications/@me and successive /gateway/bot calls from queues. */
function discord(app: Reply, ...gateway: Reply[]) {
  return vi.fn(async (url: string | URL | Request) => {
    const reply = String(url).endsWith('/applications/@me') ? app : gateway.shift()
    if (!reply) throw new Error(`unexpected call ${String(url)}`)
    if (reply instanceof Error) throw reply
    if (reply.raw !== undefined) return new Response(reply.raw, { status: reply.status })
    return json(reply.status, reply.body)
  })
}

const appOk: Reply = { status: 200, body: { flags: MEMBERS | MESSAGE_CONTENT } }
const budget = (remaining: number, reset_after = 3_600_000, total = 1000): Reply => ({
  status: 200,
  body: { session_start_limit: { total, remaining, reset_after, max_concurrency: 1 } },
})

describe('discord/gatewaySession preflightBotToken', () => {
  const sleep = vi.fn(async (_ms: number) => {})

  beforeEach(() => {
    gmLogMock.mockClear()
    sleep.mockClear()
  })

  it('keeps 5% of the daily budget in reserve, at least 5 sessions', () => {
    expect(sessionReserve(1000)).toBe(50)
    expect(sessionReserve(2000)).toBe(100)
    expect(sessionReserve(10)).toBe(5)
  })

  it('accepts a valid token with enough sessions left, using only REST calls', async () => {
    const fetchImpl = discord(appOk, budget(900))
    await expect(preflightBotToken('tok', 'main', { fetchImpl, sleep })).resolves.toBeUndefined()

    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      'https://discord.com/api/v10/applications/@me',
      'https://discord.com/api/v10/gateway/bot',
    ])
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ headers: { Authorization: 'Bot tok' } })
    expect(sleep).not.toHaveBeenCalled()
  })

  it('rejects an invalid token', async () => {
    const fetchImpl = discord({ status: 401 })
    await expect(preflightBotToken('bad', 'g1', { fetchImpl, sleep })).rejects.toBeInstanceOf(DiscordTokenError)
  })

  it('names the privileged intents missing in the Developer Portal', async () => {
    const fetchImpl = discord({ status: 200, body: { flags: 0 } })
    await expect(preflightBotToken('tok', 'g1', { fetchImpl, sleep })).rejects.toThrow(
      /Missing privileged intents.*Server Members, Message Content/,
    )
  })

  it('accepts the "limited" variants of the privileged intent flags (bots in < 100 guilds)', async () => {
    const fetchImpl = discord({ status: 200, body: { flags: MEMBERS_LIMITED | MESSAGE_CONTENT_LIMITED } }, budget(900))
    await expect(preflightBotToken('tok', 'g1', { fetchImpl, sleep })).resolves.toBeUndefined()
  })

  it('refuses to log a guild bot in when only the reserve is left', async () => {
    const fetchImpl = discord(appOk, budget(50, 1234))
    const error = await preflightBotToken('tok', 'g1', { fetchImpl, sleep }).catch((e) => e)

    expect(error).toBeInstanceOf(DiscordSessionBudgetError)
    expect(error.resetAfterMs).toBe(1234)
    expect(error.message).toMatch(/Only 50\/1000 Gateway session starts left/)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('makes the main bot wait for the reset instead of spending the reserve, then logs in', async () => {
    const fetchImpl = discord(appOk, budget(0, 60_000), budget(1000))
    await expect(preflightBotToken('tok', 'main', { fetchImpl, sleep, waitForBudget: true })).resolves.toBeUndefined()

    expect(sleep).toHaveBeenCalledExactlyOnceWith(65_000)
    expect(gmLogMock).toHaveBeenCalledWith('discord', expect.stringMatching(/not logging in until Discord resets/))
    expect(gmLogMock).toHaveBeenCalledWith('discord', '[main] Gateway sessions remaining: 1000/1000')
  })

  it('waits out a REST rate limit and reads the budget again', async () => {
    const fetchImpl = discord(appOk, { status: 429, body: { retry_after: 1.5 } }, budget(900))
    await expect(preflightBotToken('tok', 'main', { fetchImpl, sleep })).resolves.toBeUndefined()
    expect(sleep).toHaveBeenCalledExactlyOnceWith(1500)
  })

  it('fails open when Discord REST is unreachable, so the login reports the real problem', async () => {
    const fetchImpl = discord(new Error('network down'), new Error('network down'))
    await expect(preflightBotToken('tok', 'main', { fetchImpl, sleep })).resolves.toBeUndefined()
    expect(gmLogMock).toHaveBeenCalledWith('warning', expect.stringMatching(/logging in anyway/))
  })
  it('treats an unreadable application body as no privileged intents', async () => {
    const fetchImpl = discord({ status: 200, raw: 'not json' })
    await expect(preflightBotToken('tok', 'g1', { fetchImpl, sleep })).rejects.toBeInstanceOf(DiscordTokenError)
  })

  it('waits 5s on a rate limit without a readable retry_after', async () => {
    const fetchImpl = discord(appOk, { status: 429, raw: 'slow down' }, budget(900))
    await expect(preflightBotToken('tok', 'main', { fetchImpl, sleep })).resolves.toBeUndefined()
    expect(sleep).toHaveBeenCalledExactlyOnceWith(5000)
  })

  it('logs in when /gateway/bot answers without a readable session budget', async () => {
    const noLimit = discord(appOk, { status: 200, body: {} })
    await expect(preflightBotToken('tok', 'main', { fetchImpl: noLimit, sleep })).resolves.toBeUndefined()
    const unreadable = discord(appOk, { status: 200, raw: 'not json' })
    await expect(preflightBotToken('tok', 'main', { fetchImpl: unreadable, sleep })).resolves.toBeUndefined()
  })

  it('uses a real timer to wait for the reset when no sleep is injected', async () => {
    vi.useFakeTimers()
    try {
      const fetchImpl = discord(appOk, budget(1, 1_000), budget(1000))
      const done = preflightBotToken('tok', 'main', { fetchImpl, waitForBudget: true })
      await vi.advanceTimersByTimeAsync(6_000)
      await expect(done).resolves.toBeUndefined()
      expect(fetchImpl).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })
})
