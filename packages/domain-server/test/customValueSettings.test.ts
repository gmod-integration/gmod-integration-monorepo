import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_SERVER_CUSTOM_VALUE_KEYS } from '@gmod/schema/server/CustomValueSettingsSchema.js'

const mocks = vi.hoisted(() => {
  const table = { findMany: vi.fn(), update: vi.fn(), createMany: vi.fn() }
  return {
    table,
    db: {
      $transaction: vi.fn(),
      $executeRaw: vi.fn(),
      gm_server_custom_value: table,
      gm_server_stat_custom_value: { count: vi.fn(), findMany: vi.fn() },
    },
  }
})
vi.mock('@gmod/infra-prisma', () => ({ default: mocks.db }))
const {
  CustomValueSettingsError,
  getCustomValueDisplays,
  getCustomValueRanking,
  getCustomValueSettings,
  getRankedCustomValueKeys,
  recordPlayerCustomValues,
  saveCustomValueSettings,
} = await import('../src/customValueSettings.js')

const seen = new Date('2026-12-27T12:00:00.000Z')
const row = (key: string, overrides: Record<string, unknown> = {}) => ({
  serverID: 's1',
  key,
  label: null,
  emoji: null,
  format: 'auto',
  showInStats: true,
  leaderboard: false,
  isNumeric: false,
  lastSeenAt: seen,
  ...overrides,
})
const input = (key: string, overrides: Record<string, unknown> = {}) => ({
  key,
  label: null,
  emoji: null,
  format: 'auto',
  showInStats: true,
  leaderboard: false,
  ...overrides,
})

beforeEach(() => {
  vi.resetAllMocks()
  mocks.db.$transaction.mockImplementation(async (operation) => operation(mocks.db))
})

describe('custom value settings', () => {
  it('reports keys in order, ranks only numeric ones and repairs an unknown stored format', async () => {
    mocks.table.findMany.mockResolvedValue([
      row('job', { leaderboard: true, format: 'legacy' }),
      row('money', { isNumeric: true, leaderboard: true, label: 'Cash', emoji: '💰', format: 'currency' }),
    ])
    expect(await getCustomValueSettings('s1')).toEqual({
      values: [
        { ...input('job'), isNumeric: false, lastSeenAt: seen.toISOString() },
        {
          ...input('money', { label: 'Cash', emoji: '💰', format: 'currency', leaderboard: true }),
          isNumeric: true,
          lastSeenAt: seen.toISOString(),
        },
      ],
    })
    expect(mocks.table.findMany).toHaveBeenCalledWith({ where: { serverID: 's1' }, orderBy: { key: 'asc' } })
  })

  it('saves display options of reported keys only, and never ranks text', async () => {
    mocks.table.findMany
      .mockResolvedValueOnce([
        { key: 'job', isNumeric: false },
        { key: 'money', isNumeric: true },
      ])
      .mockResolvedValueOnce([])
    await saveCustomValueSettings('s1', {
      values: [
        input('job', { leaderboard: true, label: '', emoji: '' }),
        input('money', { leaderboard: true, label: 'Cash', emoji: '💰', format: 'currency', showInStats: false }),
        input('forged', { label: 'never created' }),
      ],
    })
    expect(mocks.table.update.mock.calls).toEqual([
      [
        {
          where: { serverID_key: { serverID: 's1', key: 'job' } },
          data: { label: null, emoji: null, format: 'auto', showInStats: true, leaderboard: false },
        },
      ],
      [
        {
          where: { serverID_key: { serverID: 's1', key: 'money' } },
          data: { label: 'Cash', emoji: '💰', format: 'currency', showInStats: false, leaderboard: true },
        },
      ],
    ])
  })

  it('refuses a malformed save before touching storage', async () => {
    await expect(saveCustomValueSettings('s1', { values: [input('money', { format: 'percent' })] })).rejects.toEqual(
      new CustomValueSettingsError('invalid_settings'),
    )
    expect(mocks.db.$transaction).not.toHaveBeenCalled()
  })

  it('gives messages each key display options', async () => {
    mocks.table.findMany.mockResolvedValue([
      { key: 'money', label: 'Cash', emoji: null, format: 'currency', showInStats: false },
    ])
    expect(await getCustomValueDisplays('s1')).toEqual(
      new Map([['money', { label: 'Cash', emoji: null, format: 'currency', showInStats: false }]]),
    )
  })

  it('lists ranked numeric keys', async () => {
    mocks.table.findMany.mockResolvedValue([{ key: 'money', label: null, emoji: null, format: 'nonsense' }])
    expect(await getRankedCustomValueKeys('s1')).toEqual([{ key: 'money', label: null, emoji: null, format: 'auto' }])
    expect(mocks.table.findMany.mock.calls[0][0].where).toEqual({ serverID: 's1', leaderboard: true, isNumeric: true })
  })

  it.each(['ASC', 'DESC'] as const)('ranks players by value, %s, with a stable tie order', async (order) => {
    mocks.db.gm_server_stat_custom_value.count.mockResolvedValue(2)
    mocks.db.gm_server_stat_custom_value.findMany.mockResolvedValue([
      { steam_id: '76561198000000001', value: 900, gm_server_stat: { name: 'Rich' } },
    ])
    expect(await getCustomValueRanking('s1', 'money', 10, 20, order)).toEqual({
      total: 2,
      rows: [{ steamID64: '76561198000000001', name: 'Rich', value: 900 }],
    })
    expect(mocks.db.gm_server_stat_custom_value.findMany.mock.calls[0][0]).toMatchObject({
      where: { server_id: 's1', key: 'money' },
      orderBy: [{ value: order === 'ASC' ? 'asc' : 'desc' }, { steam_id: 'asc' }],
      take: 10,
      skip: 20,
    })
  })
})

