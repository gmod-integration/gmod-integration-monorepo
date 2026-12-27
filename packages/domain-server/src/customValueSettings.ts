import prisma from '@gmod/infra-prisma'
import { Prisma } from '@gmod/infra-prisma/client.js'
import {
  CustomValueFormatSchema,
  CustomValueSettingsSaveSchema,
  MAX_SERVER_CUSTOM_VALUE_KEYS,
  type CustomValueFormat,
  type CustomValueSettings,
} from '@gmod/schema/server/CustomValueSettingsSchema.js'

const LAST_SEEN_PRECISION_MS = 24 * 60 * 60 * 1000

export class CustomValueSettingsError extends Error {
  constructor(public readonly code: 'invalid_settings') {
    super(code)
  }
}

/** What a message needs to show one key. */
export interface CustomValueDisplay {
  label: string | null
  emoji: string | null
  format: CustomValueFormat
  showInStats: boolean
}

/** A value the addon reported for one player, with its number when it is one. */
export interface ReportedCustomValue {
  key: string
  numeric: number | null
}

const format = (value: string): CustomValueFormat => CustomValueFormatSchema.catch('auto').parse(value)

export async function getCustomValueSettings(serverID: string): Promise<CustomValueSettings> {
  const rows = await prisma.gm_server_custom_value.findMany({ where: { serverID }, orderBy: { key: 'asc' } })
  return {
    values: rows.map((row) => ({
      key: row.key,
      label: row.label,
      emoji: row.emoji,
      format: format(row.format),
      showInStats: row.showInStats,
      leaderboard: row.leaderboard && row.isNumeric,
      isNumeric: row.isNumeric,
      lastSeenAt: row.lastSeenAt.toISOString(),
    })),
  }
}

/** Updates the display options of reported keys. Keys are only ever created by the addon reporting them. */
export async function saveCustomValueSettings(serverID: string, input: unknown): Promise<CustomValueSettings> {
  const parsed = CustomValueSettingsSaveSchema.safeParse(input)
  if (!parsed.success) throw new CustomValueSettingsError('invalid_settings')
  await prisma.$transaction(async (tx) => {
    const known = await tx.gm_server_custom_value.findMany({
      where: { serverID },
      select: { key: true, isNumeric: true },
    })
    const numeric = new Map(known.map((row) => [row.key, row.isNumeric]))
    for (const value of parsed.data.values) {
      if (!numeric.has(value.key)) continue
      await tx.gm_server_custom_value.update({
        where: { serverID_key: { serverID, key: value.key } },
        data: {
          label: value.label || null,
          emoji: value.emoji || null,
          format: value.format,
          showInStats: value.showInStats,
          leaderboard: value.leaderboard && numeric.get(value.key)!,
        },
      })
    }
  })
  return getCustomValueSettings(serverID)
}

export async function getCustomValueDisplays(serverID: string): Promise<Map<string, CustomValueDisplay>> {
  const rows = await prisma.gm_server_custom_value.findMany({
    where: { serverID },
    select: { key: true, label: true, emoji: true, format: true, showInStats: true },
  })
  return new Map(rows.map(({ key, ...row }) => [key, { ...row, format: format(row.format) }]))
}

/** Numeric keys the server chose to rank, with how to show them. */
export async function getRankedCustomValueKeys(serverID: string) {
  const rows = await prisma.gm_server_custom_value.findMany({
    where: { serverID, leaderboard: true, isNumeric: true },
    orderBy: { key: 'asc' },
    select: { key: true, label: true, emoji: true, format: true },
  })
  return rows.map((row) => ({ ...row, format: format(row.format) }))
}

export async function getCustomValueRanking(
  serverID: string,
  key: string,
  limit: number,
  offset: number,
  order: 'ASC' | 'DESC',
) {
  const where = { server_id: serverID, key }
  const [total, rows] = await Promise.all([
    prisma.gm_server_stat_custom_value.count({ where }),
    prisma.gm_server_stat_custom_value.findMany({
      where,
      orderBy: [{ value: order === 'ASC' ? 'asc' : 'desc' }, { steam_id: 'asc' }],
      take: limit,
      skip: offset,
      select: { steam_id: true, value: true, gm_server_stat: { select: { name: true } } },
    }),
  ])
  return {
    total,
    rows: rows.map((row) => ({ steamID64: row.steam_id, name: row.gm_server_stat.name, value: row.value })),
  }
}

/**
 * Records which keys a player reported and the latest numeric values to rank. Call it once the player's
 * statistics row exists: ranked values belong to that row and disappear with it, erasure included.
 */
export async function recordPlayerCustomValues(
  serverID: string,
  steamID64: string,
  values: ReportedCustomValue[],
  now = new Date(),
) {
  if (values.length === 0) return
  const known = await prisma.gm_server_custom_value.findMany({
    where: { serverID },
    select: { key: true, isNumeric: true, lastSeenAt: true },
  })
  const byKey = new Map(known.map((row) => [row.key, row]))
  const fresh = values
    .filter(({ key }) => !byKey.has(key))
    .slice(0, Math.max(0, MAX_SERVER_CUSTOM_VALUE_KEYS - known.length))
  if (fresh.length > 0)
    await prisma.gm_server_custom_value.createMany({
      data: fresh.map(({ key, numeric }) => ({ serverID, key, isNumeric: numeric !== null, lastSeenAt: now })),
      skipDuplicates: true,
    })
  for (const { key, numeric } of values) {
    const row = byKey.get(key)
    if (!row) continue
    const becameNumeric = numeric !== null && !row.isNumeric
    if (!becameNumeric && now.getTime() - row.lastSeenAt.getTime() < LAST_SEEN_PRECISION_MS) continue
    await prisma.gm_server_custom_value.update({
      where: { serverID_key: { serverID, key } },
      data: { lastSeenAt: now, ...(becameNumeric ? { isNumeric: true } : {}) },
    })
  }
  const tracked = new Set([...byKey.keys(), ...fresh.map(({ key }) => key)])
  const ranked = values.flatMap(({ key, numeric }) => (numeric !== null && tracked.has(key) ? [{ key, numeric }] : []))
  if (ranked.length === 0) return
  const rows = ranked.map(({ key, numeric }) => Prisma.sql`(${serverID}, ${steamID64}, ${key}, ${numeric}, ${now})`)
  await prisma.$executeRaw(Prisma.sql`
    INSERT INTO gm_server_stat_custom_value (server_id, steam_id, \`key\`, value, updatedAt)
    VALUES ${Prisma.join(rows)}
    ON DUPLICATE KEY UPDATE value = VALUES(value), updatedAt = VALUES(updatedAt)`)
}
