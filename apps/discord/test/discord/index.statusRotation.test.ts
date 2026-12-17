import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const accessMock = vi.hoisted(() => vi.fn())
vi.mock('@gmod/domain-access/index.js', async () => {
  const policy = await import('@gmod/schema/server/AccessPolicySchema.js')
  return { ...policy, resolveGuildAccess: accessMock }
})
beforeEach(() =>
  accessMock.mockImplementation(async (guildID: string) => ({
    guildID,
    premium: true,
    customBot: true,
    state: 'ready',
    sources: ['gmodstore'],
    revision: 'test',
    validUntil: '2030-01-01T00:00:00.000Z',
  })),
)

// This file exercises discord/index.ts's module-level `setInterval(..., 30000)` bot-status-
// rotation block in isolation, since it isn't exported - it's only reachable by advancing fake
// timers past its 30s period after populating the module's internal clientList via a real boot.

vi.useFakeTimers()

const gmLogMock = vi.fn()
vi.mock('@gmod/shared/logger.js', () => ({ gmLog: gmLogMock }))

vi.mock('@gmod/config', () => ({
  ConfigServer: { dev: true },
  ConfigDiscord: { botToken: 'main-bot-token' },
}))

vi.mock('@gmod/core/models/v3/mainModels.js', () => ({
  routinePremiumRoleOfMainGuild: vi.fn().mockResolvedValue(undefined),
  routineServerStatusRefresh: vi.fn().mockResolvedValue(undefined),
  routineUpdateStatus: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@gmod/domain-user/User.js', () => ({ getUserFromSteamID64: vi.fn() }))
vi.mock('@gmod/infra-redis', () => ({ default: { get: vi.fn(), set: vi.fn(), del: vi.fn() } }))

const gmGuildSettingsFindManyMock = vi.fn()
const prismaMock: any = {
  gm_gmodstore_purchases: { findMany: vi.fn(), findFirst: vi.fn() },
  gm_guild_settings: { findMany: gmGuildSettingsFindManyMock },
  gm_server_pseudo: { findFirst: vi.fn() },
}
vi.mock('@gmod/infra-prisma', () => ({ default: prismaMock }))

const getServersFromDiscordGuildIDMock = vi.fn()
vi.mock('@gmod/domain-server/Server.js', () => ({ getServersFromDiscordGuildID: getServersFromDiscordGuildIDMock }))

class FakeGuildDomain {
  id: string
  constructor(dscGuild: any) {
    this.id = dscGuild.id
  }
}
const guildSettingExistsMock = vi.fn()
vi.mock('@gmod/domain-guild/Guild.js', () => ({ Guild: FakeGuildDomain, guildSettingExists: guildSettingExistsMock }))

class FakeClient extends EventEmitter {
  user: any = null
  readyAt: Date | null = null
  guilds = { cache: new Map<string, any>() }
  destroy = vi.fn().mockResolvedValue(undefined)
  async login(_token: string) {
    this.user = { tag: 'Bot#0001', id: 'bot1', globalName: 'Bot', setPresence: vi.fn() }
    this.readyAt = new Date()
    queueMicrotask(() => this.emit('clientReady'))
    return 'token'
  }
}
class FakeREST {
  setToken() {
    return this
  }
  put = vi.fn()
  get = vi.fn()
  delete = vi.fn()
}
vi.mock('discord.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('discord.js')>()
  return { ...actual, Client: FakeClient, REST: FakeREST }
})

// REST token preflight (replaces the old forked test login); resolves = token usable.
const preflightBotTokenMock = vi.fn(async (_token: string, _label: string, _options?: unknown) => {})
vi.mock('../../src/discord/gatewaySession.js', () => ({ preflightBotToken: preflightBotTokenMock }))

vi.mock('node:fs', () => ({ existsSync: vi.fn(() => false), readdirSync: vi.fn(() => []) }))
vi.mock('fs', () => ({ existsSync: vi.fn(() => false), readdirSync: vi.fn(() => []) }))
vi.mock('node:fs/promises', () => ({ readdir: vi.fn().mockResolvedValue([]) }))
vi.mock('fs/promises', () => ({ readdir: vi.fn().mockResolvedValue([]) }))

const { loadGuildBotInstance } = await import('../../src/discord/index.js')

async function tick(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms)
}

async function bootClient(guildID: string) {
  prismaMock.gm_gmodstore_purchases.findFirst.mockResolvedValueOnce({ guild: guildID, token: 'tok' })
  await loadGuildBotInstance(guildID)
  await tick()
}

function resetAllMocks() {
  gmLogMock.mockClear()
  gmGuildSettingsFindManyMock.mockReset()
  guildSettingExistsMock.mockReset()
  getServersFromDiscordGuildIDMock.mockReset()
  prismaMock.gm_gmodstore_purchases.findFirst.mockReset()
  preflightBotTokenMock.mockClear()
}

describe('discord/index status-rotation setInterval', () => {
  beforeEach(() => {
    resetAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps a connected custom bot when entitlement verification is temporarily unavailable', async () => {
    await bootClient('access-outage')
    const mod = await import('../../src/discord/index.js')
    const client = await mod.getGuildClient('access-outage', false)
    accessMock.mockImplementation(async (guildID: string) => {
      if (guildID === 'access-outage') throw new Error('Entitlement service temporarily unavailable')
      return { guildID, premium: true, customBot: true, state: 'ready' }
    })
    await mod.reconcileGuildClientAccess()
    expect(client.destroy).not.toHaveBeenCalled()
    expect(gmLogMock).toHaveBeenCalledWith('discord', 'Custom bot access reconciliation is temporarily unavailable')
  })

  it('disconnects a custom bot when its entitlement disappears between reconciliation and presence refresh', async () => {
    await bootClient('revoked-during-status')
    const mod = await import('../../src/discord/index.js')
    const client = await mod.getGuildClient('revoked-during-status', false)
    let checks = 0
    accessMock.mockImplementation(async (guildID: string) => ({
      guildID,
      premium: true,
      customBot: guildID !== 'revoked-during-status' || ++checks === 1,
      state: 'ready',
    }))
    guildSettingExistsMock.mockResolvedValueOnce(true)
    gmGuildSettingsFindManyMock.mockResolvedValueOnce([{ guildID: 'revoked-during-status', value: 'rotate' }])
    await tick(30_000)
    expect(client.destroy).toHaveBeenCalledOnce()
    expect(client.user.setPresence).not.toHaveBeenCalled()
  })

  it('clears custom presence when the bot remains entitled but Premium presence is unavailable', async () => {
    await bootClient('presence-expired')
    const mod = await import('../../src/discord/index.js')
    const client = await mod.getGuildClient('presence-expired', false)
    accessMock.mockImplementation(async (guildID: string) => ({
      guildID,
      premium: false,
      customBot: true,
      state: 'ready',
    }))
    guildSettingExistsMock.mockResolvedValueOnce(true)
    gmGuildSettingsFindManyMock.mockResolvedValueOnce([{ guildID: 'presence-expired', value: 'rotate' }])
    await tick(30_000)
    expect(client.destroy).not.toHaveBeenCalled()
    expect(client.user.setPresence).toHaveBeenCalledWith({ activities: [] })
  })

  it('returns early without querying settings when bot_status setting does not exist anywhere', async () => {
    guildSettingExistsMock.mockResolvedValueOnce(false)
    await tick(30000)
    expect(gmGuildSettingsFindManyMock).not.toHaveBeenCalled()
  })

  it('clears a previous custom presence when its stored preference is explicitly disabled', async () => {
    const mod = await import('../../src/discord/index.js')
    prismaMock.gm_gmodstore_purchases.findMany.mockResolvedValueOnce([{ guild: 'disabled-presence', token: 'tok' }])
    prismaMock.gm_gmodstore_purchases.findFirst.mockResolvedValueOnce({ guild: 'disabled-presence', token: 'tok' })
    await mod.loadDiscordSlave()
    const client = await mod.getGuildClient('disabled-presence', false)
    client.guilds.cache.set('disabled-presence', { memberCount: 7 })
    guildSettingExistsMock.mockResolvedValue(true)
    gmGuildSettingsFindManyMock.mockResolvedValue([{ guildID: 'disabled-presence', value: 'disabled' }])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(client.user.setPresence).toHaveBeenCalledWith({ activities: [] })
  })

  it('skips a guild with no tracked client', async () => {
    guildSettingExistsMock.mockResolvedValueOnce(true)
    gmGuildSettingsFindManyMock.mockResolvedValueOnce([{ guildID: 'not-booted', value: 'rotate' }])
    await tick(30000)
    // No throw, no setPresence call possible since no client exists for this guild.
  })

  it('skips a guild whose client has no user yet', async () => {
    await bootClient('g-nouser')
    const mod = await import('../../src/discord/index.js')
    const client = await mod.getGuildClient('g-nouser', false)
    client.user = null

    guildSettingExistsMock.mockResolvedValueOnce(true)
    gmGuildSettingsFindManyMock.mockResolvedValueOnce([{ guildID: 'g-nouser', value: 'rotate' }])
    await tick(30000)
  })

  it('skips a guild missing from the client guild cache', async () => {
    await bootClient('g-nocache')
    guildSettingExistsMock.mockResolvedValueOnce(true)
    gmGuildSettingsFindManyMock.mockResolvedValueOnce([{ guildID: 'g-nocache', value: 'rotate' }])
    await tick(30000)
  })

  it('rotates through the status list on successive ticks', async () => {
    await bootClient('g-rotate')
    const mod = await import('../../src/discord/index.js')
    const client = await mod.getGuildClient('g-rotate', false)
    client.guilds.cache.set('g-rotate', { id: 'g-rotate', memberCount: 42 })

    guildSettingExistsMock.mockResolvedValue(true)
    gmGuildSettingsFindManyMock.mockResolvedValue([{ guildID: 'g-rotate', value: 'rotate' }])
    getServersFromDiscordGuildIDMock.mockResolvedValue([
      { getStatusData: vi.fn().mockResolvedValue({ players: 3, maxPlayers: 10 }) },
      { getStatusData: vi.fn().mockResolvedValue(null) },
    ])

    await tick(30000)
    expect(client.user.setPresence).toHaveBeenCalledTimes(1)
    const firstCall = client.user.setPresence.mock.calls[0][0]
    expect(firstCall.activities[0].name).toContain('players')

    await tick(30000)
    expect(client.user.setPresence).toHaveBeenCalledTimes(2)
    const secondCall = client.user.setPresence.mock.calls[1][0]
    expect(secondCall.activities[0].name).toContain('members')

    expect(gmLogMock).toHaveBeenCalledWith('discord', expect.stringContaining('Updated custom status for'))
  })

  it('sets a named custom status directly when it matches a known key', async () => {
    await bootClient('g-named')
    const mod = await import('../../src/discord/index.js')
    const client = await mod.getGuildClient('g-named', false)
    client.guilds.cache.set('g-named', { id: 'g-named', memberCount: 7 })

    guildSettingExistsMock.mockResolvedValueOnce(true)
    gmGuildSettingsFindManyMock.mockResolvedValueOnce([{ guildID: 'g-named', value: 'guildMemberCount' }])
    getServersFromDiscordGuildIDMock.mockResolvedValueOnce([])

    await tick(30000)
    expect(client.user.setPresence).toHaveBeenCalledTimes(1)
    expect(client.user.setPresence.mock.calls[0][0].activities[0].name).toContain('7 members')
  })

  it('does not set a presence for an unrecognized custom status value', async () => {
    await bootClient('g-unknown')
    const mod = await import('../../src/discord/index.js')
    const client = await mod.getGuildClient('g-unknown', false)
    client.guilds.cache.set('g-unknown', { id: 'g-unknown', memberCount: 1 })

    guildSettingExistsMock.mockResolvedValueOnce(true)
    gmGuildSettingsFindManyMock.mockResolvedValueOnce([{ guildID: 'g-unknown', value: 'not-a-real-status' }])
    getServersFromDiscordGuildIDMock.mockResolvedValueOnce([])

    await tick(30000)
    expect(client.user.setPresence).not.toHaveBeenCalled()
  })

  it('logs and swallows an error thrown while updating a guild status', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await bootClient('g-boom')
    const mod = await import('../../src/discord/index.js')
    const client = await mod.getGuildClient('g-boom', false)
    client.guilds.cache.set('g-boom', { id: 'g-boom', memberCount: 1 })

    guildSettingExistsMock.mockResolvedValueOnce(true)
    gmGuildSettingsFindManyMock.mockResolvedValueOnce([{ guildID: 'g-boom', value: 'rotate' }])
    getServersFromDiscordGuildIDMock.mockRejectedValueOnce(new Error('server lookup boom'))

    await tick(30000)
    expect(errorSpy).toHaveBeenCalled()
    expect(gmLogMock).toHaveBeenCalledWith('discord', expect.stringContaining('Failed to update custom status'))
  })
})
