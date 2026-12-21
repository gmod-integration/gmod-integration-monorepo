import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const redisMock = { get: vi.fn(), set: vi.fn(), del: vi.fn() }
vi.mock('@gmod/infra-redis', () => ({ default: redisMock }))

const statusRoutineMock = vi.fn()
vi.mock('@gmod/domain-server/Server.js', () => ({ statusRoutine: statusRoutineMock }))

const givePremiumRoleOfMainGuildMock = vi.fn()
vi.mock('@gmod/domain-guild/discordModels.js', () => ({ givePremiumRoleOfMainGuild: givePremiumRoleOfMainGuildMock }))

const enqueueMainClientSetPresenceMock = vi.fn()
vi.mock('@gmod/infra-bullmq/discordQueueAdapters.js', () => ({
  enqueueMainClientSetPresence: enqueueMainClientSetPresenceMock,
}))

vi.mock('../../../src/utils/tools.js', () => ({ lastGmodIntegrationTag: 'v1.2.3' }))

const prismaMock: any = {
  users: { count: vi.fn() },
  gm_guild: { aggregate: vi.fn(), count: vi.fn() },
  gm_server: { count: vi.fn() },
  gm_user: { count: vi.fn() },
  gm_user_steam: { count: vi.fn() },
}
vi.mock('@gmod/infra-prisma', () => ({ default: prismaMock }))

const { getStats, routineUpdateStatus, routineServerStatusRefresh, routinePremiumRoleOfMainGuild } =
  await import('../../../src/models/v3/mainModels.js')

function resetAllMocks() {
  redisMock.get.mockReset()
  redisMock.set.mockReset()
  redisMock.del.mockReset()
  statusRoutineMock.mockReset()
  givePremiumRoleOfMainGuildMock.mockReset()
  enqueueMainClientSetPresenceMock.mockReset()
  for (const table of Object.values(prismaMock)) {
    for (const fn of Object.values(table as Record<string, any>)) {
      ;(fn as ReturnType<typeof vi.fn>).mockReset()
    }
  }
}

