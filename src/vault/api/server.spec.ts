import * as Sentry from '@sentry/node'
import { CURRENT_SALT_VERSION, getDefaultKdf, PROTOCOL_VERSION_HEADER, VAULT_PROTOCOL_VERSION } from '@vault/shared'
import DynamoDriver from '@vault/server/dynamo'
import createServer, { createLambdaProxy, getSignupThrottle, getUnknownAccountParams, MIN_PROTOCOL_VERSION } from './index'
import { FLOCK_DATA_VERSION } from '../../shared/flockDataVersion'
import * as secrets from '../secrets'
import { spyOnExports } from '../../utils/testUtils'

const CURRENT_PROTOCOL = { [PROTOCOL_VERSION_HEADER]: String(VAULT_PROTOCOL_VERSION) }

/** Fastify's logger writes to stdout itself, where Vitest can't silence it */
const createTestServer = (devMode: boolean) => createServer(devMode, { logLevel: 'silent' })

beforeEach(() => {
  spyOnExports(Sentry, {
    init: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    withScope: vi.fn((fn: (scope: any) => void) => {
      const scope = {
        setTag: vi.fn(),
        setUser: vi.fn(),
      }
      fn(scope)
    }),
  })
})

describe('createServer error reporting', () => {
  const originalEnv = process.env.SENTRY_DSN

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(Sentry.captureException).mockClear()
    process.env.SENTRY_DSN = 'https://fake@sentry.io/123'
  })

  afterEach(() => {
    process.env.SENTRY_DSN = originalEnv
    vi.restoreAllMocks()
  })

  it.each([
    { path: 'items.putSnapshots', payload: { account: 'test-account', snapshots: [] } },
    { path: 'sync.pollLog', payload: { account: 'test-account', after: 0 } },
  ])('turns $path away from a build from before the sync log, so it updates', async ({ path, payload }) => {
    const server = await createTestServer(true)
    try {
      const response = await server.inject({
        method: 'POST',
        url: `/trpc/${path}`,
        headers: { 'content-type': 'application/json', [PROTOCOL_VERSION_HEADER]: '4' },
        payload,
      })

      expect(response.statusCode).toBe(412)
      expect(response.json().error.message).toBe('CLIENT_OUTDATED')
      expect(Sentry.captureException).not.toHaveBeenCalled()
      expect(console.error).not.toHaveBeenCalled()
    } finally {
      await server.close()
    }
  })

  // Its snapshot has no `baseVersion`, which on its own would be a validation error
  it('turns a build from before base versions were required away as outdated', async () => {
    const server = await createTestServer(true)
    try {
      const response = await server.inject({
        method: 'POST',
        url: '/trpc/items.putSnapshots',
        headers: { 'content-type': 'application/json', [PROTOCOL_VERSION_HEADER]: '6' },
        payload: { account: 'test-account', snapshots: [{ itemId: 'item-1', snapshot: { iv: 'iv', cipher: 'cipher' } }] },
      })

      expect(response.statusCode).toBe(412)
      expect(response.json().error.message).toBe('CLIENT_OUTDATED')
    } finally {
      await server.close()
    }
  })

  // CLIENT_OUTDATED isn't reported, so nothing else would show a minimum that turns away current builds
  it('never turns away the current build', () => {
    expect(MIN_PROTOCOL_VERSION).toBeLessThanOrEqual(VAULT_PROTOCOL_VERSION)
  })

  it('suppresses expected UNAUTHORIZED client errors from Sentry', async () => {
    const server = await createTestServer(true)
    try {
      const response = await server.inject({
        method: 'POST',
        url: '/trpc/items.putSnapshots',
        headers: { 'content-type': 'application/json', ...CURRENT_PROTOCOL },
        payload: { account: 'test-account', snapshots: [] },
      })

      expect(response.statusCode).toBe(401)
      expect(Sentry.captureException).not.toHaveBeenCalled()
    } finally {
      await server.close()
    }
  })

  // Anyone can lock any ID, so reporting lockouts would let them use up the Sentry quota
  it('suppresses login lockouts from Sentry', async () => {
    const server = await createTestServer(true)
    try {
      const account = `unknown-${crypto.randomUUID()}`
      const attempt = () => server.inject({
        method: 'POST',
        url: '/trpc/accounts.login',
        headers: { 'content-type': 'application/json', ...CURRENT_PROTOCOL },
        payload: { account, authToken: 'wrong' },
      })
      let response = await attempt()
      for (let i = 0; i < 20 && response.statusCode !== 429; i += 1) {
        response = await attempt()
      }

      expect(response.statusCode).toBe(429)
      expect(Sentry.captureException).not.toHaveBeenCalled()
    } finally {
      await server.close()
    }
  })

  it('captures unexpected internal errors in Sentry with tRPC path tag', async () => {
    const server = await createTestServer(true)
    vi.spyOn(DynamoDriver.prototype, 'createAccount').mockRejectedValue(new Error('DynamoDB Connection Failure'))

    try {
      const response = await server.inject({
        method: 'POST',
        url: '/trpc/accounts.createAccount',
        headers: {
          'content-type': 'application/json',
          ...CURRENT_PROTOCOL,
        },
        payload: {
          authToken: 'mock-token',
          salt: 'mock-salt',
          saltVersion: 1,
          kdf: { algorithm: 'argon2id', memoryKiB: 65536, passes: 3, parallelism: 1 },
          keyring: 'mock-keyring',
          randomDataKeys: true,
        },
      })

      expect(response.statusCode).toBe(500)
      expect(Sentry.captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'DynamoDB Connection Failure' })
      )
    } finally {
      await server.close()
    }
  })
})

