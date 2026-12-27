import { BaseClass } from '@gmod/shared/BaseClass.js'
import { Team } from './Team.js'
import prisma from '@gmod/infra-prisma'
import { getUserFromDiscordID, getUserFromSteamID64 } from '@gmod/domain-user/User.js'
import { isErasureBlocked } from '@gmod/domain-user/privacy.js'
import { getServerFromID, type Server } from '@gmod/domain-server/Server.js'
import redis from '@gmod/infra-redis'
import { LogLevel } from '../../utils/logger.js'
import { Position } from './Position.js'
import { Angle } from './Angle.js'
import { CustomValues } from './CustomValues.js'
import { recordPlayerCustomValues } from '@gmod/domain-server/customValueSettings.js'
import { formatCustomValue, numericCustomValue, type CustomValue } from '../../utils/customValues.js'
import { getTranslate } from '../../utils/localizations.js'
import { secToTime } from '../../utils/discordFormat.js'
import { type WSSendToServerData, wsSendToServerQueue } from '@gmod/infra-websocket/queues.js'
import {
  enqueueDiscordGuildRemoveSyncRoles,
  enqueueDiscordGuildSyncBan,
  enqueueUpdateDiscordTeamRole,
  enqueueUpdatePlayerUserGroup,
} from '@gmod/infra-bullmq/discordQueueAdapters.js'

export interface PlayerGmodInterface {
  steamID: string
  steamID64: string
  connectTime: number
  kills: number
  customValues: CustomValues
  deaths: number
  team: Team
  name: string
  userGroup: string
  position: Position
  angle: Angle
  fps: number | null
  ping: number | null
  adjustedTime: number | null
  branch: string | null
  timeLastTeamChange: number | null
}

export class PlayerGmod extends BaseClass implements PlayerGmodInterface {
  public readonly steamID: string
  public readonly steamID64: string
  public connectTime: number
  public kills: number
  public customValues: CustomValues
  public deaths: number
  public team: Team
  public name: string
  public userGroup: string
  public position: Position
  public angle: Angle
  public fps: number
  public ping: number
  public adjustedTime: number
  public branch: string
  public timeLastTeamChange: number

  constructor(obj: PlayerGmodInterface, throwMissing = true) {
    super()

    this.checkMissingAndThrow(
      obj,
      {
        steamID: 'string',
        steamID64: 'string',
        connectTime: 'number',
        kills: 'number',
        customValues: 'object',
        deaths: 'number',
        team: 'object',
        name: 'string',
        userGroup: 'string',
        position: 'object',
        angle: 'object',
      },
      throwMissing,
    )

    this.steamID = obj.steamID
    this.steamID64 = obj.steamID64
    this.connectTime = obj.connectTime
    this.kills = obj.kills
    this.customValues = new CustomValues(obj.customValues)
    this.deaths = obj.deaths
    this.team = new Team(obj.team, throwMissing)
    this.name = obj.name
    this.userGroup = obj.userGroup
    this.position = new Position(obj.position, throwMissing)
    this.angle = new Angle(obj.angle, throwMissing)
    this.fps = obj.fps || 0
    this.ping = obj.ping || 0
    this.adjustedTime = obj.adjustedTime || 0
    this.branch = obj.branch || 'unknown'
    this.timeLastTeamChange = obj.timeLastTeamChange || 0
  }

  /** Fills a template; `{cv.key}` reads a custom value, formatted by the caller or with the default format. */
  getStringFromString(
    str: string,
    formatValue: (key: string, value: CustomValue) => string = (key, value) => formatCustomValue(key, value, 'en'),
  ) {
    // Custom values first: a player name that contains `{cv.…}` must stay text.
    return str
      .replace(/{cv\.([^{}\s]{1,64})}/g, (_, key: string) =>
        Object.hasOwn(this.customValues, key) ? formatValue(key, this.customValues[key]) : '',
      )
      .replace(/{name}/g, this.name)
      .replace(/{steamID64}/g, this.steamID64)
      .replace(/{team}/g, this.team.getName())
      .replace(/{userGroup}/g, this.userGroup)
      .replace(/{connectTime}/g, secToTime(this.connectTime))
      .replace(/{timeLastTeamChange}/g, secToTime(this.timeLastTeamChange))
      .replace(/{kills}/g, this.kills.toString())
      .replace(/{deaths}/g, this.deaths.toString())
      .replace(/{position}/g, this.position.toString())
      .replace(/{angle}/g, this.angle.toString())
      .replace(/{fps}/g, this.fps.toString())
      .replace(/{ping}/g, this.ping.toString())
      .replace(/{adjustedTime}/g, this.adjustedTime.toString())
      .replace(/{branch}/g, this.branch)
  }

