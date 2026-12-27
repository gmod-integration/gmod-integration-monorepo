import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@solidjs/testing-library'
import { historyAt, renderWithProviders } from '../../../../testUtils.js'
import { errJson, okJson } from './testHelpers.js'

vi.mock('../../../../../src/utils/api.js', () => ({
  fetchAPI: vi.fn(async () => okJson({ values: [] })),
  getAPIUrl: vi.fn(),
  getUrlWithActualParams: vi.fn((value: string) => value),
}))
const { fetchAPI } = await import('../../../../../src/utils/api.js')
const Page = (await import('../../../../../src/pages/dashboard/guilds/servers/ServerCustomValues.js')).default
const api = fetchAPI as Mock
const URL = '/v6/guilds/g1/servers/s1/custom-values'
const OTHER = '/v6/guilds/g1/servers/s2/custom-values'
const SEEN = '2026-12-27T12:00:00.000Z'
const row = (key: string, overrides: Record<string, unknown> = {}) => ({
  key,
  label: null,
  emoji: null,
  format: 'auto',
  showInStats: true,
  leaderboard: false,
  isNumeric: true,
  lastSeenAt: SEEN,
  ...overrides,
})
let stored: Record<string, ReturnType<typeof row>[]>
let failRead: boolean
let write: (endpoint: string, body: { values: unknown[] }) => Promise<unknown>

function renderPage() {
  const history = historyAt('/dashboard/guilds/g1/config/servers/s1/custom-values')
  return {
    history,
    ...renderWithProviders(() => <Page />, {
      path: '/dashboard/guilds/:guildID/config/servers/:serverID/custom-values',
      history,
    }),
  }
}
const modal = () => document.getElementById('edit_custom_value_modal')!
const field = (id: string) => document.getElementById(id) as HTMLInputElement
const puts = () => api.mock.calls.filter(([, method]) => method === 'PUT')
const rowOf = (key: string) => screen.getByText(key, { selector: 'td code' }).closest('tr')!
async function loaded(key = 'money') {
  await vi.waitFor(() => expect(screen.getByText(key, { selector: 'td code' })).toBeInTheDocument())
}
async function openEditor(key: string) {
  await fireEvent.click(within(rowOf(key)).getByRole('button', { name: 'Edit custom value' }))
  await vi.waitFor(() => expect(modal()).toHaveAttribute('open'))
}

