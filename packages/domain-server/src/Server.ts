import { BaseClass } from '@gmod/shared/BaseClass.js'
import { generateToken } from '@gmod/shared/generateToken.js'
import redis from '@gmod/infra-redis'
import { gmLog } from '@gmod/shared/logger.js'
import { ChannelType, type Webhook } from 'discord.js'
import prisma from '@gmod/infra-prisma'
import { getErasedSteamIDs, isErasureBlocked } from '@gmod/infra-prisma/privacy.js'
import { gm_server_logs_triggers_action, gm_server_logs_triggers_operator } from '@gmod/infra-prisma/enums.js'
import type { Prisma, gm_server_logs_triggers, gm_server_sync_chat_filter } from '@gmod/infra-prisma/client.js'
import { type WSSendToServerData, wsSendToServerQueue } from '@gmod/infra-websocket/queues.js'
import { ServerStatusChannel } from './ServerStatusChannel.js'
import { buildDiscordStatusMessage, resolveDiscordGuildClient } from './discordBridge.js'
import {
  cachedPermissionFingerprint,
  clearPermissionPause,
  isDiscordPermissionError,
  permissionPauseState,
  recordPermissionDenied,
} from './discordPermissionPause.js'
import { getServerPlayerAccess } from './playerAccess.js'
import {
  resolveGuildAccess,
  assertQuota,
  assertServerSettingChange,
  effectiveServerSetting,
  limitResources,
  serverSettingCapability,
} from '@gmod/domain-access/index.js'

const serverSettings: Record<string, any> = {
  maintenance_whitelist_role: {
    defaultValue: '',
    acceptedValues: null,
  },
  sync_role_direction: {
    defaultValue: 'gmod-to-discord',
    acceptedValues: ['both', 'gmod-to-discord', 'discord-to-gmod'],
  },
  syncChatDirection: {
    defaultValue: 'gmodToDiscord',
    acceptedValues: ['both', 'gmodToDiscord', 'discordToGmod'],
  },
  log_hide_ip: {
    defaultValue: false,
    acceptedValues: [true, false],
  },
  log_include_file: {
    defaultValue: false,
    acceptedValues: [true, false],
  },
  sync_pseudo_direction: {
    defaultValue: 'gmod-to-discord',
    acceptedValues: ['disable', 'both', 'gmod-to-discord', 'discord-to-gmod'],
  },
  pseudoFormat: {
    defaultValue: '{rolePrefix} - {plyName}',
    freeValues: true,
  },
  show_player_list_status: {
    defaultValue: false,
    acceptedValues: [true, false],
    onChange: async (server: Server) => {
      await server.editStatusChannelAndMessage(await server.getStatusData())
    },
  },
  chat_sync_relay_all: {
    defaultValue: true,
    acceptedValues: [true, false],
  },
  sync_chat_prevent_ping: {
    defaultValue: true,
    acceptedValues: [true, false],
  },
  status_player_list_format: {
    defaultValue: '{connectTime} - {name}',
    freeValues: true,
    onChange: async (server: Server) => {
      await server.editStatusChannelAndMessage(await server.getStatusData())
    },
  },
  show_status_chart: {
    defaultValue: false,
    acceptedValues: [true, false],
    onChange: async (server: Server) => {
      await server.editStatusChannelAndMessage(await server.getStatusData())
    },
  },
  // in game settings
  // Punishment
  // gmInte.config.syncBan = true // If true, the addon will sync gmod bans with discord bans (and vice versa)
  // gmInte.config.syncTimeout = false // If true, the addon will sync gmod timeouts with discord timeouts (and vice versa)
  // gmInte.config.syncKick = false // If true, the addon will sync gmod kicks with discord kicks (and vice versa)
  ig_syncBan: {
    defaultValue: true,
    acceptedValues: [true, false],
  },
  ig_syncTimeout: {
    defaultValue: false,
    acceptedValues: [true, false],
  },
  ig_syncKick: {
    defaultValue: false,
    acceptedValues: [true, false],
  },
  // Ban
  // gmInte.config.filterOnBan = true // If true, the addon will filter the players according to their ban status
  ig_filterOnBan: {
    defaultValue: true,
    acceptedValues: [true, false],
  },
  // Materials
  // gmInte.config.redownloadMaterials = false // If true, the addon will redownload the materials of the addon (useful if you have a problem with the materials)
  ig_redownloadMaterials: {
    defaultValue: false,
    acceptedValues: [true, false],
  },
  // Debug & Development
  // gmInte.config.debug = false // If true, the addon will show debug informations in the console
  ig_debug: {
    defaultValue: false,
    acceptedValues: [true, false],
  },
  // Security
  // gmInte.config.forcePlayerLink = false // If true, the addon will force the players to link their discord account to their steam account before playing
  // gmInte.config.verifyOnJoin = false // If true, the addon will verify the players when they join the server or on player ready
  // gmInte.config.verifyOnReadyKickTime = 600 // The time in seconds before kicking a player that is not verified (0 to disable)
  // gmInte.config.verifyFamilySharing = false // If true, the addon will verify the family sharing of the players
  // gmInte.config.clientBranch = "any" // The branch of the addon that the clients should use (none, dev, prerelease, x86-64)
  ig_forcePlayerLink: {
    defaultValue: false,
    acceptedValues: [true, false],
  },
  ig_verifyOnJoin: {
    defaultValue: false,
    acceptedValues: [true, false],
  },
  ig_verifyOnReadyKickTime: {
    defaultValue: 600,
    acceptedValues: null,
  },
  ig_verifyFamilySharing: {
    defaultValue: false,
    acceptedValues: [true, false],
  },
  ig_clientBranch: {
    defaultValue: 'any',
    acceptedValues: ['none', 'dev', 'prerelease', 'x86-64', 'any'],
  },
  // Other
  // gmInte.config.supportLink = "" // The link of your support (shown when a player do not have the requiments to join the server)
  // gmInte.config.maintenance = false // If true, the addon will only allow the players with the "gmod-integration.maintenance" permission to join the server
  // gmInte.config.language = "en" // The language of the addon (en, fr, de, es, it, tr, ru)
  // gmInte.config.logTimestamp = "%H:%M:%S" // The timestamp format of the logs
  // gmInte.config.adminRank = {
  //     // How can edit the configuration of the addon / bypass the maintenance mode
  //     ["superadmin"] = true,
  // }
  ig_supportLink: {
    defaultValue: '',
    acceptedValues: null,
  },
  ig_maintenance: {
    defaultValue: false,
    acceptedValues: [true, false],
  },
  ig_language: {
    defaultValue: 'en',
    acceptedValues: ['en', 'fr', 'de', 'es', 'it', 'tr', 'ru'],
  },
  ig_logTimestamp: {
    defaultValue: '%H:%M:%S',
    acceptedValues: null,
  },
  ig_adminRank: {
    defaultValue: {
      superadmin: true,
    },
    acceptedValues: null,
  },
}

