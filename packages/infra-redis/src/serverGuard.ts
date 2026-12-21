import { createHash } from 'node:crypto'
import redis from './index.js'

/**
 * Abuse guard for authenticated game servers, shared by every API and websocket replica.
 *
 * Inbound signals are recorded only after a server proved its token, so nobody can get another
 * server banned by spoofing its ID. Crossing a signal's per-window limit costs strikes; enough
 * strikes inside STRIKE_WINDOW_SEC issue a temporary ban whose length escalates with the bans of
 * the last week. Every check fails open: callers catch Redis errors, the guard must never be the
 * reason a healthy server loses its integration.
 */

/** Carries a JSON `{ serverID, reason, level, until }` so every websocket replica drops the socket. */
export const SERVER_GUARD_BAN_CHANNEL = 'ws:server-guard:ban'

export type ServerSignal = 'request' | 'config_push' | 'connection' | 'rate_limited'

export interface ServerBan {
  reason: string
  level: number
  /** Epoch milliseconds. */
  until: number
}

/** `issued` is true only for the call that issued the ban, so it is logged once. */
export type SignalOutcome = { ban: ServerBan; issued: true } | { ban: ServerBan | null; issued: false }

export type OutboundVerdict = 'allowed' | 'banned' | 'flood' | 'duplicate'

export interface OutboundOutcome {
  verdict: OutboundVerdict
  /** True for the first drop of a streak or window, so drops are logged once instead of per command. */
  firstDrop: boolean
}

// `every`: the signal is already a violation (the gateway cut the connection), so each report
// costs strikes. Otherwise a strike is due once, when the window's count first exceeds `max`.
// Limits sit far above normal traffic: a config push happens on connect or on a setting change,
// requests stay below the gateway's own per-connection cap of 60/s.
export const SERVER_SIGNAL_LIMITS: Record<
  ServerSignal,
  { windowSec: number; max: number; strikes: number; every?: boolean }
> = {
  request: { windowSec: 60, max: 4800, strikes: 1 },
  config_push: { windowSec: 60, max: 20, strikes: 1 },
  connection: { windowSec: 300, max: 30, strikes: 1 },
  rate_limited: { windowSec: 60, max: 0, strikes: 2, every: true },
}
export const STRIKE_WINDOW_SEC = 15 * 60
export const STRIKES_TO_BAN = 3
export const SERVER_BAN_DURATIONS_SEC = [5 * 60, 30 * 60, 2 * 60 * 60, 24 * 60 * 60]
const BAN_HISTORY_SEC = 7 * 24 * 60 * 60

// A circuit breaker only: role sync can legitimately burst one command per guild member.
export const OUTBOUND_WINDOW_SEC = 60
export const OUTBOUND_MAX_PER_WINDOW = 6000
// The same idempotent command, with the same payload, delivered again and again is a feedback
// loop (2026-12-21: 528,800 identical wsEditSetting to one server). A changed value always passes.
export const MAX_IDENTICAL_COMMANDS = 3
export const IDENTICAL_WINDOW_SEC = 60

const key = (serverID: string, suffix: string) => `ws:guard:${serverID}:${suffix}`
const banKey = (serverID: string) => key(serverID, 'ban')

function parseBan(raw: string | null): ServerBan | null {
  if (!raw) return null
  try {
    const ban = JSON.parse(raw)
    return typeof ban?.until === 'number' && typeof ban.level === 'number' && typeof ban.reason === 'string'
      ? { reason: ban.reason, level: ban.level, until: ban.until }
      : null
  } catch {
    return null
  }
}

/** The signals one addon request produces, whichever transport (HTTP or websocket) carried it. */
export function serverSignalsFor(method: string, endpoint: string): ServerSignal[] {
  // Unanchored: the HTTP API serves these routes under a version prefix (/v3/servers/...).
  return method === 'POST' && /\/servers\/[^/?]+\/config(?:\?|$)/.test(endpoint)
    ? ['request', 'config_push']
    : ['request']
}

export async function getServerBan(serverID: string): Promise<ServerBan | null> {
  return parseBan(await redis.get(banKey(serverID)))
}

/** Whole seconds until the ban ends, at least 1, for `Retry-After`. */
export function banRetryAfterSeconds(ban: ServerBan, now = Date.now()): number {
  return Math.max(1, Math.ceil((ban.until - now) / 1000))
}