describe('createServer unknown accounts', () => {
  it('answers an unknown account with stable parameters shaped like a new account\'s', async () => {
    const server = await createTestServer(true)
    try {
      const input = encodeURIComponent(JSON.stringify({ account: `unknown-${crypto.randomUUID()}` }))
      const request = () => server.inject({ method: 'GET', url: `/trpc/accounts.getSecurityParams?input=${input}` })

      const first = await request()
      expect(first.statusCode).toBe(200)
      const params = first.json().result.data
      expect(params).toMatchObject({ saltVersion: CURRENT_SALT_VERSION, kdf: getDefaultKdf(), dataVersion: FLOCK_DATA_VERSION })
      expect(Buffer.from(params.salt, 'base64')).toHaveLength(16)
      expect((await request()).json().result.data).toEqual(params)
    } finally {
      await server.close()
    }
  })
})

describe('createServer queries', () => {
  // Clients POST queries so that account and item IDs stay out of URLs, and older builds still GET
  it('answers a query sent as a POST the same as a GET', async () => {
    const server = await createTestServer(true)
    try {
      const account = `unknown-${crypto.randomUUID()}`
      const input = encodeURIComponent(JSON.stringify({ account }))
      const viaGet = await server.inject({ method: 'GET', url: `/trpc/accounts.getSecurityParams?input=${input}` })
      const viaPost = await server.inject({
        method: 'POST',
        url: '/trpc/accounts.getSecurityParams',
        headers: { 'content-type': 'application/json' },
        payload: { account },
      })

      expect(viaPost.statusCode).toBe(200)
      expect(viaPost.json().result.data).toEqual(viaGet.json().result.data)
    } finally {
      await server.close()
    }
  })
})

describe('getUnknownAccountParams', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('uses the linked secret, and a fixed one only for a local server', () => {
    const readSecret = vi.spyOn(secrets, 'readSecret').mockReturnValue('configured')
    expect(getUnknownAccountParams(false)).toMatchObject({ secret: 'configured' })
    expect(readSecret).toHaveBeenCalledWith('UNKNOWN_ACCOUNT_SECRET')

    readSecret.mockReturnValue(undefined)
    expect(getUnknownAccountParams(true)?.secret).toBeTypeOf('string')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(getUnknownAccountParams(false)).toBeUndefined()
  })
})

describe('getSignupThrottle', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('derives a key from the linked secret, without using the secret itself', () => {
    const readSecret = vi.spyOn(secrets, 'readSecret').mockReturnValue('configured')
    const throttle = getSignupThrottle()
    expect(readSecret).toHaveBeenCalledWith('UNKNOWN_ACCOUNT_SECRET')
    expect(throttle?.secret).toBeTypeOf('string')
    expect(throttle?.secret).not.toContain('configured')
    expect(getSignupThrottle()).toEqual(throttle)

    readSecret.mockReturnValue('other')
    expect(getSignupThrottle()?.secret).not.toBe(throttle?.secret)
  })

  it("doesn't limit sign-ups without a linked secret, as on a local server", () => {
    vi.spyOn(secrets, 'readSecret').mockReturnValue(undefined)
    expect(getSignupThrottle()).toBeUndefined()
  })
})

