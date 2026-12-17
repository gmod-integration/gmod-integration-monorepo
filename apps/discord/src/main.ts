import { fileURLToPath } from 'node:url'
import '@gmod/core/utils/update-log.js'
import { gmLog } from '@gmod/shared/logger.js'
import { gracefulShutdownMongo } from '@gmod/core/database/gm_server_logs.js'
import { connectPrisma, gracefulShutdownPrisma } from '@gmod/infra-prisma'
import { gracefulShutdownRedis } from '@gmod/infra-redis'
import '@gmod/infra-bullmq'
import { gracefulShutdownDiscord, getGuildClient, loadDiscordMain, loadDiscordSlave } from './discord/index.js'
import { initializeDiscordQueueWorkers } from './discord/workers/discordQueueWorkers.js'
import { setDiscordGuildClientResolver, setDiscordStatusMessageBuilder } from '@gmod/domain-server/discordBridge.js'
import { getStatusMessage } from './discord/utils/messages.js'
import { startRewardsWorker } from './rewardsWorker.js'

function onUnhandledRejection(error: unknown) {
  gmLog('unhandledRejection', error instanceof Error ? error.message : String(error), true)
  console.error(error)
}

let inShutdown = false
let stopRewardsWorker: (() => void) | undefined

export async function gracefulShutdown() {
  if (inShutdown) return
  inShutdown = true
  stopRewardsWorker?.()
  gmLog('shutdown', 'Gracefully shutting down discord app...')
  await gracefulShutdownDiscord()
  await gracefulShutdownRedis()
  await gracefulShutdownPrisma()
  await gracefulShutdownMongo()
  process.exit(0)
}

export async function main() {
  // Registered before startup: a stray rejection while booting must be logged, not kill the
  // process - every restart logs the bots in again and spends their Gateway sessions.
  process.off('unhandledRejection', onUnhandledRejection)
  process.on('unhandledRejection', onUnhandledRejection)

  setDiscordGuildClientResolver(async (guildID: string, forcePresenceOnGuild = true) => {
    return await getGuildClient(guildID, forcePresenceOnGuild)
  })
  setDiscordStatusMessageBuilder(getStatusMessage)

  await connectPrisma()
  // Start the queue workers before loadDiscordMain: they wait for the main client on their
  // own, and loadDiscordMain's startup routines (e.g. the presence update) round-trip through
  // these queues - awaiting the workers after it would deadlock the boot.
  const workersStarted = initializeDiscordQueueWorkers()
  await loadDiscordMain()
  await workersStarted
  await loadDiscordSlave()
  stopRewardsWorker?.()
  stopRewardsWorker = startRewardsWorker()

  process.on('SIGINT', gracefulShutdown)
  process.on('SIGTERM', gracefulShutdown)
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  await main()
}
