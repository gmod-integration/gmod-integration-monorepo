import express from 'express'
vi.mock('@gmod/domain-user/dashboardAccess.js', async () => ({
  canAccessDashboardGuild: (await import('../../helpers/dashboardAccessFixture.js')).dashboardAccessFromAdminFixture,
  resolveDashboardAccess: (await import('../../helpers/dashboardAccessFixture.js'))
    .resolveDashboardAccessFromAdminFixture,
}))
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  sessions: vi.fn(),
  panel: vi.fn(),
  auth: vi.fn(),
  admin: vi.fn(),
  server: vi.fn(),
  get: vi.fn(),
  save: vi.fn(),
}))
vi.mock('@gmod/infra-prisma', () => ({ default: { gm_panelToken: { findMany: mocks.sessions } } }))
vi.mock('@gmod/domain-user/PanelUser.js', () => ({ getPanelUserFromDiscordID: mocks.panel }))
vi.mock('@gmod/domain-server/Server.js', () => ({ getServerFromID: mocks.server }))
vi.mock('@gmod/domain-guild/Guild.js', () => ({ Guild: class {} }))
vi.mock('@gmod/config', () => ({
  ConfigServer: { websiteUrl: 'https://dashboard.example.test', domain: 'https://api.example.test', dev: false },
  ConfigDiscord: { clientSecret: 'test-oauth-client-secret' },
  ConfigAuth: { credentialEncryptionKey: 'test-auth-key', sessionIdleTtlSeconds: 604800 },
}))
vi.mock('@gmod/infra-prisma/privacy.js', () => ({ isErasureBlocked: vi.fn().mockResolvedValue(false) }))
vi.mock('@gmod/infra-redis', () => ({ default: { publish: vi.fn() } }))
const { csrfTokenForSession, hashSessionToken } = await import('@gmod/domain-auth/authSessions.js')
function sessionRow(overrides: Record<string, unknown> = {}) {
  const now = new Date()
  return {
    id: 'session-A',
    discordID: 'owner',
    accessToken: hashSessionToken('session-token'),
    revoke: false,
    creationDate: now,
    createdAt: now,
    lastSeenAt: now,
    expirationDate: new Date(now.getTime() + 600_000),
    absoluteExpiresAt: new Date(now.getTime() + 3_600_000),
    ...overrides,
  }
}
function csrf() {
  const row = sessionRow()
  return csrfTokenForSession({
    id: row.id,
    discordID: row.discordID,
    tokenHash: row.accessToken,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    expiresAt: row.expirationDate,
    absoluteExpiresAt: row.absoluteExpiresAt,
  })
}

vi.mock('@gmod/domain-server/customValueSettings.js', () => ({
  getCustomValueSettings: mocks.get,
  saveCustomValueSettings: mocks.save,
}))
const { default: router } = await import('../../../src/routes/v6/customValueSettingsRoutes.js')
const endpoint = '/v6/guilds/g1/servers/s1/custom-values'
const value = { key: 'money', label: 'Cash', emoji: '💰', format: 'currency', showInStats: true, leaderboard: true }
const settings = { values: [{ ...value, isNumeric: true, lastSeenAt: '2026-12-27T12:00:00.000Z' }] }
const server = { id: 's1', guild: 'g1' }
function app() {
  const instance = express()
  instance.use(express.json())
  instance.use('/v6', router)
  instance.use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) =>
    res.status(error.status || 503).json({ error: { code: error.code || 'service_unavailable' } }),
  )
  return instance
}
const get = () => request(app()).get(endpoint).set('Authorization', 'Bearer session-token')
const put = (body: unknown) => request(app()).put(endpoint).set('Authorization', 'Bearer session-token').send(body)
beforeEach(() => {
  vi.clearAllMocks()
  mocks.sessions.mockResolvedValue([sessionRow()])
  mocks.panel.mockResolvedValue({ authAllowed: mocks.auth, isAdminOfGuild: mocks.admin })
  mocks.auth.mockResolvedValue(true)
  mocks.admin.mockResolvedValue(true)
  mocks.server.mockResolvedValue(server)
  mocks.get.mockResolvedValue(settings)
  mocks.save.mockResolvedValue(settings)
})

describe('v6 custom value settings', () => {
  it('reads the settings of an owned server', async () => {
    const response = await get()
    expect(response.status).toBe(200)
    expect(response.body).toEqual(settings)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(mocks.get).toHaveBeenCalledWith('s1')
    expect(mocks.admin).toHaveBeenCalledWith('g1')
  })

  it('saves validated display options and returns the stored result', async () => {
    const response = await put({ values: [value] })
    expect(response.status).toBe(200)
    expect(response.body).toEqual(settings)
    expect(mocks.save).toHaveBeenCalledWith('s1', { values: [value] })
  })

  it.each([
    {},
    { values: [{ ...value, format: 'percent' }] },
    { values: [value, value] },
    { values: [], serverID: 's2' },
  ])('refuses a malformed save without calling the domain: %#', async (body) => {
    const response = await put(body)
    expect(response.status).toBe(400)
    expect(response.body.error.code).toBe('invalid_settings')
    expect(mocks.save).not.toHaveBeenCalled()
  })

  it('does not expose another community server', async () => {
    mocks.server.mockResolvedValue({ id: 's1', guild: 'other' })
    const response = await get()
    expect(response.status).not.toBe(200)
    expect(mocks.get).not.toHaveBeenCalled()
  })

  it('loads via a cookie and requires its CSRF token for a save', async () => {
    const cookie = '__Host-gmi_session=session-token'
    expect((await request(app()).get(endpoint).set('Cookie', cookie)).status).toBe(200)
    expect(
      (
        await request(app())
          .put(endpoint)
          .set('Cookie', cookie)
          .send({ values: [value] })
      ).status,
    ).toBe(403)
    expect(mocks.save).not.toHaveBeenCalled()
    expect(
      (
        await request(app())
          .put(endpoint)
          .set('Cookie', cookie)
          .set('X-CSRF-Token', csrf())
          .send({ values: [value] })
      ).status,
    ).toBe(200)
    expect(mocks.save).toHaveBeenCalledTimes(1)
  })
})