export class Server extends BaseClass {
  public token: string
  public id: string
  public guild: string
  public name: string
  public ip: string
  public port: string
  public image: string
  public verified: boolean
  public publicTempToken: string
  public description: string
  public isPublic: boolean

  constructor(obj: any) {
    super()
    this.token = obj.token
    this.id = obj.id
    this.guild = obj.guild
    this.name = obj.name
    this.ip = obj.ip
    this.port = obj.port
    this.image = obj.image
    this.verified = obj.verified
    this.publicTempToken = obj.publicTempToken
    this.description = obj.description
    this.isPublic = obj.isPublic
  }

  async isPremium() {
    return (await resolveGuildAccess(this.guild)).premium
  }

  async saveIGSettings(settings: Record<string, any>) {
    for (const setting in settings) {
      await this.setSetting('ig_' + setting, settings[setting]).catch(() => {})
    }
  }

  async getStatusChannel(): Promise<ServerStatusChannel | null> {
    return await ServerStatusChannel.get(this)
  }

  async putStatusChannel(channelID: string, format: string): Promise<ServerStatusChannel | null> {
    return await ServerStatusChannel.update(this, channelID, format)
  }

  async deleteStatusChannel(): Promise<void> {
    return await ServerStatusChannel.delete(this)
  }

  async postStatusChannel(channelID: string, format: string): Promise<ServerStatusChannel | null> {
    return await ServerStatusChannel.create(this, channelID, format)
  }

  async getAllSettings(evenNotSet: boolean = false) {
    const settings = await prisma.gm_server_settings.findMany({
      where: {
        serverID: this.id,
      },
    })

    const data: Record<string, any> = {}

    if (evenNotSet) {
      // `data` was just created empty and each key of serverSettings is only visited once in
      // this loop, so `data[setting]` is always unset here - no existence check is needed.
      for (const setting in serverSettings) {
        data[setting] = serverSettings[setting].defaultValue
      }
    }

    for (const setting of settings) {
      data[setting.setting] = setting.value
      if (serverSettings[setting.setting] && serverSettings[setting.setting].acceptedValues) {
        if (
          serverSettings[setting.setting].acceptedValues.includes(true) ||
          serverSettings[setting.setting].acceptedValues.includes(false)
        ) {
          if (setting.value === '0' || setting.value === 'false') data[setting.setting] = false
          if (setting.value === '1' || setting.value === 'true') data[setting.setting] = true
        }
      }
    }

    return data
  }

  async getAllIGSettings() {
    const allSettings = await this.getAllSettings(true)
    const igSettings: Record<string, any> = {}
    for (const setting in allSettings) {
      if (setting.startsWith('ig_')) {
        igSettings[setting] = allSettings[setting]
      }
    }
    return igSettings
  }

  async getSetting(setting: string) {
    if (!serverSettings[setting]) {
      throw new Error('Setting not found')
    }

    const redisKey = `server:${this.id}:setting:${setting}`
    const redisData = await redis.get(redisKey)
    if (redisData) {
      return JSON.parse(redisData)
    }

    const result = await prisma.gm_server_settings.findFirst({
      where: {
        serverID: this.id,
        setting,
      },
    })

    if (result) {
      let rtnValue: any = result.value
      if (serverSettings[setting].acceptedValues) {
        if (
          serverSettings[setting].acceptedValues.includes(true) ||
          serverSettings[setting].acceptedValues.includes(false)
        ) {
          if (rtnValue === '0' || rtnValue === 'false') rtnValue = false
          if (rtnValue === '1' || rtnValue === 'true') rtnValue = true
        }
      }

      await redis.set(redisKey, JSON.stringify(rtnValue), 'EX', 10)
      return rtnValue
    }

    return serverSettings[setting].defaultValue
  }

