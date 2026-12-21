import { beforeEach, describe, expect, it, vi } from 'vitest'

const getServerFromIDMock = vi.fn()
vi.mock('@gmod/domain-server/Server.js', () => ({ getServerFromID: getServerFromIDMock }))

const redisMock = { set: vi.fn() }
vi.mock('@gmod/infra-redis', () => ({ default: redisMock }))
const recordAddonActivityMock = vi.fn().mockResolvedValue(undefined)
vi.mock('@gmod/infra-redis/addonTelemetry.js', () => ({ recordAddonActivity: recordAddonActivityMock }))
const recordServerSignalsMock = vi.fn()
vi.mock('@gmod/infra-redis/serverGuard.js', () => ({
  recordServerSignals: recordServerSignalsMock,
  banRetryAfterSeconds: () => 300,
  serverSignalsFor: (method: string, endpoint: string) =>
    method === 'POST' && endpoint.endsWith('/config') ? ['request', 'config_push'] : ['request'],
}))
const gmLogMock = vi.fn()
vi.mock('@gmod/shared/logger.js', () => ({ gmLog: gmLogMock }))

const { default: serverValidator } = await import('../../../src/middleware/v3/serverValidator.js')

function makeRes() {
  const res: any = {}
  res.status = vi.fn().mockReturnValue(res)
  res.json = vi.fn().mockReturnValue(res)
  res.setHeader = vi.fn().mockReturnValue(res)
  return res
}

function makeReq(overrides: Record<string, any> = {}) {
  return {
    params: { serverID: 's1' },
    headers: { authorization: 'Bearer tok1' },
    ...overrides,
  } as any
}

