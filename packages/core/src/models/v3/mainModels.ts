import redis from '@gmod/infra-redis'
import { statusRoutine } from '@gmod/domain-server/Server.js'
import { givePremiumRoleOfMainGuild } from '@gmod/domain-guild/discordModels.js'
import prisma from '@gmod/infra-prisma'
import { lastGmodIntegrationTag } from '../../utils/tools.js'
import { enqueueMainClientSetPresence } from '@gmod/infra-bullmq/discordQueueAdapters.js'

export async function getStats() {
  // Previous payloads do not include the total of registered Steam and Discord accounts.
  const redisKey = 'stats:v3'
  const redisStat = await redis.get(redisKey)
  if (redisStat !== null) {
    return JSON.parse(redisStat)
  }

  const usersCount = await prisma.users.count()
  const memberCount =
    (
      await prisma.gm_guild.aggregate({
        _sum: {
          member: true,
        },
      })
    )._sum.member || 0
  const guildCount = await prisma.gm_guild.count()
  const serverCount = await prisma.gm_server.count()
  const verifiedUserCount = await prisma.gm_user.count({
    where: {
      AND: [{ steam: { not: null } }, { steam: { not: '' } }],
    },
  })
  const [discordUserCount, steamUserCount] = await Promise.all([prisma.gm_user.count(), prisma.gm_user_steam.count()])

  const stats = {
    verifyUser: verifiedUserCount,
    user: memberCount + usersCount,
    totalUsers: discordUserCount + steamUserCount,
    guild: guildCount,
    server: serverCount,
  }

  await redis.set(redisKey, JSON.stringify(stats), 'EX', 120)

  return stats
}

export async function routineUpdateStatus() {
  const botStatusList = [
    // Same total as the website: Discord members of every community plus recorded players, so not unique people.
    async function userCount(stat: any) {
      return `${stat.user.toLocaleString()} users`
    },
    function guildCount(stat: any) {
      return `${stat.guild.toLocaleString()} guilds`
    },
    function serverCount(stat: any) {
      return `${stat.server.toLocaleString()} servers`
    },
    function version() {
      return lastGmodIntegrationTag
    },
  ]

  let lastStatusID = 0

  // Never throws: a failed presence update (Redis down, reply timeout) must not take the bot
  // process down - a crash loop re-logs the bot in on every restart and burns its Gateway sessions.
  async function updateStatus() {
    try {
      const stats = await getStats()
      const status = botStatusList[lastStatusID]
      lastStatusID = (lastStatusID + 1) % botStatusList.length

      await enqueueMainClientSetPresence(await status(stats), 3)
    } catch (error) {
      console.error('Error updating bot status:', error)
    }
  }

  // every 30s update the bot status
  setInterval(updateStatus, 30000)
  await updateStatus()
}

export async function routineServerStatusRefresh() {
  async function refresh() {
    try {
      await statusRoutine()
    } catch (error) {
      console.error('Error refreshing server statuses:', error)
    }
  }
  setInterval(refresh, 30000)
  await refresh()
}

function routPremiumRoleOfMainGuild() {
  givePremiumRoleOfMainGuild()
    .then((synced) => {
      if (!synced) {
        console.error('Error checking premium')
      } else {
        console.log('Premium checked')
      }
    })
    .catch((error) => {
      console.error('Error checking premium:', error)
    })
}

export async function routinePremiumRoleOfMainGuild() {
  setInterval(routPremiumRoleOfMainGuild, 60000)
  routPremiumRoleOfMainGuild()
}