describe('mainModels', () => {
  beforeEach(() => {
    resetAllMocks()
    prismaMock.gm_user.count.mockResolvedValue(0)
    prismaMock.gm_user_steam.count.mockResolvedValue(0)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  describe('getStats', () => {
    it('returns the cached stats from redis when present', async () => {
      redisMock.get.mockResolvedValueOnce(
        JSON.stringify({ user: 1, guild: 2, server: 3, verifyUser: 4, totalUsers: 5 }),
      )
      await expect(getStats()).resolves.toEqual({ user: 1, guild: 2, server: 3, verifyUser: 4, totalUsers: 5 })
      expect(redisMock.get).toHaveBeenCalledWith('stats:v3')
      expect(prismaMock.users.count).not.toHaveBeenCalled()
      expect(prismaMock.gm_user.count).not.toHaveBeenCalled()
      expect(prismaMock.gm_user_steam.count).not.toHaveBeenCalled()
    })

    it('computes, caches, and returns fresh stats when not cached', async () => {
      redisMock.get.mockResolvedValueOnce(null)
      prismaMock.users.count.mockResolvedValueOnce(10)
      prismaMock.gm_guild.aggregate.mockResolvedValueOnce({ _sum: { member: 100 } })
      prismaMock.gm_guild.count.mockResolvedValueOnce(5)
      prismaMock.gm_server.count.mockResolvedValueOnce(8)
      prismaMock.gm_user.count.mockResolvedValueOnce(3).mockResolvedValueOnce(17)
      prismaMock.gm_user_steam.count.mockResolvedValueOnce(25)

      const stats = await getStats()

      expect(stats).toEqual({ verifyUser: 3, user: 110, totalUsers: 42, guild: 5, server: 8 })
      expect(prismaMock.gm_user.count).toHaveBeenNthCalledWith(2)
      expect(prismaMock.gm_user_steam.count).toHaveBeenCalledExactlyOnceWith()
      expect(redisMock.set).toHaveBeenCalledWith('stats:v3', JSON.stringify(stats), 'EX', 120)
    })

    it('preserves the linked account count and bypasses cached payloads without registered-account totals', async () => {
      redisMock.get.mockImplementation(async (key) =>
        key === 'stats' || key === 'stats:v2' ? JSON.stringify({ verifyUser: 2, user: 0, guild: 1, server: 1 }) : null,
      )
      prismaMock.users.count.mockResolvedValueOnce(0)
      prismaMock.gm_guild.aggregate.mockResolvedValueOnce({ _sum: { member: 0 } })
      prismaMock.gm_guild.count.mockResolvedValueOnce(1)
      prismaMock.gm_server.count.mockResolvedValueOnce(1)
      prismaMock.gm_user.count.mockResolvedValueOnce(1)

      const stats = await getStats()

      expect(prismaMock.gm_user.count).toHaveBeenCalledWith({
        where: { AND: [{ steam: { not: null } }, { steam: { not: '' } }] },
      })
      expect(stats).toEqual({ verifyUser: 1, user: 0, totalUsers: 0, guild: 1, server: 1 })
      expect(redisMock.get).toHaveBeenCalledExactlyOnceWith('stats:v3')
      expect(redisMock.set).toHaveBeenCalledWith('stats:v3', JSON.stringify(stats), 'EX', 120)
    })

    it('defaults the aggregated member sum to 0 when null', async () => {
      redisMock.get.mockResolvedValueOnce(null)
      prismaMock.users.count.mockResolvedValueOnce(10)
      prismaMock.gm_guild.aggregate.mockResolvedValueOnce({ _sum: { member: null } })
      prismaMock.gm_guild.count.mockResolvedValueOnce(5)
      prismaMock.gm_server.count.mockResolvedValueOnce(8)
      prismaMock.gm_user.count.mockResolvedValueOnce(3)

      const stats = await getStats()

      expect(stats.user).toBe(10)
    })
  })

  describe('routineUpdateStatus', () => {
    it('cycles through each status entry (user, guild, server, version) on successive interval ticks', async () => {
      vi.useFakeTimers()
      redisMock.get.mockResolvedValue(null)
      prismaMock.users.count.mockResolvedValue(10)
      prismaMock.gm_guild.aggregate.mockResolvedValue({ _sum: { member: 100 } })
      prismaMock.gm_guild.count.mockResolvedValue(5)
      prismaMock.gm_server.count.mockResolvedValue(8)
      prismaMock.gm_user.count.mockResolvedValue(3)
      prismaMock.gm_user_steam.count.mockResolvedValue(39)

      await routineUpdateStatus()
      // Community members (100) plus users rows (10), not registered accounts (3 + 39).
      expect(enqueueMainClientSetPresenceMock).toHaveBeenNthCalledWith(1, '110 users', 3)

      await vi.advanceTimersByTimeAsync(30000)
      expect(enqueueMainClientSetPresenceMock).toHaveBeenNthCalledWith(2, '5 guilds', 3)

      await vi.advanceTimersByTimeAsync(30000)
      expect(enqueueMainClientSetPresenceMock).toHaveBeenNthCalledWith(3, '8 servers', 3)

      await vi.advanceTimersByTimeAsync(30000)
      expect(enqueueMainClientSetPresenceMock).toHaveBeenNthCalledWith(4, 'v1.2.3', 3)

      await vi.advanceTimersByTimeAsync(30000)
      expect(enqueueMainClientSetPresenceMock).toHaveBeenNthCalledWith(5, '110 users', 3)
    })

    it('logs a failed startup update instead of throwing (a crash loop burns Discord Gateway sessions)', async () => {
      vi.useFakeTimers()
      redisMock.get.mockResolvedValue(null)
      prismaMock.users.count.mockResolvedValue(10)
      prismaMock.gm_guild.aggregate.mockResolvedValue({ _sum: { member: 100 } })
      prismaMock.gm_guild.count.mockResolvedValue(5)
      prismaMock.gm_server.count.mockResolvedValue(8)
      prismaMock.gm_user.count.mockResolvedValue(3)
      const failure = new Error('OOM command not allowed when used memory > maxmemory')
      enqueueMainClientSetPresenceMock.mockRejectedValueOnce(failure).mockResolvedValue(undefined)
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      await expect(routineUpdateStatus()).resolves.toBeUndefined()
      expect(errorSpy).toHaveBeenCalledWith('Error updating bot status:', failure)

      // The interval keeps going after the failure.
      await vi.advanceTimersByTimeAsync(30000)
      expect(enqueueMainClientSetPresenceMock).toHaveBeenCalledTimes(2)
    })
  })

  describe('routineServerStatusRefresh', () => {
    it('runs statusRoutine immediately and on a 30s interval', async () => {
      vi.useFakeTimers()
      await routineServerStatusRefresh()
      expect(statusRoutineMock).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(30000)
      expect(statusRoutineMock).toHaveBeenCalledTimes(2)
    })

    it('logs failed startup and interval sweeps and keeps retrying', async () => {
      vi.useFakeTimers()
      const failure = new Error('database unavailable')
      statusRoutineMock.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure).mockResolvedValue(undefined)
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      await routineServerStatusRefresh()
      await vi.advanceTimersByTimeAsync(60000)

      expect(statusRoutineMock).toHaveBeenCalledTimes(3)
      expect(errorSpy).toHaveBeenCalledTimes(2)
      expect(errorSpy).toHaveBeenCalledWith('Error refreshing server statuses:', failure)
    })
  })

  describe('routinePremiumRoleOfMainGuild', () => {
    it('logs success immediately and on a 60s interval when the sync succeeds', async () => {
      vi.useFakeTimers()
      givePremiumRoleOfMainGuildMock.mockResolvedValue(true)
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await routinePremiumRoleOfMainGuild()
      await vi.waitFor(() => expect(logSpy).toHaveBeenCalledWith('Premium checked'))

      await vi.advanceTimersByTimeAsync(60000)
      await vi.waitFor(() => expect(givePremiumRoleOfMainGuildMock).toHaveBeenCalledTimes(2))
    })

    it('logs an error when the sync reports failure (synced === false)', async () => {
      vi.useFakeTimers()
      givePremiumRoleOfMainGuildMock.mockResolvedValue(false)
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      await routinePremiumRoleOfMainGuild()
      await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledWith('Error checking premium'))
    })

    it('logs an error when the sync rejects', async () => {
      vi.useFakeTimers()
      givePremiumRoleOfMainGuildMock.mockRejectedValue(new Error('sync down'))
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      await routinePremiumRoleOfMainGuild()
      await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledWith('Error checking premium:', expect.any(Error)))
    })
  })
})