describe('serverValidator', () => {
  beforeEach(() => {
    getServerFromIDMock.mockReset()
    redisMock.set.mockReset()
    recordAddonActivityMock.mockClear()
    recordServerSignalsMock.mockReset().mockResolvedValue({ ban: null, issued: false })
    gmLogMock.mockClear()
  })

  describe('server abuse guard', () => {
    const ban = { reason: 'config_push', level: 2, until: Date.UTC(2026, 11, 21, 12) }
    const authenticated = () => getServerFromIDMock.mockResolvedValue({ isValidToken: () => true })

    it('records the request after authentication and lets a well-behaved server through', async () => {
      authenticated()
      const next = vi.fn()
      await serverValidator(makeReq({ method: 'POST', originalUrl: '/v3/servers/s1/config' }), makeRes(), next)
      expect(recordServerSignalsMock).toHaveBeenCalledWith('s1', ['request', 'config_push'])
      expect(next).toHaveBeenCalledWith()
    })

    it('never records anything for a caller that failed authentication', async () => {
      getServerFromIDMock.mockResolvedValue({ isValidToken: () => false })
      await serverValidator(makeReq(), makeRes(), vi.fn())
      expect(recordServerSignalsMock).not.toHaveBeenCalled()
    })

    it('answers 429 with Retry-After while the server is banned', async () => {
      authenticated()
      recordServerSignalsMock.mockResolvedValue({ ban, issued: false })
      const res = makeRes()
      const next = vi.fn()
      await serverValidator(makeReq({ method: 'GET', originalUrl: '/v3/servers/s1' }), res, next)
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '300')
      expect(res.status).toHaveBeenCalledWith(429)
      expect(res.json).toHaveBeenCalledWith({ error: 'server_temporarily_banned', retryAfter: 300 })
      expect(next).not.toHaveBeenCalled()
      expect(gmLogMock).not.toHaveBeenCalled()
    })

    it('logs the ban on the request that issued it', async () => {
      authenticated()
      recordServerSignalsMock.mockResolvedValue({ ban, issued: true })
      await serverValidator(makeReq(), makeRes(), vi.fn())
      expect(gmLogMock).toHaveBeenCalledWith(
        'api',
        JSON.stringify({
          action: 'server_temp_banned',
          serverID: 's1',
          reason: 'config_push',
          level: 2,
          until: '2026-12-21T12:00:00.000Z',
        }),
      )
    })

    it('fails open when the guard is unavailable', async () => {
      authenticated()
      recordServerSignalsMock.mockRejectedValue(new Error('redis down'))
      const next = vi.fn()
      await serverValidator(makeReq(), makeRes(), next)
      expect(next).toHaveBeenCalledWith()
    })
  })

  it('returns 400 when authorization is missing the Bearer prefix', async () => {
    const res = makeRes()
    await serverValidator(makeReq({ headers: {} }), res, vi.fn())
    expect(res.status).toHaveBeenCalledWith(400)
  })

  it.each(['Bearer ', 'Bearer tok1 extra'])('rejects malformed authorization: %s', async (authorization) => {
    const res = makeRes()
    await serverValidator(makeReq({ headers: { authorization } }), res, vi.fn())

    expect(res.status).toHaveBeenCalledWith(400)
    expect(getServerFromIDMock).not.toHaveBeenCalled()
  })

  it('rejects missing server identifiers', async () => {
    const res = makeRes()
    await serverValidator(makeReq({ params: {} }), res, vi.fn())

    expect(res.status).toHaveBeenCalledWith(400)
    expect(getServerFromIDMock).not.toHaveBeenCalled()
  })

  it('returns 404 when the server is not found', async () => {
    getServerFromIDMock.mockResolvedValueOnce(null)
    const res = makeRes()
    await serverValidator(makeReq(), res, vi.fn())
    expect(res.status).toHaveBeenCalledWith(404)
  })

  it('returns 401 when the token is invalid', async () => {
    getServerFromIDMock.mockResolvedValueOnce({ isValidToken: () => false })
    const res = makeRes()
    await serverValidator(makeReq(), res, vi.fn())
    expect(res.status).toHaveBeenCalledWith(401)
    expect(recordAddonActivityMock).not.toHaveBeenCalled()
  })

  it('stores the version/last_request and calls next on success', async () => {
    const server = { isValidToken: () => true }
    getServerFromIDMock.mockResolvedValueOnce(server)
    const req = makeReq({ headers: { authorization: 'Bearer tok1', 'gmod-integrations-version': '1.2.3' } })
    const next = vi.fn()

    await serverValidator(req, makeRes(), next)

    expect(redisMock.set).toHaveBeenCalledWith('server:s1:version', '1.2.3')
    expect(recordAddonActivityMock).toHaveBeenCalledExactlyOnceWith('s1', {
      transport: 'http',
      version: '1.2.3',
      protocol: 'legacy',
    })
    expect(redisMock.set).toHaveBeenCalledWith('server:s1:last_request', expect.any(String))
    expect(req.server).toBe(server)
    expect(next).toHaveBeenCalledWith()
  })

  it('accepts older clients without a version without writing undefined to Redis', async () => {
    getServerFromIDMock.mockResolvedValueOnce({ isValidToken: () => true })
    const next = vi.fn()
    await serverValidator(makeReq(), makeRes(), next)

    expect(redisMock.set).toHaveBeenCalledTimes(1)
    expect(redisMock.set).toHaveBeenCalledWith('server:s1:last_request', expect.any(String))
    expect(next).toHaveBeenCalledWith()
  })

  it('normalizes repeated version headers and route parameters', async () => {
    getServerFromIDMock.mockResolvedValueOnce({ isValidToken: () => true })
    await serverValidator(
      makeReq({
        params: { serverID: ['s1', 's2'] },
        headers: { authorization: 'Bearer tok1', 'gmod-integrations-version': ['1.2.3', '1.2.4'] },
      }),
      makeRes(),
      vi.fn(),
    )

    expect(getServerFromIDMock).toHaveBeenCalledWith('s1')
    expect(redisMock.set).toHaveBeenCalledWith('server:s1:version', '1.2.3')
  })

  it('forwards failed Redis updates instead of leaving an unhandled rejection', async () => {
    getServerFromIDMock.mockResolvedValueOnce({ isValidToken: () => true })
    const error = new Error('redis unavailable')
    redisMock.set.mockRejectedValueOnce(error)
    const next = vi.fn()
    await serverValidator(makeReq(), makeRes(), next)

    expect(next).toHaveBeenCalledOnce()
    expect(next).toHaveBeenCalledWith(error)
  })

  it('forwards a thrown error to next', async () => {
    getServerFromIDMock.mockRejectedValueOnce(new Error('db down'))
    const next = vi.fn()
    await serverValidator(makeReq(), makeRes(), next)
    expect(next).toHaveBeenCalledWith(expect.any(Error))
  })
})
