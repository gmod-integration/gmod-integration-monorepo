import { beforeEach, describe, expect, it, vi } from 'vitest'

const getTranslateMock = vi.fn(async (key: string) => key)
vi.mock('@gmod/core/utils/localizations.js', () => ({ getTranslate: getTranslateMock }))

const getLeaderboardButtonsMock = vi.fn(() => 'buttons-row')
const getLeaderboardMessageEmbedMock = vi.fn()
const getServerLeaderboardCategoriesMock = vi.fn()
const saveLeaderboardOptionsMock = vi.fn()
vi.mock('@gmod/core/models/v3/leaderboardModels.js', () => ({
  getLeaderboardButtons: getLeaderboardButtonsMock,
  getLeaderboardMessageEmbed: getLeaderboardMessageEmbedMock,
  getServerLeaderboardCategories: getServerLeaderboardCategoriesMock,
  saveLeaderboardOptions: saveLeaderboardOptionsMock,
}))

const getServersFromDiscordGuildIDMock = vi.fn()
vi.mock('@gmod/domain-server/Server.js', () => ({ getServersFromDiscordGuildID: getServersFromDiscordGuildIDMock }))

const leaderboard = (await import('../../../../src/discord/commands/player/leaderboard.js')).default

function makeInteraction(overrides: Record<string, any> = {}) {
  return {
    guild: { id: 'g1', preferredLocale: 'en-US' },
    options: {
      getString: vi.fn(),
      getFocused: vi.fn(),
    },
    reply: vi.fn(),
    respond: vi.fn(),
    ...overrides,
  } as any
}

beforeEach(() => {
  getTranslateMock.mockClear()
  getLeaderboardButtonsMock.mockClear()
  getLeaderboardMessageEmbedMock.mockReset()
  getServerLeaderboardCategoriesMock.mockReset()
  saveLeaderboardOptionsMock.mockReset()
  getServersFromDiscordGuildIDMock.mockReset()
})

describe('commands/player/leaderboard execute', () => {
  it('returns early when there is no guild', async () => {
    const interaction = makeInteraction({ guild: null })
    const result = await leaderboard.execute(interaction)
    expect(result).toBeUndefined()
  })

  it('rejects a missing server without calling the leaderboard reader', async () => {
    const interaction = makeInteraction()
    interaction.options.getString.mockReturnValue(null)
    getLeaderboardMessageEmbedMock.mockResolvedValueOnce(null)

    await leaderboard.execute(interaction)

    expect(getLeaderboardMessageEmbedMock).not.toHaveBeenCalled()
    expect(interaction.reply).toHaveBeenCalledWith({ content: 'server_not_found', flags: expect.anything() })
  })

  it('uses the same private unavailable-server response when a scoped reader denies access', async () => {
    const interaction = makeInteraction()
    interaction.options.getString.mockImplementation((name: string) => (name === 'server' ? 'foreign' : null))
    getLeaderboardMessageEmbedMock.mockResolvedValueOnce(null)
    await leaderboard.execute(interaction)
    expect(getLeaderboardMessageEmbedMock).toHaveBeenCalledWith('foreign', 'total_time', 'en-US', 'g1')
    expect(interaction.reply).toHaveBeenCalledWith({ content: 'server_not_found', flags: expect.anything() })
    expect(saveLeaderboardOptionsMock).not.toHaveBeenCalled()
  })

  it('replies with the embed and buttons and saves leaderboard options on success', async () => {
    const interaction = makeInteraction()
    interaction.options.getString.mockImplementation((name: string) => {
      if (name === 'server') return 's1'
      if (name === 'category') return 'kills'
      return null
    })
    const options = { page: 1, totalPages: 3 }
    getLeaderboardMessageEmbedMock.mockResolvedValueOnce({ embed: 'e1', options })
    const reply = vi.fn().mockResolvedValue({ id: 'msg1' })
    interaction.reply = reply

    await leaderboard.execute(interaction)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(getLeaderboardMessageEmbedMock).toHaveBeenCalledWith('s1', 'kills', 'en-US', 'g1')
    expect(getLeaderboardButtonsMock).toHaveBeenCalledWith(true, false)
    expect(reply).toHaveBeenCalledWith({
      embeds: ['e1'],
      components: ['buttons-row'],
      fetchReply: true,
    })
    expect(saveLeaderboardOptionsMock).toHaveBeenCalledWith('msg1', options)
  })
})

describe('commands/player/leaderboard autocomplete', () => {
  it('returns early when there is no guild', async () => {
    const interaction = makeInteraction({ guild: null })
    const result = await leaderboard.autocomplete(interaction)
    expect(result).toBeUndefined()
  })

  it('responds with matching servers for the server option', async () => {
    const interaction = makeInteraction({
      options: { getFocused: vi.fn(() => ({ name: 'server', value: 'My' })), getString: vi.fn() },
    })
    getServersFromDiscordGuildIDMock.mockResolvedValueOnce([
      { id: 's1', name: 'My Server' },
      { id: 's2', name: 'Other' },
    ])

    await leaderboard.autocomplete(interaction)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(interaction.respond).toHaveBeenCalledWith([{ name: 'My Server', value: 's1' }])
  })

  it('returns early for category focus when no server is selected yet', async () => {
    const interaction = makeInteraction({
      options: {
        getFocused: vi.fn(() => ({ name: 'category', value: '' })),
        getString: vi.fn(() => null),
      },
    })

    const result = await leaderboard.autocomplete(interaction)

    expect(result).toBeUndefined()
    expect(getServerLeaderboardCategoriesMock).not.toHaveBeenCalled()
  })

  it('responds with the named categories that match what was typed, by name or value', async () => {
    const categories = [
      { value: 'total_kill', name: 'Kills' },
      { value: 'total_death', name: 'Deaths' },
      { value: 'cv:money', name: '💰⠀Money' },
    ]
    const autocomplete = async (value: string) => {
      const interaction = makeInteraction({
        options: { getFocused: vi.fn(() => ({ name: 'category', value })), getString: vi.fn(() => 's1') },
      })
      getServerLeaderboardCategoriesMock.mockResolvedValueOnce(categories)
      await leaderboard.autocomplete(interaction)
      return interaction
    }

    const byName = await autocomplete('KIL')
    expect(getServerLeaderboardCategoriesMock).toHaveBeenCalledWith('s1', 'g1', byName.guild.preferredLocale)
    expect(byName.respond).toHaveBeenCalledWith([{ value: 'total_kill', name: 'Kills' }])
    expect((await autocomplete('cv:')).respond).toHaveBeenCalledWith([{ value: 'cv:money', name: '💰⠀Money' }])
  })

  it('does nothing for an unrecognized focused option', async () => {
    const interaction = makeInteraction({
      options: { getFocused: vi.fn(() => ({ name: 'other', value: '' })), getString: vi.fn() },
    })

    await leaderboard.autocomplete(interaction)

    expect(interaction.respond).not.toHaveBeenCalled()
  })
})
