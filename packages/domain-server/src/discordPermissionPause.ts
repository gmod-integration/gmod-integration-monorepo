import redis from '@gmod/infra-redis'
import type { Guild } from 'discord.js'

/**
 * Stops repeating a Discord call that the bot is not allowed to make.
 *
 * Discord rejects such a call with 50001 (Missing Access) or 50013 (Missing Permissions). Sending the
 * same call again changes nothing. It also adds an invalid request, and Discord bans the whole IP for
 * a while after 10,000 invalid requests in 10 minutes: one community's channel settings would then
 * take the bot down for everyone. On 2026-12-21, one status message produced such a 403 every 30 seconds.
 *
 * After a denial, the call waits until the bot's permissions in the channel change. Those
 * permissions are read from the gateway cache, so checking them never calls Discord. A slow safety
 * re-check still covers causes that the cache cannot show.
 */

const KEY_PREFIX = 'discord:permission-pause:'
/** Hours before a safety re-check, by number of consecutive denials with unchanged permissions. */
export const PERMISSION_RECHECK_HOURS = [1, 6, 24] as const
/** Removes records for messages or channels that are no longer used; long past the last re-check. */
const RECORD_TTL_SECONDS = 7 * 24 * 60 * 60
const DISCORD_PERMISSION_ERROR_CODES: ReadonlySet<unknown> = new Set([50001, 50013])

/** `clear`: no denial on record. `paused`: skip the call. `retry`: try once more; the outcome is recorded. */
export type PermissionPauseState = 'clear' | 'paused' | 'retry'

type PauseRecord = { fingerprint: string; deniedAt: number; denials: number }

export function isDiscordPermissionError(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && DISCORD_PERMISSION_ERROR_CODES.has(error.code)
}

/** The bot's effective permissions in a channel, read from the gateway cache only. Never throws. */
export function cachedPermissionFingerprint(guild: Guild, channelID: string): string {
  try {
    const channel = guild.channels.cache.get(channelID)
    const me = guild.members.me
    if (!channel || !me) return 'unknown'
    // A thread whose parent is not cached returns null at runtime, despite the typings.
    const permissions = channel.permissionsFor(me) as Readonly<{ bitfield: bigint }> | null
    return permissions ? permissions.bitfield.toString() : 'unknown'
  } catch {
    return 'unknown'
  }
}

function parse(raw: string | null): PauseRecord | null {
  if (!raw) return null
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object') return null
    const { fingerprint, deniedAt, denials } = value as Record<string, unknown>
    if (typeof fingerprint !== 'string' || !Number.isFinite(deniedAt)) return null
    if (!Number.isInteger(denials) || (denials as number) < 1) return null
    return { fingerprint, deniedAt: deniedAt as number, denials: denials as number }
  } catch {
    return null
  }
}

function recheckAt(record: PauseRecord): number {
  const hours = PERMISSION_RECHECK_HOURS[Math.min(record.denials, PERMISSION_RECHECK_HOURS.length) - 1]
  return record.deniedAt + hours * 60 * 60 * 1000
}

/** Fails open: when Redis is unavailable, the call is attempted, as before this guard. */
export async function permissionPauseState(
  scope: string,
  fingerprint: string,
  now = Date.now(),
): Promise<PermissionPauseState> {
  let record: PauseRecord | null
  try {
    record = parse(await redis.get(KEY_PREFIX + scope))
  } catch {
    return 'clear'
  }
  if (!record) return 'clear'
  if (record.fingerprint !== fingerprint || now >= recheckAt(record)) return 'retry'
  return 'paused'
}

/** Records a denial and returns when the safety re-check is due, or null if Redis is unavailable. */
export async function recordPermissionDenied(
  scope: string,
  fingerprint: string,
  now = Date.now(),
): Promise<Date | null> {
  try {
    const previous = parse(await redis.get(KEY_PREFIX + scope))
    // Unchanged permissions denied again: the next safety re-check waits longer.
    const denials = previous?.fingerprint === fingerprint ? previous.denials + 1 : 1
    const record: PauseRecord = { fingerprint, deniedAt: now, denials }
    await redis.set(KEY_PREFIX + scope, JSON.stringify(record), 'EX', RECORD_TTL_SECONDS)
    return new Date(recheckAt(record))
  } catch {
    return null
  }
}

export async function clearPermissionPause(scope: string): Promise<void> {
  try {
    await redis.del(KEY_PREFIX + scope)
  } catch {
    // A record left behind only holds the call until its safety re-check, which then clears it.
  }
}
