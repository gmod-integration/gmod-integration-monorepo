import { getServerFromID } from '@gmod/domain-server/Server.js'
import { type NextFunction, type Request, type Response } from 'express'
import redis from '@gmod/infra-redis'
import { recordAddonActivity } from '@gmod/infra-redis/addonTelemetry.js'
import { banRetryAfterSeconds, recordServerSignals, serverSignalsFor } from '@gmod/infra-redis/serverGuard.js'
import { gmLog } from '@gmod/shared/logger.js'
import { getSingleParam } from '@/utils/requestParams.js'

export default async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const serverID = getSingleParam(req.params.serverID)
    const { authorization } = req.headers

    if (!serverID) {
      res.status(400).json({ error: 'missing_arguments', args: { serverID: false } })
      return
    }

    if (!authorization || !authorization.startsWith('Bearer ')) {
      res.status(400).json({ error: 'invalid_authorization' })
      return
    }
    const token = authorization.split(' ')[1]

    if (!token || authorization.split(' ').length !== 2) {
      res.status(400).json({ error: 'invalid_authorization' })
      return
    }

    const server = await getServerFromID(serverID)
    if (!server) {
      res.status(404).json({ error: 'server_not_found' })
      return
    }

    if (!server.isValidToken(token)) {
      res.status(401).json({ error: 'unauthorized' })
      return
    }

    // Addons fall back to HTTP when their websocket is cut, so a ban covers both transports.
    // Recorded only after the token check: nobody can get another server banned. Fails open.
    const guard = await recordServerSignals(serverID, serverSignalsFor(req.method, req.originalUrl)).catch(() => null)
    if (guard?.issued)
      gmLog(
        'api',
        JSON.stringify({
          action: 'server_temp_banned',
          serverID,
          reason: guard.ban.reason,
          level: guard.ban.level,
          until: new Date(guard.ban.until).toISOString(),
        }),
      )
    if (guard?.ban) {
      const retryAfter = banRetryAfterSeconds(guard.ban)
      res.setHeader('Retry-After', String(retryAfter))
      res.status(429).json({ error: 'server_temporarily_banned', retryAfter })
      return
    }

    const version = getSingleParam(req.headers['gmod-integrations-version'])
    await recordAddonActivity(serverID, { transport: 'http', version, protocol: 'legacy' })
    const redisKeyServerVersion = `server:${serverID}:version`
    if (version) await redis.set(redisKeyServerVersion, version)
    const redisKeyServerLastRequest = `server:${serverID}:last_request`
    await redis.set(redisKeyServerLastRequest, new Date().toISOString())

    req.server = server
    return next()
  } catch (error) {
    return next(error)
  }
}