describe('createServer sign-up limit', () => {
  const SIGNUP = {
    salt: 'salt',
    authToken: 'auth',
    saltVersion: CURRENT_SALT_VERSION,
    kdf: getDefaultKdf(),
    keyring: 'encrypted-keyring',
    randomDataKeys: true,
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("counts sign-ups by the client's network and refuses them once it has used up its limit", async () => {
    vi.spyOn(secrets, 'readSecret').mockReturnValue('configured')
    const reserveSignup = vi.spyOn(DynamoDriver.prototype, 'reserveSignup').mockResolvedValue(false)
    const createAccount = vi.spyOn(DynamoDriver.prototype, 'createAccount')
    const server = await createTestServer(true)
    try {
      const signUp = (remoteAddress: string, forwardedFor?: string) => server.inject({
        method: 'POST',
        url: '/trpc/accounts.createAccount',
        remoteAddress,
        headers: {
          'content-type': 'application/json',
          [PROTOCOL_VERSION_HEADER]: String(VAULT_PROTOCOL_VERSION),
          ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}),
        },
        payload: SIGNUP,
      })

      // A forwarded address is ignored: only the connection's address counts
      const response = await signUp('2001:db8:1:2::1', '198.51.100.1')
      expect(response.statusCode).toBe(429)
      expect(createAccount).not.toHaveBeenCalled()

      await signUp('2001:db8:1:2:ffff::2', '198.51.100.2')
      await signUp('198.51.100.1')
      const [first, sameNetwork, forwardedAddress] = reserveSignup.mock.calls.map(([reservation]) => reservation.key)
      expect(sameNetwork).toBe(first)
      expect(forwardedAddress).not.toBe(first)
    } finally {
      await server.close()
    }
  })

  it("counts API Gateway's source address, not the client's X-Forwarded-For", async () => {
    vi.spyOn(secrets, 'readSecret').mockReturnValue('configured')
    const reserveSignup = vi.spyOn(DynamoDriver.prototype, 'reserveSignup').mockResolvedValue(false)
    const server = await createTestServer(true)
    // Before the server starts, as in production
    const proxy = createLambdaProxy(server)
    try {
      await server.inject({
        method: 'POST',
        url: '/trpc/accounts.createAccount',
        remoteAddress: '203.0.113.7',
        headers: { 'content-type': 'application/json', ...CURRENT_PROTOCOL },
        payload: SIGNUP,
      })
      // An HTTP API event (payload format 2.0), trimmed to what the adapter reads
      const response = await proxy({
        version: '2.0',
        routeKey: '$default',
        rawPath: '/trpc/accounts.createAccount',
        rawQueryString: '',
        headers: {
          'content-type': 'application/json',
          host: 'api.flock.cross-code.org',
          'x-forwarded-for': '198.51.100.1, 203.0.113.7',
          ...CURRENT_PROTOCOL,
        },
        requestContext: {
          domainName: 'api.flock.cross-code.org',
          http: { method: 'POST', path: '/trpc/accounts.createAccount', sourceIp: '203.0.113.7' },
        },
        body: JSON.stringify(SIGNUP),
        isBase64Encoded: false,
      }, {})
      expect(response.statusCode).toBe(429)

      const [direct, viaGateway] = reserveSignup.mock.calls.map(([reservation]) => reservation.key)
      expect(viaGateway).toBe(direct)
    } finally {
      await server.close()
    }
  })
})

describe('createServer CORS', () => {
  const originalSiteOrigin = process.env.SITE_ORIGIN
  const originalAllowLocalhost = process.env.ALLOW_LOCALHOST_ORIGINS

  beforeEach(() => {
    process.env.SITE_ORIGIN = 'https://flock.cross-code.org'
    delete process.env.ALLOW_LOCALHOST_ORIGINS
  })

  afterEach(() => {
    process.env.SITE_ORIGIN = originalSiteOrigin
    if (originalSiteOrigin === undefined) delete process.env.SITE_ORIGIN
    process.env.ALLOW_LOCALHOST_ORIGINS = originalAllowLocalhost
    if (originalAllowLocalhost === undefined) delete process.env.ALLOW_LOCALHOST_ORIGINS
    vi.restoreAllMocks()
  })

  async function preflight(devMode: boolean, origin: string) {
    const server = await createTestServer(devMode)
    try {
      return await server.inject({
        method: 'OPTIONS',
        url: '/trpc/accounts.getSecurityParams',
        headers: { origin, 'access-control-request-method': 'POST' },
      })
    } finally {
      await server.close()
    }
  }

  it('allows the stage\'s own site, without credentials', async () => {
    const response = await preflight(false, 'https://flock.cross-code.org')
    expect(response.headers['access-control-allow-origin']).toBe('https://flock.cross-code.org')
    expect(response.headers['access-control-allow-credentials']).toBeUndefined()
  })

  it.each([
    'https://flock-staging.cross-code.org',
    'https://flock-evil.cross-code.org',
    'http://localhost:5173',
  ])('turns away %s from a deployed stage', async origin => {
    const response = await preflight(false, origin)
    expect(response.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('allows localhost on a local server or under sst dev', async () => {
    expect((await preflight(true, 'http://localhost:5173')).headers['access-control-allow-origin'])
      .toBe('http://localhost:5173')

    process.env.ALLOW_LOCALHOST_ORIGINS = 'true'
    expect((await preflight(false, 'http://localhost:5173')).headers['access-control-allow-origin'])
      .toBe('http://localhost:5173')
  })

  it('allows no origins when a deployed stage has no SITE_ORIGIN', async () => {
    delete process.env.SITE_ORIGIN
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await preflight(false, 'https://flock.cross-code.org')
    expect(response.headers['access-control-allow-origin']).toBeUndefined()
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('SITE_ORIGIN'))
  })
})