  async getEffectiveSetting(setting: string) {
    const stored = await this.getSetting(setting)
    return serverSettingCapability(setting)
      ? effectiveServerSetting(await resolveGuildAccess(this.guild), setting, stored)
      : stored
  }

  async setSetting(setting: string, value: any, source: string = 'unknow') {
    if (!serverSettings[setting]) {
      throw new Error('Setting not found')
    }

    const previousValue = await this.getSetting(setting)

    if (
      !serverSettings.freeValues &&
      serverSettings[setting].acceptedValues &&
      !serverSettings[setting].acceptedValues.includes(value)
    ) {
      throw new Error('Invalid value')
    }

    if (serverSettingCapability(setting))
      assertServerSettingChange(await resolveGuildAccess(this.guild), setting, value, previousValue)

    const result = await prisma.gm_server_settings.findFirst({
      where: {
        serverID: this.id,
        setting,
      },
    })

    if (typeof value === 'object' && value !== null) {
      value = JSON.stringify(value)
    } else {
      value = value.toString()
    }

    if (result) {
      await prisma.gm_server_settings.update({
        where: {
          serverID_setting: {
            serverID: this.id,
            setting,
          },
        },
        data: {
          value,
        },
      })
    } else {
      await prisma.gm_server_settings.create({
        data: {
          serverID: this.id,
          setting,
          value,
        },
      })
    }

    await redis.del(`server:${this.id}:setting:${setting}`)

    const isDashboardStatusSetting =
      source === 'dashboard' &&
      (setting === 'show_player_list_status' ||
        setting === 'status_player_list_format' ||
        setting === 'show_status_chart')

    if (serverSettings[setting].onChange && !isDashboardStatusSetting) {
      await serverSettings[setting].onChange(this, previousValue, value)
    }

    if (source == 'dashboard' && setting.startsWith('ig_')) {
      await wsSendToServerQueue.add('wsSendToServer', {
        id: this.getID(),
        data: {
          method: 'wsEditSetting',
          setting: setting,
          value: value,
        },
      } as WSSendToServerData)
    }

    return {
      value: await this.getSetting(setting),
    }
  }

  async getGmodToDiscordFilter(): Promise<gm_server_sync_chat_filter[]> {
    const redisKey = `server:${this.id}:gmodToDiscordFilter`
    const redisData = await redis.get(redisKey)

    if (redisData) {
      return JSON.parse(redisData)
    }

    // findMany() always resolves to an array (never null), so no falsy fallback is needed here.
    const result = await prisma.gm_server_sync_chat_filter.findMany({
      where: {
        serverID: this.id,
      },
    })

    await redis.set(redisKey, JSON.stringify(result), 'EX', 60)
    return result
  }

  async getStatusChannelAndMessage() {
    return prisma.gm_status.findFirst({
      where: {
        server: this.id,
      },
    })
  }

  async getStatusData() {
    return prisma.gm_server_status.findFirst({
      where: {
        id: this.getID(),
        updatedAt: {
          gt: new Date(new Date().getTime() - 6 * 60 * 1000),
        },
      },
    })
  }

  isValidToken(token: string) {
    return this.token === token
  }

  getName() {
    return this.name
  }

  getID() {
    return this.id
  }

  getGuildID() {
    return this.guild
  }

  getPublicToken() {
    return this.publicTempToken
  }

  getToken() {
    return this.token
  }

  async regeneratePublicTempToken() {
    this.publicTempToken = generateToken(16)
    await prisma.gm_server.update({
      where: {
        id: this.id,
      },
      data: {
        publicTempToken: this.publicTempToken,
      },
    })
  }

  async regenerateToken() {
    this.token = generateToken(16)
    await prisma.gm_server.update({
      where: {
        id: this.id,
      },
      data: {
        token: this.token,
      },
    })
  }

  async getServerStatusButtons() {
    return prisma.gm_status_button.findMany({
      where: {
        server: this.getID(),
        enable: true,
      },
    })
  }

  async getEffectiveStatusButtons() {
    const [access, buttons] = await Promise.all([
      resolveGuildAccess(this.guild),
      prisma.gm_status_button.findMany({ where: { server: this.id }, orderBy: { id: 'asc' } }),
    ])
    return limitResources(access, 'status.buttons', buttons).filter((button) => button.enable)
  }

  async getBotInstance() {
    return await resolveDiscordGuildClient(this.guild)
  }

  async getDiscordGuild() {
    const dscClient = await this.getBotInstance()
    const guild = await dscClient.guilds.fetch(this.guild)
    if (!guild) {
      throw new Error('Guild not found')
    }
    return guild
  }

