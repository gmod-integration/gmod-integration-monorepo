import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type MessageActionRowComponentBuilder,
} from 'discord.js'
import { dateToDiscordTimestamp, secToTime } from '../../utils/discordFormat.js'
import { getTranslate } from '../../utils/localizations.js'
import { getDiscordCommunityServer } from './discordServerScope.js'
import prisma from '@gmod/infra-prisma'
import { ConfigDiscord } from '@gmod/config'
import { getCustomValueRanking, getRankedCustomValueKeys } from '@gmod/domain-server/customValueSettings.js'
import { customValueTitle, formatConfiguredCustomValue } from '../../utils/customValues.js'

function ButtonLeaderboardFirst(disabled: boolean) {
  return new ButtonBuilder()
    .setStyle(ButtonStyle.Secondary)
    .setDisabled(disabled)
    .setEmoji('⏪')
    .setCustomId('leaderboard_first')
}

function ButtonLeaderboardPrevious(disabled: boolean) {
  return new ButtonBuilder()
    .setStyle(ButtonStyle.Secondary)
    .setDisabled(disabled)
    .setEmoji('◀️')
    .setCustomId('leaderboard_previous')
}

function ButtonLeaderboardNext(disabled: boolean) {
  return new ButtonBuilder()
    .setStyle(ButtonStyle.Secondary)
    .setDisabled(disabled)
    .setEmoji('▶️')
    .setCustomId('leaderboard_next')
}

function ButtonLeaderboardLast(disabled: boolean) {
  return new ButtonBuilder()
    .setStyle(ButtonStyle.Secondary)
    .setDisabled(disabled)
    .setEmoji('⏩')
    .setCustomId('leaderboard_last')
}

function ButtonLeaderboardRefresh() {
  return new ButtonBuilder().setStyle(ButtonStyle.Secondary).setEmoji('🔄').setCustomId('leaderboard_refresh')
}

const defaultCategories = ['total_time', 'total_kill', 'total_death', 'total_connect', 'last_connect', 'first_join']
/** Custom value categories are `cv:<key>`, so a key can never shadow a statistics column. */
const CUSTOM_CATEGORY = 'cv:'

/** The categories a community can rank this server by, with the name Discord shows for each. */
export async function getServerLeaderboardCategories(serverID: string, guildID: string, lang: string) {
  if (!(await getDiscordCommunityServer(serverID, guildID))) return []
  const ranked = await getRankedCustomValueKeys(serverID)
  return Promise.all([
    ...defaultCategories.map(async (category) => ({ value: category, name: await getTranslate(category, lang) })),
    ...ranked.map(async (setting) => ({
      value: CUSTOM_CATEGORY + setting.key,
      name: await customValueTitle(setting, setting.key, (key) => getTranslate(key, lang)),
    })),
  ])
}

export function getLeaderboardButtons(disabledPrevious: boolean, disabledNext: boolean) {
  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    ButtonLeaderboardFirst(disabledPrevious),
    ButtonLeaderboardPrevious(disabledPrevious),
    ButtonLeaderboardRefresh(),
    ButtonLeaderboardNext(disabledNext),
    ButtonLeaderboardLast(disabledNext),
  )
}

export async function getServerLeaderboard(
  serverID: string,
  category: string,
  limit: number = 10,
  offset: number = 0,
  order: string = 'DESC',
) {
  const total = await prisma.gm_server_stat.count({
    where: {
      server_id: serverID,
    },
  })

  const plyStat = await prisma.gm_server_stat.findMany({
    where: {
      server_id: serverID,
    },
    orderBy: {
      [category]: order === 'ASC' ? 'asc' : 'desc',
    },
    take: limit || 10,
    skip: offset || 0,
  })

  return {
    rows: plyStat,
    query: {
      limit: limit,
      offset: offset,
      order: order,
    },
    total: total,
  }
}

export async function getCatFormat(category: string, value: any, lang: string) {
  switch (category) {
    case 'total_time':
      return secToTime(value) || '0s'
    case 'total_kill':
      return value + ' ' + (await getTranslate('kill', lang))
    case 'total_death':
      return value + ' ' + (await getTranslate('death', lang))
    case 'total_connect':
      return value + ' ' + (await getTranslate('connect', lang))
    case 'last_connect':
      return dateToDiscordTimestamp(value)
    case 'first_join':
      return dateToDiscordTimestamp(value)
    default:
      return value
  }
}

export async function saveLeaderboardOptions(messageID: string, options: any) {
  const { serverID, category, limit, offset, order, page, totalPages, total } = options
  const DBOptions = await prisma.gm_server_leaderboard_options.findFirst({
    where: {
      messageID: messageID,
    },
  })

  if (DBOptions) {
    return prisma.gm_server_leaderboard_options.update({
      where: {
        messageID_serverID: {
          serverID: serverID,
          messageID: messageID,
        },
      },
      data: {
        page,
        totalPage: totalPages,
        limitValue: limit,
        offsetValue: offset,
        orderValue: order,
        total,
      },
    })
  } else {
    return prisma.gm_server_leaderboard_options.create({
      data: {
        serverID,
        category,
        messageID,
        page,
        totalPage: totalPages,
        limitValue: limit,
        offsetValue: offset,
        orderValue: order,
        total,
      },
    })
  }
}