  async getDiscordID() {
    const user = await getUserFromSteamID64(this.steamID64)
    return user ? user.getDiscordID() : null
  }

  async getLogFormat(lang: string = 'en', level: LogLevel = LogLevel.MINIMAL, listArg: string[] = []) {
    const dscList = []

    switch (level) {
      case LogLevel.MINIMAL:
        dscList.push((await getTranslate('steamID64', lang)) + ': `' + this.steamID64 + '`')
        dscList.push((await getTranslate('name', lang)) + ': `' + this.name + '`')
        break
      case LogLevel.NORMAL:
        dscList.push((await getTranslate('steamID64', lang)) + ': `' + this.steamID64 + '`')
        dscList.push((await getTranslate('name', lang)) + ': `' + this.name + '`')
        dscList.push((await getTranslate('team', lang)) + ': `' + this.team.getName() + '`')
        break
      case LogLevel.CUSTOM:
        // listArg holds field names to log (e.g. ['kills', 'deaths']) - `for...of` is required to
        // iterate its values; `for...in` would iterate array indices ('0', '1', ...) instead,
        // which never match a real field on this instance.
        for (const arg of listArg) {
          dscList.push((await getTranslate(arg, lang)) + ': `' + this[arg] + '`')
        }
        break
    }

    return dscList.join('\n')
  }

  async saveTeamTime(serverID: string) {
    if (await isErasureBlocked(undefined, this.steamID64)) return
    if (!this.timeLastTeamChange || this.timeLastTeamChange === 0) return

    try {
      const saved = await prisma.gm_server_stat_team_time.create({
        data: {
          serverID,
          steamID64: this.steamID64,
          team: this.team.getName(),
          teamID: this.team.getID(),
          time: this.timeLastTeamChange,
        },
      })
      if (await isErasureBlocked(undefined, this.steamID64)) {
        await prisma.gm_server_stat_team_time.deleteMany({ where: { id: saved.id } })
      }
    } catch (error) {
      console.error(error)
      throw error
    }
  }

  async saveServerStat(serverID: string) {
    if (await isErasureBlocked(undefined, this.steamID64)) return
    try {
      const { connectTime, kills, deaths, customValues, userGroup, steamID64, name } = this
      const customValuesString = JSON.stringify(customValues)

      const player = await prisma.gm_server_stat.findFirst({
        where: {
          steam_id: steamID64,
          server_id: serverID,
        },
      })

      let saved: { updatedAt: Date }
      if (player) {
        saved = await prisma.gm_server_stat.update({
          where: {
            server_id_steam_id: {
              steam_id: steamID64,
              server_id: serverID,
            },
          },
          data: {
            rank: userGroup,
            name,
            total_time: player.total_time + connectTime,
            total_kill: player.total_kill + kills,
            total_death: player.total_death + deaths,
            custom_values: customValuesString,
          },
        })
      } else {
        saved = await prisma.gm_server_stat.create({
          data: {
            steam_id: steamID64,
            server_id: serverID,
            rank: userGroup,
            name,
            total_time: connectTime,
            total_kill: kills,
            total_death: deaths,
            custom_values: customValuesString,
            last_connect: new Date(),
            first_join: new Date(),
          },
        })
      }
      await this.recordCustomValues(serverID)
      if (await isErasureBlocked(undefined, steamID64)) {
        await prisma.gm_server_stat.deleteMany({
          where: { server_id: serverID, steam_id: steamID64, updatedAt: saved.updatedAt },
        })
      }
    } catch (error) {
      console.error(error)
      throw error
    }
  }

  /** Ranked values belong to the statistics row: they follow it, erasure included. A failure never loses the row. */
  private async recordCustomValues(serverID: string) {
    const values = Object.entries(this.customValues as Record<string, CustomValue>).map(([key, value]) => ({
      key,
      numeric: numericCustomValue(value),
    }))
    try {
      await recordPlayerCustomValues(serverID, this.steamID64, values)
    } catch (error) {
      console.error('Custom values could not be recorded', error)
    }
  }