  async deleteStatus() {
    const status = await this.getStatusChannelAndMessage()
    if (!status) return

    try {
      // getDiscordGuild() either returns a truthy guild or throws - never returns falsy.
      const guild = await this.getDiscordGuild()

      const channel = guild.channels.cache.get(status.channel)
      if (!channel) return

      if (channel.isTextBased()) {
        const message = await channel.messages.fetch(status.message)
        if (message) await message.delete()
      }
    } catch (error) {
      // skip
    }

    // force delete the status from the database
    await prisma.gm_status.delete({
      where: {
        server: this.getID(),
      },
    })

    return status
  }

  async createStatus(channelID: string) {
    const guild = await this.getDiscordGuild()

    if (!channelID) {
      throw new Error('Channel ID is required')
    }

    const channel = guild.channels.cache.get(channelID)
    if (!channel) throw new Error('Channel not found')
    if (!channel.isSendable()) throw new Error('Channel is not sendable')

    const msgData = await this.getStatusData()
    const embed = await buildDiscordStatusMessage(this, msgData, guild.preferredLocale)
    const message = await channel.send(embed)

    return prisma.gm_status.create({
      data: {
        server: this.getID(),
        message: message.id,
        channel: channel.id,
      },
    })
  }

  async editStatusChannelAndMessage(msgData: any): Promise<boolean> {
    const serverStatusInfo = await this.getStatusChannelAndMessage()
    if (!serverStatusInfo) {
      gmLog('status', `Status channel not found for server ${this.getID()}`, true)
      return false
    }

    // Set once the guild is known: from then on a permission denial pauses this message.
    let pauseScope: string | null = null
    let fingerprint = 'unknown'
    try {
      const dscClient = await this.getBotInstance()
      let guild
      try {
        guild = await dscClient.guilds.fetch(this.getGuildID())
      } catch (err: any) {
        if (err.code === 10004) {
          // Guild no longer exists or bot has been kicked
          gmLog('status', `Guild ${this.getGuildID()} unknown – cleaning up status record.`, true)
          await prisma.gm_status.delete({ where: { server: this.getID() } })
          return false
        }
        throw err
      }
      if (!guild) {
        gmLog('status', `Guild fetch returned null for server ${this.getID()}`, true)
        return false
      }

      // Discord already refused this message to the bot's current permissions: wait until they change.
      const scope = `status:${this.getID()}:${serverStatusInfo.channel}:${serverStatusInfo.message}`
      fingerprint = cachedPermissionFingerprint(guild, serverStatusInfo.channel)
      const pause = await permissionPauseState(scope, fingerprint)
      if (pause === 'paused') return false
      pauseScope = scope

      let channel
      try {
        channel = await dscClient.channels.fetch(serverStatusInfo.channel)
      } catch (err: any) {
        if (err.code === 10003) {
          // channel deleted or otherwise not found
          gmLog('status', `Channel ${serverStatusInfo.channel} no longer exists – removing record.`, true)
          await prisma.gm_status.delete({ where: { server: this.getID() } })
          return false
        }
        throw err
      }

      if (!channel) {
        gmLog('status', `Channel not found for server ${this.getID()}`, true)
        return false
      }

      let message
      if (!channel.isTextBased()) {
        gmLog('status', `Channel is not text based for server ${this.getID()}`, true)
        return false
      }

      // is message exists?
      try {
        message = await channel.messages.fetch(serverStatusInfo.message)
      } catch (err: any) {
        if (err.code === 10008) {
          // Message deleted or otherwise not found
          gmLog('status', `Message ${serverStatusInfo.message} no longer exists – removing record.`, true)
          await prisma.gm_status.delete({ where: { server: this.getID() } })
          return false
        }
        // Missing Access (50001) keeps the record: the message resumes once the bot may see it again.
        throw err
      }

      if (!message) {
        gmLog('status', `Message not found for server ${this.getID()}`, true)
        return false
      }

      // is same author?
      if (message.author.id !== dscClient.user?.id) {
        gmLog('status', `Message author is not the bot for server ${this.getID()}`, true)
        return false
      }

      const lang = guild.preferredLocale
      const newMsgContent = await buildDiscordStatusMessage(this, msgData, lang)
      await message.edit(newMsgContent)
      if (pause === 'retry') {
        await clearPermissionPause(scope)
        gmLog('status', `Status message of server ${this.getID()} resumed: Discord accepts the edit again.`)
      }
      return true
    } catch (error: any) {
      if (
        error?.message === 'Discord guild client resolver is not configured' ||
        error?.message === 'Discord status message builder is not configured'
      ) {
        return false
      }

      if (pauseScope && isDiscordPermissionError(error)) {
        const recheck = await recordPermissionDenied(pauseScope, fingerprint)
        gmLog(
          'status',
          `Discord refused the status message of server ${this.getID()} (code ${error.code}). ` +
            `Paused until the bot's permissions in the channel change` +
            (recheck ? `, or until ${recheck.toISOString()}.` : '.'),
        )
        return false
      }

      gmLog('status', `Error updating status message for server ${this.getID()}: ${error.message}`, true)
      console.error(error)
      return false
    }
  }

