import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@solidjs/testing-library'
import {
  commands,
  configuration,
  installNetwork,
  PREVIEW,
  puts,
  renderStatus,
  STATUS,
  viewport,
} from './statusTestHelpers.js'
import { okJson, errJson } from '../testHelpers.js'

vi.mock('../../../../../../src/utils/api.js', () => ({
  fetchAPI: vi.fn(),
  getAPIUrl: () => '',
  getUrlWithActualParams: (path: string) => path,
}))
const CUSTOM_VALUES = '/v6/guilds/g1/servers/s1/custom-values'
const { fetchAPI } = await import('../../../../../../src/utils/api.js')
const api = fetchAPI as Mock
const ready = () => vi.waitFor(() => expect(screen.getByRole('checkbox', { name: /Show Player List/ })).toBeEnabled())
const sendModal = () => document.getElementById('select_channel_modal')!
async function openSend() {
  await fireEvent.click(screen.getByRole('button', { name: 'Publish status message' }))
  const modal = sendModal()
  await vi.waitFor(() => expect(modal.querySelector('select')).not.toBeNull())
  await fireEvent.change(modal.querySelector('select')!, { target: { value: 'c1' } })
  return modal
}
beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('guilds', JSON.stringify({ id: 'g1', isPremium: true }))
  api.mockReset()
  viewport(true)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('status publication is a separate command', () => {
  it('requires explicit Send after choosing a channel and never writes configuration implicitly', async () => {
    const network = installNetwork(api)
    renderStatus()
    await ready()
    const modal = await openSend()
    const send = within(modal).getByRole('button', { name: 'Send to Discord' })
    expect(commands(api)).toHaveLength(0)
    await vi.waitFor(() => expect(send).toBeEnabled())
    await fireEvent.click(send)
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith(STATUS, 'POST', { channelID: 'c1' }))
    expect(puts(network)).toHaveLength(0)
  })
  it('blocks publication while message or buttons have unsaved changes', async () => {
    const network = installNetwork(api)
    renderStatus()
    await ready()
    await fireEvent.click(screen.getByRole('checkbox', { name: /Show Player List/ }))
    expect(screen.getByRole('button', { name: 'Publish status message' })).toBeDisabled()
    expect(screen.getByText('Wait for your changes to finish saving before publishing a message.')).toBeInTheDocument()
    await fireEvent.click(screen.getByRole('button', { name: 'Publish status message' }))
    expect(commands(api)).toHaveLength(0)
    expect(puts(network)).toHaveLength(0)
  })
  it('waits for a successful preview and prevents sending when preview fails', async () => {
    installNetwork(api, { failPreview: true })
    renderStatus()
    await ready()
    const modal = await openSend()
    await vi.waitFor(() => expect(within(modal).getByRole('alert')).toBeInTheDocument())
    expect(within(modal).getByRole('button', { name: 'Send to Discord' })).toBeDisabled()
    expect(commands(api)).toHaveLength(0)
  })
  it('keeps a failed send open for retry and blocks Cancel and native Escape while busy', async () => {
    installNetwork(api)
    renderStatus()
    await ready()
    const modal = await openSend()
    const send = within(modal).getByRole('button', { name: 'Send to Discord' })
    await vi.waitFor(() => expect(send).toBeEnabled())
    const original = api.getMockImplementation()!
    let resolve!: (value: any) => void
    api.mockImplementation((path, method, body) =>
      path === STATUS && method === 'POST'
        ? new Promise((done) => {
            resolve = done
          })
        : original(path, method, body),
    )
    await fireEvent.click(send)
    await fireEvent.click(send)
    expect(commands(api)).toHaveLength(1)
    expect(within(modal).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    const cancel = new Event('cancel', { cancelable: true })
    modal.dispatchEvent(cancel)
    expect(cancel.defaultPrevented).toBe(true)
    resolve(errJson())
    await vi.waitFor(() =>
      expect(within(modal).getByRole('alert')).toHaveTextContent('Unable to send the status message.'),
    )
    expect(modal).toHaveAttribute('open')
    api.mockImplementation((path, method, body) =>
      path === STATUS && method === 'POST'
        ? Promise.resolve(okJson({ channel: 'c1', message: 'm1' }))
        : original(path, method, body),
    )
    await fireEvent.click(send)
    await vi.waitFor(() => expect(modal).not.toHaveAttribute('open'))
  })
  it('requires a confirmation to remove the published message and preserves it on failure', async () => {
    installNetwork(api, { status: { channel: 'c1', message: 'm1' } })
    renderStatus()
    await ready()
    await fireEvent.click(screen.getByRole('button', { name: 'Remove published message' }))
    const modal = screen.getByRole('dialog', { name: 'Remove published message' })
    expect(commands(api)).toHaveLength(0)
    const original = api.getMockImplementation()!
    api.mockImplementation((path, method, body) =>
      path === STATUS && method === 'DELETE' ? Promise.resolve(errJson()) : original(path, method, body),
    )
    await fireEvent.click(within(modal).getByRole('button', { name: 'Remove published message' }))
    await vi.waitFor(() => expect(within(modal).getByRole('alert')).toBeInTheDocument())
    expect(modal).toHaveAttribute('open')
    api.mockImplementation((path, method, body) =>
      path === STATUS && method === 'DELETE' ? Promise.resolve(okJson({})) : original(path, method, body),
    )
    await fireEvent.click(within(modal).getByRole('button', { name: 'Remove published message' }))
    await vi.waitFor(() => expect(screen.getByText('No status message published')).toBeInTheDocument())
  })
  it('allows configuration editing when the published-message lookup fails', async () => {
    installNetwork(api)
    const original = api.getMockImplementation()!
    api.mockImplementation((path, method, body) =>
      path === STATUS && method === 'GET' ? Promise.resolve(errJson()) : original(path, method, body),
    )
    renderStatus()
    await ready()
    expect(screen.getByRole('button', { name: 'Publish status message' })).toBeDisabled()
    await fireEvent.click(screen.getByRole('checkbox', { name: /Show Player List/ }))
    await vi.waitFor(() => expect(screen.getByRole('checkbox', { name: /Show Player List/ })).toBeChecked())
  })
  it('updates the preview for inline format edits without a format-specific Save', async () => {
    installNetwork(api, {
      configuration: configuration({
        settings: { show_player_list_status: true, status_player_list_format: '{name}', show_status_chart: false },
      }),
    })
    renderStatus()
    await ready()
    await fireEvent.input(screen.getByLabelText('Player List Format'), { target: { value: '**{name}** - {team}' } })
    await vi.waitFor(() =>
      expect(api.mock.calls.filter(([path]) => path === PREVIEW).at(-1)?.[2].settings.status_player_list_format).toBe(
        '**{name}** - {team}',
      ),
    )
    expect(document.getElementById('edit_format')).not.toBeInTheDocument()
    expect(commands(api)).toHaveLength(0)
  })
  it('keeps a player-list draft intact while copying its variables and consulting formatting guidance', async () => {
    const network = installNetwork(api, {
      configuration: configuration({
        settings: { show_player_list_status: true, status_player_list_format: '{name}', show_status_chart: false },
      }),
    })
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    renderStatus()
    await ready()
    const format = screen.getByLabelText('Player List Format')
    await fireEvent.input(format, { target: { value: '**{name}** - {team}' } })
    const reference = screen.getByText('Available variables').closest('details')!
    await fireEvent.click(reference.querySelector('summary')!)
    expect(within(reference).getByText('Supported formatting')).toBeInTheDocument()
    expect(within(reference).getAllByText(/1h\s?2m\s?3s/).length).toBeGreaterThan(0)
    await fireEvent.click(within(reference).getByRole('button', { name: 'Copy {timeLastTeamChange}' }))
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('{timeLastTeamChange}'))
    expect(format).toHaveValue('**{name}** - {team}')
    await vi.waitFor(() => expect(puts(network)).toHaveLength(1))
    expect(JSON.parse(String(puts(network)[0][1].body)).configuration.settings.status_player_list_format).toBe(
      '**{name}** - {team}',
    )
    expect(commands(api)).toHaveLength(0)
  })
  it.each([
    ['saved custom values', true],
    ['an unavailable custom value list', false],
  ])('lists the {cv.key} variables from %s', async (_name, available) => {
    installNetwork(api, {
      configuration: configuration({
        settings: { show_player_list_status: true, status_player_list_format: '{name}', show_status_chart: false },
      }),
    })
    const network = api.getMockImplementation()!
    const row = (key: string, format: string, isNumeric: boolean, label: string | null = null) => ({
      key,
      label,
      emoji: null,
      format,
      showInStats: true,
      leaderboard: false,
      isNumeric,
      lastSeenAt: '2026-12-27T12:00:00.000Z',
    })
    api.mockImplementation(async (path: string, method: string, body: unknown) => {
      if (path !== CUSTOM_VALUES) return network(path, method, body)
      return available
        ? okJson({
            values: [
              row('money', 'currency', true, 'Cash'),
              row('job', 'auto', false),
              row('level', 'auto', true),
              row('playtime', 'duration', true),
              row('rank', 'text', false),
            ],
          })
        : errJson()
    })
    renderStatus()
    await ready()
    const reference = screen.getByText('Available variables').closest('details')!
    await fireEvent.click(reference.querySelector('summary')!)
    if (!available) {
      expect(within(reference).queryByRole('button', { name: /Copy \{cv\./ })).not.toBeInTheDocument()
      return
    }
    await vi.waitFor(() =>
      expect(within(reference).getByRole('button', { name: 'Copy {cv.money}' })).toBeInTheDocument(),
    )
    const item = (token: string) =>
      within(reference)
        .getByRole('button', { name: `Copy ${token}` })
        .closest('.ui-template-variable')!
    expect(item('{cv.money}')).toHaveTextContent('Cash')
    expect(item('{cv.money}')).toHaveTextContent('Number')
    expect(item('{cv.job}')).toHaveTextContent('Text')
    expect(item('{cv.level}')).toHaveTextContent('Number')
    expect(item('{cv.playtime}')).toHaveTextContent('Duration')
    expect(item('{cv.rank}')).toHaveTextContent('Text')
  })
})