async function issueBan(serverID: string, reason: string, now: number): Promise<SignalOutcome> {
  const historyKey = key(serverID, 'bans')
  const level = Number(await redis.get(historyKey)) + 1
  const durationSec = SERVER_BAN_DURATIONS_SEC[Math.min(level, SERVER_BAN_DURATIONS_SEC.length) - 1]!
  const ban: ServerBan = { reason, level, until: now + durationSec * 1000 }
  // NX: two replicas crossing the threshold together issue one ban, not two escalations.
  if ((await redis.set(banKey(serverID), JSON.stringify(ban), 'PX', durationSec * 1000, 'NX')) !== 'OK')
    return { ban: await getServerBan(serverID), issued: false }
  await redis.multi().incr(historyKey).expire(historyKey, BAN_HISTORY_SEC).del(key(serverID, 'strikes')).exec()
  await redis.publish(SERVER_GUARD_BAN_CHANNEL, JSON.stringify({ serverID, ...ban }))
  return { ban, issued: true }
}

/** Records what an authenticated server just did and returns its ban, if it has (or just earned) one. */
export async function recordServerSignals(
  serverID: string,
  signals: ServerSignal[],
  now = Date.now(),
): Promise<SignalOutcome> {
  const pipeline = redis.multi().get(banKey(serverID))
  for (const signal of signals) {
    const { windowSec } = SERVER_SIGNAL_LIMITS[signal]
    const windowKey = key(serverID, `${signal}:${Math.floor(now / 1000 / windowSec)}`)
    pipeline.incr(windowKey).expire(windowKey, windowSec * 2)
  }
  const results = (await pipeline.exec()) ?? []
  const current = parseBan(results[0]?.[1] as string | null)
  if (current) return { ban: current, issued: false }

  let strikes = 0
  const reasons: string[] = []
  signals.forEach((signal, index) => {
    const { max, strikes: cost, every } = SERVER_SIGNAL_LIMITS[signal]
    const count = Number(results[1 + index * 2]?.[1])
    if (every ? count > max : count === max + 1) {
      strikes += cost
      reasons.push(signal)
    }
  })
  if (strikes === 0) return { ban: null, issued: false }

  const strikesKey = key(serverID, 'strikes')
  const total = await redis.incrby(strikesKey, strikes)
  if (total === strikes) await redis.expire(strikesKey, STRIKE_WINDOW_SEC)
  if (total < STRIKES_TO_BAN) return { ban: null, issued: false }
  return issueBan(serverID, reasons.join(','), now)
}

/** Idempotent commands only: replaying them with the same payload changes nothing on the server. */
function identicalSlot(data: unknown): string | undefined {
  const command = data as { method?: unknown; setting?: unknown } | null
  if (command?.method === 'wsEditSetting' && typeof command.setting === 'string')
    return `wsEditSetting:${command.setting}`
  if (command?.method === 'wsRefreshPlayerAccess') return 'wsRefreshPlayerAccess'
  return undefined
}

/** Decides whether a queued command may still be sent to the server. Called once per job. */
export async function guardOutboundCommand(
  serverID: string,
  data: unknown,
  now = Date.now(),
): Promise<OutboundOutcome> {
  const windowKey = key(serverID, `out:${Math.floor(now / 1000 / OUTBOUND_WINDOW_SEC)}`)
  const [banned, sent] =
    (await redis
      .multi()
      .get(banKey(serverID))
      .incr(windowKey)
      .expire(windowKey, OUTBOUND_WINDOW_SEC * 2)
      .exec()) ?? []
  if (parseBan(banned?.[1] as string | null)) return { verdict: 'banned', firstDrop: false }
  const count = Number(sent?.[1])
  if (count > OUTBOUND_MAX_PER_WINDOW) return { verdict: 'flood', firstDrop: count === OUTBOUND_MAX_PER_WINDOW + 1 }

  const slot = identicalSlot(data)
  if (!slot) return { verdict: 'allowed', firstDrop: false }
  const slotKey = key(serverID, `same:${slot}`)
  const hash = createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 16)
  const [previousHash, previousCount] = ((await redis.get(slotKey)) ?? '').split('|')
  const repeats = previousHash === hash ? Number(previousCount) + 1 : 1
  await redis.set(slotKey, `${hash}|${repeats}`, 'EX', IDENTICAL_WINDOW_SEC)
  return repeats > MAX_IDENTICAL_COMMANDS
    ? { verdict: 'duplicate', firstDrop: repeats === MAX_IDENTICAL_COMMANDS + 1 }
    : { verdict: 'allowed', firstDrop: false }
}