  async saveStatus(
    ip: string,
    port: number,
    hostname: string,
    map: string,
    gameMode: string,
    players: number,
    maxPlayers: number,
    uptime: number,
    playersList: any,
  ) {
    const incomingPlayers: any[] = Array.isArray(playersList) ? playersList : []
    const incomingIDs = incomingPlayers
      .map((player) => player?.steamID64)
      .filter((id): id is string => typeof id === 'string' && !!id)
    const erasedPlayers = await getErasedSteamIDs(incomingIDs)
    const visiblePlayers = incomingPlayers.filter((player) => !erasedPlayers.has(player?.steamID64))
    const serverStatus = await prisma.gm_server_status.findFirst({
      where: {
        id: this.getID(),
      },
    })
    let saved: { updatedAt: Date }
    if (serverStatus) {
      saved = await prisma.gm_server_status.update({
        where: {
          id: this.getID(),
        },
        data: {
          ip,
          port,
          hostname,
          map,
          gameMode,
          players,
          maxPlayers,
          playersList: JSON.stringify(visiblePlayers),
        },
      })
    } else {
      saved = await prisma.gm_server_status.create({
        data: {
          id: this.getID(),
          ip,
          port,
          hostname,
          map,
          gameMode,
          players,
          maxPlayers,
          playersList: JSON.stringify(visiblePlayers),
        },
      })
    }

    const newlyErased = await getErasedSteamIDs(
      visiblePlayers.map((player) => player?.steamID64).filter((id): id is string => typeof id === 'string' && !!id),
    )
    const currentPlayers = visiblePlayers.filter((player) => !newlyErased.has(player?.steamID64))
    if (currentPlayers.length !== visiblePlayers.length) {
      await prisma.gm_server_status.updateMany({
        where: { id: this.getID(), updatedAt: saved.updatedAt },
        data: { playersList: JSON.stringify(currentPlayers) },
      })
    }

    await prisma.gm_server_status_history.create({
      data: {
        serverID: this.getID(),
        players,
      },
    })
  }

  async getSyncChatChannel() {
    try {
      const redisKey = `server:${this.id}:syncChatChannel`
      const redisData = await redis.get(redisKey)
      if (redisData) {
        return JSON.parse(redisData)
      }

      const results = await prisma.gm_sync_chat.findFirst({
        where: {
          server: this.id,
        },
      })

      if (results) {
        await redis.set(redisKey, JSON.stringify(results), 'EX', 60)
        return results
      }

      return null
    } catch (error) {
      console.error(error)
      return null
    }
  }

  async getSyncRoles() {
    // findMany() always resolves to an array (never null), so no falsy fallback is needed here.
    return await prisma.gm_server_sync_roles.findMany({
      where: {
        serverID: this.id,
      },
    })
  }

  async getSyncTeamRoles() {
    return await prisma.gm_server_sync_team_roles.findMany({
      where: {
        serverID: this.id,
      },
    })
  }

  async getEffectiveSyncRoles() {
    const [access, rows] = await Promise.all([
      resolveGuildAccess(this.guild),
      prisma.gm_server_sync_roles.findMany({
        where: { serverID: this.id },
        orderBy: [{ createdAt: 'asc' }, { roleID: 'asc' }],
      }),
    ])
    return limitResources(access, 'sync.roles.rules', rows)
  }