describe('recordPlayerCustomValues', () => {
  const now = new Date(seen.getTime() + 60_000)
  const sql = () => mocks.db.$executeRaw.mock.calls[0][0] as { sql: string; values: unknown[] }

  it('does nothing for a player without values', async () => {
    await recordPlayerCustomValues('s1', '76561198000000001', [])
    expect(mocks.table.findMany).not.toHaveBeenCalled()
  })

  it('discovers new keys and stores numeric values for ranking', async () => {
    mocks.table.findMany.mockResolvedValue([])
    await recordPlayerCustomValues(
      's1',
      '76561198000000001',
      [
        { key: 'money', numeric: 2500 },
        { key: 'job', numeric: null },
      ],
      now,
    )
    expect(mocks.table.createMany).toHaveBeenCalledWith({
      data: [
        { serverID: 's1', key: 'money', isNumeric: true, lastSeenAt: now },
        { serverID: 's1', key: 'job', isNumeric: false, lastSeenAt: now },
      ],
      skipDuplicates: true,
    })
    expect(mocks.table.update).not.toHaveBeenCalled()
    expect(sql().sql).toContain('ON DUPLICATE KEY UPDATE')
    expect(sql().values).toEqual(['s1', '76561198000000001', 'money', 2500, now])
  })

  it('refreshes a key last seen a day ago or that became numeric, and leaves recent ones alone', async () => {
    mocks.table.findMany.mockResolvedValue([
      { key: 'money', isNumeric: true, lastSeenAt: seen },
      { key: 'level', isNumeric: false, lastSeenAt: seen },
      { key: 'job', isNumeric: false, lastSeenAt: new Date(now.getTime() - 25 * 3600_000) },
    ])
    await recordPlayerCustomValues(
      's1',
      '76561198000000001',
      [
        { key: 'money', numeric: 10 },
        { key: 'level', numeric: 3 },
        { key: 'job', numeric: null },
      ],
      now,
    )
    expect(mocks.table.createMany).not.toHaveBeenCalled()
    expect(mocks.table.update.mock.calls).toEqual([
      [{ where: { serverID_key: { serverID: 's1', key: 'level' } }, data: { lastSeenAt: now, isNumeric: true } }],
      [{ where: { serverID_key: { serverID: 's1', key: 'job' } }, data: { lastSeenAt: now } }],
    ])
    expect(sql().values).toEqual([
      's1',
      '76561198000000001',
      'money',
      10,
      now,
      's1',
      '76561198000000001',
      'level',
      3,
      now,
    ])
  })

  it('stops tracking new keys once a server reached its limit, and skips ranking when nothing is numeric', async () => {
    mocks.table.findMany.mockResolvedValue(
      Array.from({ length: MAX_SERVER_CUSTOM_VALUE_KEYS }, (_, i) => ({
        key: `k${i}`,
        isNumeric: false,
        lastSeenAt: now,
      })),
    )
    await recordPlayerCustomValues('s1', '76561198000000001', [{ key: 'overflow', numeric: 5 }], now)
    expect(mocks.table.createMany).not.toHaveBeenCalled()
    expect(mocks.db.$executeRaw).not.toHaveBeenCalled()
  })

  it('uses the current time by default', async () => {
    mocks.table.findMany.mockResolvedValue([])
    await recordPlayerCustomValues('s1', '76561198000000001', [{ key: 'job', numeric: null }])
    expect(mocks.table.createMany.mock.calls[0][0].data[0].lastSeenAt).toBeInstanceOf(Date)
    expect(mocks.db.$executeRaw).not.toHaveBeenCalled()
  })
})
