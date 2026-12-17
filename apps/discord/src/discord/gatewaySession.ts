import { gmLog } from '@gmod/shared/logger.js'

/*
 * Bot token preflight that never opens a Gateway session.
 *
 * Discord allows ~1000 Gateway session starts (IDENTIFY) per bot token per 24h. The previous check
 * logged a full client in (and out) before the real login, so every boot burned two sessions per
 * token, and a crash loop exhausted the budget: the bot then stayed offline until Discord's reset.
 * Here the token, the privileged intents and the remaining budget are read over REST instead, and
 * the last sessions are kept in reserve instead of being spent by a crash loop.
 */

const DISCORD_API = 'https://discord.com/api/v10'

// https://discord.com/developers/docs/resources/application#application-object-application-flags
const GATEWAY_GUILD_MEMBERS = 1 << 14
const GATEWAY_GUILD_MEMBERS_LIMITED = 1 << 15
const GATEWAY_MESSAGE_CONTENT = 1 << 18
const GATEWAY_MESSAGE_CONTENT_LIMITED = 1 << 19

export interface SessionStartLimit {
  total: number
  remaining: number
  reset_after: number
  max_concurrency: number
}

/** The token is invalid, or the application lacks a privileged intent the client requests. */
export class DiscordTokenError extends Error {
  override name = 'DiscordTokenError'
}

/** Too few Gateway session starts remain: logging in now could leave the bot offline for hours. */
export class DiscordSessionBudgetError extends Error {
  override name = 'DiscordSessionBudgetError'
  constructor(
    message: string,
    readonly resetAfterMs: number,
  ) {
    super(message)
  }
}

/** Session starts kept in reserve: 5% of the daily budget, at least 5. */
export function sessionReserve(total: number): number {
  return Math.max(5, Math.ceil(total * 0.05))
}

export interface PreflightOptions {
  /** Wait for Discord's reset when the budget is low (main bot) instead of throwing (guild bots). */
  waitForBudget?: boolean
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function discordGet(path: string, token: string, fetchImpl: typeof fetch): Promise<Response> {
  return fetchImpl(`${DISCORD_API}${path}`, {
    headers: { Authorization: `Bot ${token}` },
    signal: AbortSignal.timeout(10_000),
  })
}

/**
 * Checks a bot token before client.login() without consuming a Gateway session.
 * Throws DiscordTokenError (invalid token / missing intents) or DiscordSessionBudgetError.
 * Transient REST failures fail open: the login itself will then report the real problem.
 */
export async function preflightBotToken(token: string, label: string, options: PreflightOptions = {}): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch
  const sleep = options.sleep ?? defaultSleep

  const app = await discordGet('/applications/@me', token, fetchImpl).catch(() => undefined)
  if (app?.status === 401) throw new DiscordTokenError(`[${label}] The bot token is invalid`)
  if (app?.ok) {
    const flags = Number((await app.json().catch(() => ({})))?.flags ?? 0)
    const missing: string[] = []
    if (!(flags & (GATEWAY_GUILD_MEMBERS | GATEWAY_GUILD_MEMBERS_LIMITED))) missing.push('Server Members')
    if (!(flags & (GATEWAY_MESSAGE_CONTENT | GATEWAY_MESSAGE_CONTENT_LIMITED))) missing.push('Message Content')
    if (missing.length > 0) {
      throw new DiscordTokenError(
        `[${label}] Missing privileged intents in the Developer Portal: ${missing.join(', ')}`,
      )
    }
  }

  let waitedForReset = false
  for (;;) {
    const res = await discordGet('/gateway/bot', token, fetchImpl).catch(() => undefined)
    if (res?.status === 401) throw new DiscordTokenError(`[${label}] The bot token is invalid`)
    if (res?.status === 429) {
      const retryAfter = Number((await res.json().catch(() => ({})))?.retry_after ?? 5)
      await sleep(Math.ceil(retryAfter * 1000))
      continue
    }
    if (!res?.ok) {
      gmLog(
        'warning',
        `[${label}] Could not read the Gateway session budget (HTTP ${res?.status ?? 'error'}), logging in anyway`,
      )
      return
    }

    const limit = (await res.json().catch(() => ({})))?.session_start_limit as SessionStartLimit | undefined
    if (!limit || typeof limit.remaining !== 'number') return

    const reserve = sessionReserve(limit.total)
    if (limit.remaining > reserve) {
      if (waitedForReset || limit.remaining < limit.total / 2) {
        gmLog('discord', `[${label}] Gateway sessions remaining: ${limit.remaining}/${limit.total}`)
      }
      return
    }

    const resetAt = new Date(Date.now() + limit.reset_after).toISOString()
    const message =
      `[${label}] Only ${limit.remaining}/${limit.total} Gateway session starts left (reserve ${reserve}), ` +
      `not logging in until Discord resets the budget at ${resetAt}`
    if (!options.waitForBudget) throw new DiscordSessionBudgetError(message, limit.reset_after)

    gmLog('discord', message)
    waitedForReset = true
    // A little past the reset, then read the budget again.
    await sleep(limit.reset_after + 5_000)
  }
}