  async saveServerStatSession(serverID: string) {
    if (await isErasureBlocked(undefined, this.steamID64)) return
    const { connectTime, deaths, kills, customValues, steamID64 } = this

    const saved = await prisma.gm_server_stat_session.create({
      data: {
        serverID,
        steamID64,
        time: connectTime,
        deaths,
        kills,
        customValues: JSON.stringify(customValues),
      },
    })
    if (await isErasureBlocked(undefined, steamID64)) {
      await prisma.gm_server_stat_session.deleteMany({ where: { id: saved.id } })
    }
  }
}

export async function updateDiscordTeamRole(server: Server, steamID64: string, teamName: string | null) {
  if (await isErasureBlocked(undefined, steamID64)) return
  await enqueueUpdateDiscordTeamRole({
    serverID: server.getID(),
    steamID64,
    teamName,
  })
}

export async function updatePlayerUserGroup(server: Server, steamID64: string, userGroup: string) {
  if (await isErasureBlocked(undefined, steamID64)) return
  try {
    const player = await prisma.gm_server_stat.findFirst({
      where: {
        steam_id: steamID64,
        server_id: server.getID(),
      },
    })

    if (player) {
      await prisma.gm_server_stat.update({
        where: {
          server_id_steam_id: {
            steam_id: steamID64,
            server_id: server.getID(),
          },
        },
        data: {
          rank: userGroup,
        },
      })

      await enqueueUpdatePlayerUserGroup({
        serverID: server.getID(),
        steamID64,
        userGroup,
      })
    }
  } catch (error) {
    console.error(error)
    throw error
  }
}

export async function removeDiscordSync(discordID: string) {
  try {
    const user = await getUserFromDiscordID(discordID)
    if (!user || !user.steamID64) return

    const serversStat = await prisma.gm_server_stat.findMany({
      where: {
        steam_id: user.steamID64,
      },
    })

    const guildsDone: string[] = []

    for (const serverStat of serversStat) {
      const server = await getServerFromID(serverStat.server_id)
      if (!server) continue

      const guildID = server.getGuildID()

      // don't do the same guild twice
      if (guildsDone.includes(guildID)) continue
      guildsDone.push(guildID)

      // get team roles
      const teamRoles = await server.getSyncTeamRoles()

      // get sync roles
      const syncRoles = await server.getSyncRoles()

      // get verif roles
      const verifyRoles = await prisma.gm_guild_verify_role.findMany({
        where: {
          guildID,
        },
      })

      const candidateRoleIDs = [
        ...new Set([
          ...teamRoles.map((role) => role.roleID),
          ...syncRoles.map((role) => role.roleID),
          ...verifyRoles.map((role) => role.roleID),
        ]),
      ]

      // remove synced roles and regive default role, done inside the discord bot process
      await enqueueDiscordGuildRemoveSyncRoles(guildID, discordID, candidateRoleIDs)
    }
  } catch (error) {
    console.error(error)
    // skip the error
  }

  return
}

export async function removeServerSync(steamID64: string) {
  try {
    const serversStat = await prisma.gm_server_stat.findMany({
      where: {
        steam_id: steamID64,
      },
    })

    for (const serverStat of serversStat) {
      const server = await getServerFromID(serverStat.server_id)
      if (!server) continue

      await prisma.gm_server_stat.update({
        where: {
          server_id_steam_id: {
            steam_id: steamID64,
            server_id: server.getID(),
          },
        },
        data: {
          rank: 'user',
        },
      })

      await wsSendToServerQueue.add('wsSendToServer', {
        id: server.getID(),
        data: {
          method: 'wsPlayerUpdateGroup',
          steamID64: steamID64,
          group: serverStat.rank,
          add: false,
        },
      } as WSSendToServerData)
    }
  } catch (error) {
    console.error(error)
    // skip the error
  }

  return
}

export async function changeLinkCheckDiscordBan(oldDiscordIDS: string[], newDiscordID: string) {
  try {
    const dscGuilds = await prisma.gm_guild_member.findMany({
      where: {
        user_id: {
          in: oldDiscordIDS,
        },
      },
    })

    for (const dscGuild of dscGuilds) {
      await enqueueDiscordGuildSyncBan(dscGuild.guild_id, oldDiscordIDS, newDiscordID)
    }
  } catch (error) {
    console.error(error)
    // skip the error
  }

  return
}