export async function getLeaderboardMessageEmbed(
  serverID: string,
  category: string,
  lang: string,
  guildID: string,
  limit: number = 15,
  offset: number = 0,
  order: string = 'DESC',
) {
  const server = await getDiscordCommunityServer(serverID, guildID)
  if (!server) return null

  const embed = new EmbedBuilder()
    .setTitle(await getTranslate('leaderboard', lang, [server.getName()]))
    .setColor(ConfigDiscord.embedColor)
    .setFields([])

  const customKey = category.startsWith(CUSTOM_CATEGORY) ? category.slice(CUSTOM_CATEGORY.length) : null
  const custom =
    customKey === null
      ? undefined
      : (await getRankedCustomValueKeys(server.getID())).find(({ key }) => key === customKey)
  // The category option is free text in Discord: anything that is not a known category ranks play time.
  if (!custom && !defaultCategories.includes(category)) category = 'total_time'

  let total: number
  let rows: { name: string; value: string }[]
  if (custom) {
    const ranking = await getCustomValueRanking(
      server.getID(),
      custom.key,
      limit,
      offset,
      order === 'ASC' ? 'ASC' : 'DESC',
    )
    total = ranking.total
    rows = ranking.rows.map((row) => ({
      name: row.name,
      value: formatConfiguredCustomValue(custom.format, custom.key, row.value, lang),
    }))
  } else {
    const ranking = await getServerLeaderboard(server.getID(), category, limit, offset, order)
    total = ranking.total
    rows = await Promise.all(
      ranking.rows.map(async (stat) => ({
        name: stat.name,
        value: String(await getCatFormat(category, (stat as any)[category] ?? 0, lang)),
      })),
    )
  }

  for (const [index, row] of rows.entries()) {
    let rank: string | number = index + 1 + offset
    const medal = offset === 0 ? ['🥇', '🥈', '🥉'][index] : undefined
    if (medal) rank = medal

    if (row.value.trim().length > 0) {
      embed.addFields({
        name: '**' + rank + '**' + ' - ' + row.name,
        value: row.value + (medal && total > 4 ? '  \n \u200b' : ''),
        inline: true,
      })
    }
  }

  const actualPage = Math.ceil((offset + 1) / limit)
  const totalPages = Math.ceil(total / limit)

  embed.setDescription(
    await getTranslate('leaderboard_desc', lang, [
      '**' +
        (custom
          ? await customValueTitle(custom, custom.key, (key) => getTranslate(key, lang))
          : await getTranslate(category, lang)) +
        '**',
      '**' + actualPage + '**',
      '**' + totalPages + '**',
    ]),
  )

  const options = {
    serverID: server.getID(),
    category: category,
    limit: limit,
    offset: offset,
    order: order,
    total,
    page: actualPage,
    totalPages: totalPages,
  }

  return {
    embed,
    options,
  }
}

export async function handleLeaderboardInteraction(interaction: ButtonInteraction) {
  if (!interaction.isButton()) return
  if (interaction.user.bot) return
  if (!interaction.guild) return
  if (
    ![
      'leaderboard_first',
      'leaderboard_previous',
      'leaderboard_next',
      'leaderboard_last',
      'leaderboard_refresh',
    ].includes(interaction.customId)
  )
    return
  const lang = interaction.guild.preferredLocale

  const options = await prisma.gm_server_leaderboard_options.findFirst({
    where: {
      messageID: interaction.message.id,
    },
  })

  if (!options) {
    return interaction.reply({ content: await getTranslate('error', lang) })
  }

  let offset = options.offsetValue
  const limit = options.limitValue
  const messageID = options.messageID
  const total = options.total || 0

  if (interaction.customId === 'leaderboard_previous') {
    offset = offset - limit
    if (offset < 0) offset = 0
  } else if (interaction.customId === 'leaderboard_next') {
    offset = offset + limit
  } else if (interaction.customId === 'leaderboard_first') {
    offset = 0
  } else if (interaction.customId === 'leaderboard_last') {
    offset = options.total ? options.total - limit : 0
    if (offset < 0) offset = 0
  }

  const leaderboardMessage = await getLeaderboardMessageEmbed(
    options.serverID,
    options.category,
    lang,
    interaction.guild.id,
    limit,
    offset,
  )
  if (!leaderboardMessage)
    return interaction.reply({ content: await getTranslate('server_not_found', lang), flags: MessageFlags.Ephemeral })
  const { embed, options: options2nd } = leaderboardMessage
  if (interaction.channel) {
    const message = await interaction.channel.messages.fetch(messageID)
    await message.edit({
      embeds: [embed],
      components: [getLeaderboardButtons(options2nd.page === 1, options2nd.page === options2nd.totalPages)],
    })
    await saveLeaderboardOptions(messageID, options2nd)
    await interaction.deferUpdate()
  }
}