beforeEach(() => {
  window.localStorage.clear()
  window.localStorage.setItem('guilds', JSON.stringify({ id: 'g1', isPremium: true }))
  vi.clearAllMocks()
  failRead = false
  stored = {
    [URL]: [
      row('money', { label: 'Cash', emoji: '💰', format: 'currency', leaderboard: true }),
      row('job', { isNumeric: false, showInStats: false }),
    ],
    [OTHER]: [row('level')],
  }
  write = async (endpoint, body) =>
    okJson({ values: body.values.map((value: any) => ({ ...row(value.key), ...value })) })
  api.mockImplementation(async (endpoint: string, method: string, body: any) => {
    if (method === 'PUT') return write(endpoint, body)
    return failRead ? errJson() : okJson({ values: stored[endpoint] ?? [] })
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ServerCustomValues', () => {
  it('lists the reported keys with their display settings', async () => {
    renderPage()
    await loaded()
    expect(api).toHaveBeenCalledWith(URL, 'GET')
    const money = rowOf('money')
    expect(money).toHaveTextContent('💰 Cash')
    expect(money).toHaveTextContent('Game money ($)')
    expect(within(money).getAllByText('Enabled')).toHaveLength(2)
    const job = rowOf('job')
    expect(job).toHaveTextContent('—')
    expect(job).toHaveTextContent('Automatic')
    expect(within(job).getByText('Disabled')).toBeInTheDocument()
    expect(within(job).getByText('Text')).toBeInTheDocument()
  })

  it('explains an empty list and retries a failed read', async () => {
    stored[URL] = []
    failRead = true
    renderPage()
    const retry = await screen.findByRole('button', { name: 'Try again' })
    failRead = false
    await fireEvent.click(retry)
    expect(await screen.findByText('No custom value has been reported yet.')).toBeInTheDocument()
  })

  it('saves the edited key with the rest of the list unchanged', async () => {
    renderPage()
    await loaded()
    await openEditor('job')
    expect(within(modal()).getByText('job')).toBeInTheDocument()
    expect(field('custom-value-leaderboard')).toBeDisabled()
    expect(within(modal()).getByText('Only keys that carried a number can be ranked.')).toBeInTheDocument()
    await fireEvent.input(field('custom-value-label'), { target: { value: '  Occupation  ' } })
    await fireEvent.input(field('custom-value-emoji'), { target: { value: '👔' } })
    await fireEvent.change(field('custom-value-format'), { target: { value: 'text' } })
    await fireEvent.click(field('custom-value-stats'))
    await fireEvent.click(within(modal()).getByRole('button', { name: 'Save' }))
    await vi.waitFor(() => expect(modal()).not.toHaveAttribute('open'))
    expect(puts()).toEqual([
      [
        URL,
        'PUT',
        {
          values: [
            { key: 'money', label: 'Cash', emoji: '💰', format: 'currency', showInStats: true, leaderboard: true },
            { key: 'job', label: 'Occupation', emoji: '👔', format: 'text', showInStats: true, leaderboard: false },
          ],
        },
      ],
    ])
    expect(rowOf('job')).toHaveTextContent('👔 Occupation')
  })

  it('ranks a numeric key and clears blank names', async () => {
    renderPage()
    await loaded()
    await openEditor('money')
    expect(field('custom-value-leaderboard')).toBeEnabled()
    expect(within(modal()).queryByText('Only keys that carried a number can be ranked.')).not.toBeInTheDocument()
    await fireEvent.input(field('custom-value-label'), { target: { value: '   ' } })
    await fireEvent.input(field('custom-value-emoji'), { target: { value: '' } })
    await fireEvent.click(field('custom-value-leaderboard'))
    await fireEvent.click(within(modal()).getByRole('button', { name: 'Save' }))
    await vi.waitFor(() => expect(puts()).toHaveLength(1))
    expect(puts()[0][2].values[0]).toEqual({
      key: 'money',
      label: null,
      emoji: null,
      format: 'currency',
      showInStats: true,
      leaderboard: false,
    })
  })

  it('refuses names and emojis longer than 64 characters', async () => {
    renderPage()
    await loaded()
    await openEditor('money')
    const save = within(modal()).getByRole('button', { name: 'Save' })
    await fireEvent.input(field('custom-value-label'), { target: { value: 'x'.repeat(65) } })
    expect(within(modal()).getByText('Use at most 64 characters.')).toBeInTheDocument()
    expect(save).toBeDisabled()
    await fireEvent.input(field('custom-value-label'), { target: { value: 'Cash' } })
    await fireEvent.input(field('custom-value-emoji'), { target: { value: 'x'.repeat(65) } })
    expect(field('custom-value-emoji')).toHaveAttribute('aria-invalid', 'true')
    expect(save).toBeDisabled()
    expect(puts()).toHaveLength(0)
  })

  it('keeps the editor open with the draft after a failed save, and Cancel discards it', async () => {
    write = async () => errJson()
    renderPage()
    await loaded()
    await openEditor('money')
    await fireEvent.input(field('custom-value-label'), { target: { value: 'Wallet' } })
    await fireEvent.click(within(modal()).getByRole('button', { name: 'Save' }))
    expect(await within(modal()).findByText('Unable to save. Please try again.')).toBeInTheDocument()
    expect(modal()).toHaveAttribute('open')
    expect(field('custom-value-label')).toHaveValue('Wallet')
    await fireEvent.click(within(modal()).getByRole('button', { name: 'Cancel' }))
    expect(modal()).not.toHaveAttribute('open')
    expect(rowOf('money')).toHaveTextContent('💰 Cash')
  })

  it('discards the editor when another server is opened and ignores the previous server reply', async () => {
    let release!: () => void
    write = (_endpoint, body) =>
      new Promise((resolve) => {
        release = () => resolve(okJson({ values: body.values.map((value: any) => ({ ...row(value.key), ...value })) }))
      })
    const view = renderPage()
    await loaded()
    await openEditor('money')
    await fireEvent.input(field('custom-value-label'), { target: { value: 'Wallet' } })
    await fireEvent.click(within(modal()).getByRole('button', { name: 'Save' }))
    await vi.waitFor(() => expect(puts()).toHaveLength(1))
    view.history.set({ value: '/dashboard/guilds/g1/config/servers/s2/custom-values' })
    await loaded('level')
    expect(modal()).not.toHaveAttribute('open')
    release()
    await vi.waitFor(() =>
      expect(within(rowOf('level')).getByRole('button', { name: 'Edit custom value' })).toBeEnabled(),
    )
    expect(screen.queryByText('money', { selector: 'td code' })).not.toBeInTheDocument()
    expect(rowOf('level')).toBeInTheDocument()
  })
})