  async getEffectiveSyncTeamRoles() {
    const [access, rows] = await Promise.all([
      resolveGuildAccess(this.guild),
      prisma.gm_server_sync_team_roles.findMany({
        where: { serverID: this.id },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
    ])
    return limitResources(access, 'sync.teams', rows)
  }

  async getEffectivePseudoRules() {
    const [access, rows] = await Promise.all([
      resolveGuildAccess(this.guild),
      prisma.gm_server_pseudo.findMany({
        where: { serverID: this.id },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
    ])
    return limitResources(access, 'sync.nicknames.rules', rows)
  }

  async saveUserConnectionInfo(steamID64: string, name: string) {
    if (await isErasureBlocked(undefined, steamID64)) return
    try {
      const player = await prisma.gm_server_stat.findFirst({
        where: {
          steam_id: steamID64,
          server_id: this.id,
        },
      })

      let saved: { updatedAt: Date }
      if (player) {
        saved = await prisma.gm_server_stat.update({
          where: {
            server_id_steam_id: {
              steam_id: steamID64,
              server_id: this.id,
            },
          },
          data: {
            name,
            total_connect: player.total_connect + 1,
          },
        })
      } else {
        saved = await prisma.gm_server_stat.create({
          data: {
            steam_id: steamID64,
            server_id: this.id,
            name,
            last_connect: new Date(),
            first_join: new Date(),
            custom_values: '{}',
          },
        })
      }
      if (await isErasureBlocked(undefined, steamID64)) {
        await prisma.gm_server_stat.deleteMany({
          where: { server_id: this.id, steam_id: steamID64, updatedAt: saved.updatedAt },
        })
      }
    } catch (error) {
      console.error(error)
      throw error
    }
  }

  async getServerPlayer(steamID64: string) {
    try {
      return await prisma.gm_server_stat.findFirst({
        where: {
          server_id: this.id,
          steam_id: steamID64,
        },
      })
    } catch (error) {
      console.error(error)
      return null
    }
  }

  async delete() {
    const serverToDelete = await prisma.gm_server.findFirst({
      where: {
        id: this.id,
      },
    })

    if (serverToDelete) {
      await prisma.gm_server.delete({
        where: {
          id: this.id,
        },
      })
    }

    return serverToDelete
  }

  async save() {
    const serverToSave = await prisma.gm_server.findFirst({
      where: {
        id: this.id,
      },
    })

    if (serverToSave) {
      await prisma.gm_server.update({
        where: {
          id: this.id,
        },
        data: {
          name: this.name,
          ip: this.ip,
          port: this.port,
          image: this.image,
          isPublic: this.isPublic,
          verified: this.verified,
          publicTempToken: this.publicTempToken,
          description: this.description,
        },
      })
    }
  }

  async findStatusButtons() {
    return prisma.gm_status_button.findMany({
      where: {
        server: this.id,
      },
    })
  }

  async findStatusButton(id: number) {
    return prisma.gm_status_button.findFirst({
      where: {
        id,
        server: this.id,
      },
    })
  }

  async createStatusButton() {
    const access = await resolveGuildAccess(this.guild)
    return prisma.$transaction(async (tx) => {
      await tx.gm_server.update({ where: { id: this.id }, data: { updatedAt: new Date() } })
      const used = await tx.gm_status_button.count({ where: { server: this.id } })
      assertQuota(access, 'status.buttons', used)
      return tx.gm_status_button.create({ data: { server: this.id } })
    })
  }

  async destroyStatusButton(id: number) {
    const statusButton = await prisma.gm_status_button.findFirst({
      where: {
        server: this.id,
        id,
      },
    })

    if (statusButton) {
      await prisma.gm_status_button.delete({
        where: {
          id,
          server: this.id,
        },
      })
    }

    return statusButton
  }

  async getScreenshotsChannel(admin: boolean = false) {
    return prisma.gm_server_screenshot_channels.findFirst({
      where: {
        server: this.getID(),
        adminCmd: admin,
      },
    })
  }

  async destroyScreenshotChannel() {
    const screenshotChannel = await this.getScreenshotsChannel()

    if (screenshotChannel) {
      try {
        const guild = await this.getDiscordGuild()

        const webhooks = await guild.fetchWebhooks()
        const webhookToDelete = webhooks.find((webhook: Webhook) => webhook.id === screenshotChannel.webhook)

        if (webhookToDelete) await webhookToDelete.delete()
      } catch (error) {
        // skip
      }
      await prisma.gm_server_screenshot_channels.delete({
        where: {
          server_adminCmd: {
            server: this.getID(),
            adminCmd: screenshotChannel.adminCmd,
          },
        },
      })
    }

    return screenshotChannel
  }

  async getLogsChannel() {
    return prisma.gm_server_logs_channel.findFirst({
      where: {
        serverID: this.id,
      },
    })
  }

  async getCachedLogsChannel() {
    const redisKey = `server:${this.id}:logsChannel`
    const redisData = await redis.get(redisKey)
    if (redisData) {
      return JSON.parse(redisData)
    }

    const logsChannel = await this.getLogsChannel()
    if (logsChannel) {
      await redis.set(redisKey, JSON.stringify(logsChannel), 'EX', 60)
    }

    return logsChannel
  }

  async destroyLogsChannel() {
    const logsChannel = await this.getLogsChannel()

    if (logsChannel) {
      try {
        const guild = await this.getDiscordGuild()

        const webhooks = await guild.fetchWebhooks()
        const webhookToDelete = webhooks.find((webhook: Webhook) => webhook.id === logsChannel.webhookID)
        if (webhookToDelete) await webhookToDelete.delete()
      } catch (error) {
        // skip
      }
      await redis.del(`server:${this.id}:logsChannel`)
      await prisma.gm_server_logs_channel.delete({
        where: {
          serverID: this.id,
        },
      })
    }

    return logsChannel
  }

  async createLogsChannel(channelID: string) {
    await this.destroyLogsChannel()

    const guild = await this.getDiscordGuild()

    const channel = guild.channels.cache.get(channelID)
    if (!channel || channel.type !== ChannelType.GuildText) throw new Error('Channel not found')

    const webhook = await channel.createWebhook({
      name: 'Server Logs',
    })

    if (!webhook) throw new Error('Webhook not created')

    await redis.del(`server:${this.id}:logsChannel`)
    return prisma.gm_server_logs_channel.create({
      data: {
        serverID: this.id,
        channelID,
        webhookID: webhook.id,
        webhookToken: webhook.token,
      },
    })
  }

  async getVoteChannel() {
    return prisma.gm_server_vote_channels.findFirst({
      where: {
        serverID: this.id,
      },
    })
  }

  async getPublicInformations() {
    return {
      id: this.id,
      name: this.name,
      image: this.image,
      vote: this.vote,
      guild: this.guild,
      verified: this.verified,
      description: this.description,
      ip: this.ip,
      port: this.port,
    }
  }

  async destroyVoteChannel() {
    const voteChannel = await this.getVoteChannel()

    if (voteChannel) {
      try {
        const guild = await this.getDiscordGuild()

        const webhooks = await guild.fetchWebhooks()
        const webhookToDelete = webhooks.find((webhook: Webhook) => webhook.id === voteChannel.webhookID)
        if (webhookToDelete) await webhookToDelete.delete()
      } catch (error) {
        // skip
      }

      await prisma.gm_server_vote_channels.delete({
        where: {
          channelID: voteChannel.channelID,
          serverID: this.id,
        },
      })
    }

    return voteChannel
  }

  async createVoteChannel(channelID: string) {
    await this.destroyVoteChannel()

    const guild = await this.getDiscordGuild()

    const channel = guild.channels.cache.get(channelID)
    if (!channel || channel.type !== ChannelType.GuildText) throw new Error('Channel not found')

    const webhook = await channel.createWebhook({
      name: 'Server Vote',
    })

    if (!webhook) throw new Error('Webhook not created')

    return prisma.gm_server_vote_channels.create({
      data: {
        serverID: this.id,
        channelID,
        webhookID: webhook.id,
        webhookToken: webhook.token,
      },
    })
  }

  async getDBPlayers() {
    return prisma.gm_server_stat.findMany({
      where: {
        server_id: this.id,
      },
    })
  }

  async getPlayerStats(steamID64: string) {
    return prisma.gm_server_stat.findFirst({
      where: {
        server_id: this.id,
        steam_id: steamID64,
      },
    })
  }

  async getPlayerAccess(steamID64: string) {
    return getServerPlayerAccess(this, steamID64)
  }

  async createScreenshotChannel(channelID: string) {
    await this.destroyScreenshotChannel()

    const guild = await this.getDiscordGuild()

    const channel = guild.channels.cache.get(channelID)
    if (!channel || channel.type !== ChannelType.GuildText) throw new Error('Channel not found')

    const webhook = await channel.createWebhook({
      name: 'Server Screenshots',
    })

    if (!webhook) throw new Error('Webhook not created')

    return prisma.gm_server_screenshot_channels.create({
      data: {
        server: this.id,
        channelID,
        webhook: webhook.id,
        token: webhook.token,
      },
    })
  }

  async getSyncChat() {
    return prisma.gm_sync_chat.findFirst({
      where: {
        server: this.id,
      },
    })
  }

  async destroySyncChat() {
    const syncChat = await this.getSyncChat()

    if (syncChat) {
      try {
        const guild = await this.getDiscordGuild()

        const webhooks = await guild.fetchWebhooks()
        const webhookToDelete = webhooks.find((webhook: Webhook) => webhook.id === syncChat.id)
        if (webhookToDelete) await webhookToDelete.delete()
      } catch (error) {
        // skip
      }
      await prisma.gm_sync_chat.delete({
        where: {
          guild_server: {
            guild: syncChat.guild,
            server: this.id,
          },
        },
      })
    }
    return syncChat
  }

  async createSyncChat(channelID: string) {
    await this.destroySyncChat()

    const guild = await this.getDiscordGuild()

    const channel = guild.channels.cache.get(channelID)
    if (!channel || channel.type !== ChannelType.GuildText) throw new Error('Channel not found')

    const webhook = await channel.createWebhook({
      name: 'Server Chat',
    })

    if (!webhook) throw new Error('Webhook not created')

    return prisma.gm_sync_chat.create({
      data: {
        guild: this.guild,
        server: this.id,
        channel: channelID,
        id: webhook.id,
        token: webhook.token,
      },
    })
  }

  async getLogsTrigger() {
    return prisma.gm_server_logs_triggers.findMany({
      where: {
        serverID: this.id,
      },
    })
  }

  /*$
  model gm_server_logs_triggers {
  id        Int            @id @default(autoincrement())
  log_type  String         @db.VarChar(255)
  value     String         @db.VarChar(255)
  operator  operator       @default(equal)
  action    trigger_action @default(sendInChannel)
  channelID String         @default("") @db.VarChar(255)
  adminIDS  Json           @default("[]")
  message   String         @default("") @db.VarChar(255)
  createdAt DateTime       @default(now())
  updatedAt DateTime       @updatedAt

  serverID  String    @db.VarChar(255)
  gm_server gm_server @relation(fields: [serverID], references: [id], onDelete: Cascade)
}
   */
  async deleteLogsTrigger(id: number) {
    const trigger = await prisma.gm_server_logs_triggers.findFirst({
      where: {
        serverID: this.id,
        id,
      },
    })

    if (trigger) {
      await prisma.gm_server_logs_triggers.delete({
        where: {
          id,
          serverID: this.id,
        },
      })
    }

    await this.resetRedisLogsTrigger()
    return trigger
  }

  async createLogsTrigger(
    action: string,
    compare: string,
    channelID: string,
    value: string,
    operator: string,
    message: string,
    log_type: string,
  ) {
    const newOperator = gm_server_logs_triggers_operator[operator as keyof typeof gm_server_logs_triggers_operator]
    const newAction = gm_server_logs_triggers_action[action as keyof typeof gm_server_logs_triggers_action]
    const data = prisma.gm_server_logs_triggers.create({
      data: {
        serverID: this.id,
        action: newAction,
        compare,
        channelID,
        value,
        operator: newOperator,
        adminIDS: '[]',
        message,
        log_type,
      },
    })

    await this.resetRedisLogsTrigger()
    return data
  }

  async updateLogsTrigger(
    id: number,
    action: string,
    compare: string,
    channelID: string,
    value: string,
    operator: string,
    message: string,
    log_type: string,
  ) {
    const newOperator = gm_server_logs_triggers_operator[operator as keyof typeof gm_server_logs_triggers_operator]
    const newAction = gm_server_logs_triggers_action[action as keyof typeof gm_server_logs_triggers_action]
    const data = await prisma.gm_server_logs_triggers.update({
      where: {
        id,
        serverID: this.id,
      },
      data: {
        action: newAction,
        compare,
        channelID,
        value,
        operator: newOperator,
        message,
        log_type,
      },
    })

    await this.resetRedisLogsTrigger()
    return data
  }

  async resetRedisLogsTrigger() {
    const redisKey = `server:${this.id}:logsTrigger`
    await redis.del(redisKey)
    // findMany() always resolves to an array (never null), so no falsy guard is needed here.
    const triggers = await this.getLogsTrigger()
    for (const trigger of triggers) {
      await redis.del(`${redisKey}:${trigger.log_type}`)
    }
    await this.getLogsTriggerFromRedis()
  }

  async getLogsTriggerFromRedis() {
    const redisKey = `server:${this.id}:logsTrigger`
    const redisData = await redis.get(redisKey)
    if (redisData) {
      return JSON.parse(redisData)
    } else {
      const redisKey = `server:${this.id}:logsTrigger`
      const triggers = await this.getLogsTrigger()

      const triggersByType: Record<string, gm_server_logs_triggers[]> = {}
      for (const trigger of triggers) {
        if (!triggersByType[trigger.log_type]) {
          triggersByType[trigger.log_type] = []
        }
        triggersByType[trigger.log_type].push(trigger)
      }

      // save every triggersByType in redis
      for (const [key, value] of Object.entries(triggersByType)) {
        await redis.set(`${redisKey}:${key}`, JSON.stringify(value), 'EX', 60 * 60 * 24)
      }

      // save list
      // Object.keys() always resolves to an array (never null), so no falsy fallback is needed.
      const trigger_types = Object.keys(triggersByType)
      await redis.set(redisKey, JSON.stringify(trigger_types), 'EX', 60 * 60 * 24)

      //
      return trigger_types
    }
  }
}

export async function generateServerUniqueID() {
  const generatedID = generateToken(10)
  const server = await prisma.gm_server.findFirst({
    where: {
      id: generatedID,
    },
  })
  if (server) return await generateServerUniqueID()
  return generatedID
}

export async function getServerFromID(serverID: string) {
  const server = await prisma.gm_server.findFirst({
    where: {
      id: serverID,
    },
  })
  return server ? new Server(server) : null
}

export async function getServersFromDiscordGuildID(guildID: string) {
  const servers = await prisma.gm_server.findMany({
    where: {
      guild: guildID,
    },
  })
  return servers.map((server) => new Server(server))
}

export async function createServer(guildID: string, store: Pick<Prisma.TransactionClient, 'gm_server'> = prisma) {
  const serverID = await generateServerUniqueID()
  const server = await store.gm_server.create({
    data: {
      id: serverID,
      token: generateToken(16),
      guild: guildID,
    },
  })
  return new Server(server)
}

let statusRoutineRunning = false

export async function statusRoutine() {
  if (statusRoutineRunning) return
  statusRoutineRunning = true
  try {
    const serversStatusChannel = await prisma.gm_status.findMany()
    for (const statusChannel of serversStatusChannel) {
      try {
        const server = await getServerFromID(statusChannel.server)
        if (!server) {
          await prisma.gm_status.delete({ where: { server: statusChannel.server } })
          continue
        }

        const statusInfo = await prisma.gm_server_status.findFirst({
          where: {
            id: server.getID(),
            updatedAt: { lte: new Date(Date.now() - 6 * 60 * 1000) },
          },
        })
        if (!statusInfo) continue

        const cacheKey = `server:${server.getID()}:status:offline`
        const revision = JSON.stringify([
          statusInfo.updatedAt.toISOString(),
          statusChannel.channel,
          statusChannel.message,
        ])
        try {
          if ((await redis.get(cacheKey)) === revision) continue
        } catch (error) {
          console.error(`Error reading offline status acknowledgement for server ${server.getID()}:`, error)
        }

        // A heartbeat may have arrived while the sweep was reading its candidate.
        if (await server.getStatusData()) continue
        if (await server.editStatusChannelAndMessage(null)) {
          // Discord I/O may have overlapped a reconnect and its online message refresh.
          const liveStatus = await server.getStatusData()
          if (liveStatus) {
            await server.editStatusChannelAndMessage(liveStatus)
            continue
          }
          // Bound abandoned cache entries; unchanged offline messages need at most a weekly refresh.
          try {
            await redis.set(cacheKey, revision, 'EX', 7 * 24 * 60 * 60)
          } catch (error) {
            console.error(`Error recording offline status acknowledgement for server ${server.getID()}:`, error)
          }
        }
      } catch (error) {
        gmLog('status', `Error refreshing offline status for server ${statusChannel.server}`, true)
        console.error(error)
      }
    }
  } finally {
    statusRoutineRunning = false
  }
}
