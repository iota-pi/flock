import { classifySyncError, isRequestFailure } from './errorClassifier'
import { AbortError } from './abort'
import { MissingKeyError } from '../worker/utils/decryptWithKeyResolution'
import { StaleKeyringError, VaultNotInitializedError } from '../keys/Keyring'
import { RequestTimeoutError } from '../keys/requestTimeout'
import { AuthError, AuthExpiredError } from '../worker/SyncApiClient'
import { gatewayResponse, jsonResponse, requestError } from '../../test/vaultResponses'
import { getTrackedFetch } from '../keys/trackedFetch'

/** An error response as the vault's server writes it */
function serverResponse(code: string, httpStatus: number, message: string = code) {
  return jsonResponse(httpStatus, [{ error: { code: -32000, message, data: { code, httpStatus } } }])
}

function named(name: string, message: string) {
  const error = new Error(message)
  error.name = name
  return error
}

const FLAGS = ['isAbort', 'isAuth', 'isNetwork', 'isServerError', 'isTransientVault', 'isMissingKey'] as const

/** The flags set for an error, and whether it fails a request as a whole */
function flagsOf(error: unknown): string[] {
  const classified = classifySyncError(error)
  const flags: string[] = FLAGS.filter(flag => classified[flag])
  return isRequestFailure(error) ? [...flags, 'requestFailure'] : flags
}

describe('real errors from each source', () => {
  describe("the server's error responses, through the vault links", () => {
    it.each([
      ['a rejected session', serverResponse('UNAUTHORIZED', 401), ['isAuth', 'requestFailure']],
      ['a server failure', serverResponse('INTERNAL_SERVER_ERROR', 500, 'Internal server error'), ['isServerError', 'requestFailure']],
      ['a procedure that timed out', serverResponse('TIMEOUT', 408), ['isNetwork', 'requestFailure']],
      ['a quota or rate limit', serverResponse('TOO_MANY_REQUESTS', 429), ['isNetwork', 'requestFailure']],
      ['an outdated build', serverResponse('PRECONDITION_FAILED', 412, 'CLIENT_OUTDATED'), ['requestFailure']],
      ['a forbidden request', serverResponse('FORBIDDEN', 403), []],
      ['a bad request', serverResponse('BAD_REQUEST', 400), []],
      ['a missing item', serverResponse('NOT_FOUND', 404), []],
      ['a payload too large', serverResponse('PAYLOAD_TOO_LARGE', 413), []],
    ])('classifies %s', async (_, response, expected) => {
      const error = await requestError(async () => response)

      expect(classifySyncError(error).status).toBe(response.status)
      expect(flagsOf(error)).toEqual(expected)
    })
  })

  // The tRPC client can't read these bodies as errors, so only the response says what happened
  describe('JSON responses tRPC did not write, through the vault links', () => {
    it.each([
      [400, 'Bad Request', []],
      [401, 'Unauthorized', ['isAuth', 'requestFailure']],
      [403, 'Forbidden', []],
      [404, 'Not Found', []],
      [408, 'Request Timeout', ['isNetwork', 'requestFailure']],
      [413, 'Request Entity Too Large', []],
      [429, 'Too Many Requests', ['isNetwork', 'requestFailure']],
      [500, 'Internal Server Error', ['isServerError', 'requestFailure']],
      [502, 'Bad Gateway', ['isNetwork', 'isServerError', 'requestFailure']],
      [503, 'Service Unavailable', ['isNetwork', 'isServerError', 'requestFailure']],
      [504, 'Gateway Timeout', ['isNetwork', 'isServerError', 'requestFailure']],
    ])('classifies a %i by its status', async (status, message, expected) => {
      const error = await requestError(async () => gatewayResponse(status, message))

      expect(classifySyncError(error).status).toBe(status)
      expect(flagsOf(error)).toEqual(expected)
    })

    it("takes the server's own status over the response's, which covers a whole batch", async () => {
      const error = await requestError(async () => jsonResponse(207, [
        { error: { code: -32001, message: 'UNAUTHORIZED', data: { code: 'UNAUTHORIZED', httpStatus: 401 } } },
      ]))

      expect(classifySyncError(error).status).toBe(401)
      expect(flagsOf(error)).toEqual(['isAuth', 'requestFailure'])
    })
  })

  describe('responses that are not JSON, through the vault links', () => {
    const HTML = '<html><head><title>Service Unavailable</title></head></html>'
    /** How each browser's `response.json()` fails. Only Chrome's message, which is Node's too, quotes the body. */
    const BROWSERS: [string, ((body: string) => string) | null][] = [
      ['Chrome', null],
      ['Firefox', body => body === ''
        ? 'JSON.parse: unexpected end of data at line 1 column 1 of the JSON data'
        : 'JSON.parse: unexpected character at line 1 column 1 of the JSON data'],
      ['Safari', () => 'The string did not match the expected pattern.'],
    ]

    describe.each(BROWSERS)('in %s', (_, wording) => {
      beforeEach(() => {
        if (!wording) return
        vi.spyOn(Response.prototype, 'json').mockImplementation(async function (this: Response) {
          const body = await this.text()
          try {
            return JSON.parse(body)
          } catch {
            throw new SyntaxError(wording(body))
          }
        })
      })

      afterEach(() => {
        vi.restoreAllMocks()
      })

      describe.each([
        ['an HTML page', HTML],
        ['an empty body', ''],
        ['plain text', 'Service Unavailable'],
        ['plain text that starts like JSON', '503 Service Unavailable'],
      ])('with %s', (_body, body) => {
        it.each([
          [400, []],
          [401, ['isAuth', 'requestFailure']],
          [403, []],
          [413, []],
          [429, ['isNetwork', 'requestFailure']],
          [500, ['isServerError', 'requestFailure']],
          [503, ['isNetwork', 'isServerError', 'requestFailure']],
        ])('classifies a %i by its status', async (status, expected) => {
          const error = await requestError(async () => new Response(body, { status }))

          expect(classifySyncError(error).status).toBe(status)
          expect(flagsOf(error)).toEqual(expected)
        })
      })

      // The server answered, and may have done what was asked, so this is neither an outage nor a refusal
      it.each([
        ['an HTML page', HTML],
        ['an empty body', ''],
        ['plain text', 'Service Unavailable'],
      ])('does not take a 200 with %s for an outage', async (_body, body) => {
        const error = await requestError(async () => new Response(body, { status: 200 }))

        expect(classifySyncError(error).status).toBeUndefined()
        expect(flagsOf(error)).toEqual([])
      })
    })

    it('goes by the status when the request went through the tracked fetch', async () => {
      vi.stubGlobal('fetch', async () => new Response('', { status: 503 }))
      try {
        const error = await requestError(getTrackedFetch(() => {}, () => {}))
        expect(classifySyncError(error).status).toBe(503)
        expect(flagsOf(error)).toEqual(['isNetwork', 'isServerError', 'requestFailure'])
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  describe('requests that got no response, bare and through the vault links', () => {
    it.each([
      ['Chrome', new TypeError('Failed to fetch')],
      ['Firefox', new TypeError('NetworkError when attempting to fetch resource.')],
      ['Safari', new TypeError('Load failed')],
      ['Safari, connection lost', new TypeError('The network connection was lost.')],
      ['Safari, offline', new TypeError('The Internet connection appears to be offline.')],
      ['Safari, timed out', new TypeError('The request timed out.')],
      ['a stalled request', new RequestTimeoutError(30_000)],
    ])('classifies %s as a network failure', async (_, failure) => {
      expect(flagsOf(failure)).toEqual(['isNetwork', 'requestFailure'])
      const error = await requestError(async () => { throw failure })
      expect(flagsOf(error)).toEqual(['isNetwork', 'requestFailure'])
    })
  })

  describe('DOMExceptions', () => {
    it.each([
      ['AbortError', new DOMException('The operation was aborted.', 'AbortError'), ['isAbort', 'isNetwork', 'requestFailure']],
      ['TimeoutError', new DOMException('signal timed out', 'TimeoutError'), ['isAbort', 'isNetwork', 'requestFailure']],
      ['NetworkError', new DOMException('A network error occurred.', 'NetworkError'), ['isNetwork', 'requestFailure']],
      ['QuotaExceededError', new DOMException('The quota has been exceeded.', 'QuotaExceededError'), []],
      ['InvalidStateError', new DOMException('The database connection is closing.', 'InvalidStateError'), []],
      ['OperationError', new DOMException('', 'OperationError'), []],
    ])('classifies %s', (_, error, expected) => {
      expect(flagsOf(error)).toEqual(expected)
    })
  })

  describe("the engine's own errors", () => {
    it.each([
      ['a locked vault', new VaultNotInitializedError(), ['isTransientVault']],
      ['a skipped key wait', new MissingKeyError('2', 'Key version 2 missing and wait skipped'), ['isMissingKey']],
      ['a key wait that timed out', new MissingKeyError('2', 'Timed out waiting for key version 2'), ['isMissingKey']],
      ['a key not in the keyring', new Error('Vault key version 3 not found in keyring'), []],
      ['a stale keyring', new StaleKeyringError('2'), []],
      ['no session token', new AuthError(), ['isAuth', 'requestFailure']],
      ['an expired session', new AuthExpiredError('Authentication session expired'), ['isAuth', 'requestFailure']],
      [
        'a token refresh the main thread never answered',
        named('NetworkError', 'Timed out waiting for the main thread to refresh the session'),
        ['isNetwork', 'requestFailure'],
      ],
      ['an index lock timeout', new Error('Index lock request timed out after 10000ms'), []],
      ['a stopped worker', new Error('SyncWorker not initialized. Call initRepo first.'), []],
      ['a cancelled run', new AbortError('Sync stopped'), ['isAbort', 'isNetwork', 'requestFailure']],
      [
        'a locked vault under a wrapper',
        new Error('Snapshot build failed', { cause: new VaultNotInitializedError() }),
        ['isTransientVault'],
      ],
    ])('classifies %s', (_, error, expected) => {
      expect(flagsOf(error)).toEqual(expected)
    })
  })
})

describe('classifySyncError', () => {
  describe('null, undefined, and non-error inputs', () => {
    it('handles null and undefined', () => {
      const resNull = classifySyncError(null)
      expect(resNull).toEqual({
        isAbort: false,
        isAuth: false,
        isNetwork: false,
        isServerError: false,
        isTransientVault: false,
        isMissingKey: false,
        status: undefined,
        message: '',
      })

      const resUndef = classifySyncError(undefined)
      expect(resUndef).toEqual({
        isAbort: false,
        isAuth: false,
        isNetwork: false,
        isServerError: false,
        isTransientVault: false,
        isMissingKey: false,
        status: undefined,
        message: '',
      })
    })

    it('handles primitive string message', () => {
      const res = classifySyncError('Something went wrong')
      expect(res.message).toBe('Something went wrong')
      expect(res.isAuth).toBe(false)
      expect(res.isServerError).toBe(false)
    })
  })

  describe('offline state', () => {
    it('sets isNetwork to true when navigator.onLine is false', () => {
      const originalNavigator = globalThis.navigator
      try {
        Object.defineProperty(globalThis, 'navigator', {
          value: { onLine: false },
          configurable: true,
          writable: true,
        })
        expect(classifySyncError(null).isNetwork).toBe(true)
        expect(classifySyncError(new Error('Random failure')).isNetwork).toBe(true)
      } finally {
        Object.defineProperty(globalThis, 'navigator', {
          value: originalNavigator,
          configurable: true,
          writable: true,
        })
      }
    })
  })

  describe('abort errors', () => {
    it('identifies AbortError instance', () => {
      const classified = classifySyncError(new AbortError('User cancelled'))
      expect(classified.isAbort).toBe(true)
      expect(classified.message).toBe('User cancelled')
    })

    it('identifies error with name AbortError or TimeoutError', () => {
      const abortErr = new Error('aborted')
      abortErr.name = 'AbortError'
      expect(classifySyncError(abortErr).isAbort).toBe(true)

      const timeoutErr = new Error('timeout')
      timeoutErr.name = 'TimeoutError'
      expect(classifySyncError(timeoutErr).isAbort).toBe(true)
    })

    it('identifies DOMException AbortError', () => {
      const domErr = new DOMException('aborted', 'AbortError')
      expect(classifySyncError(domErr).isAbort).toBe(true)
    })

    it('identifies nested cause abort error', () => {
      const outer = new Error('Worker stopped', { cause: new AbortError() })
      expect(classifySyncError(outer).isAbort).toBe(true)
    })
  })

  describe('auth errors', () => {
    it('identifies a 401 status and the UNAUTHORIZED code', () => {
      expect(classifySyncError({ httpStatus: 401 }).isAuth).toBe(true)
      expect(classifySyncError({ statusCode: 401 }).isAuth).toBe(true)
      expect(classifySyncError({ data: { httpStatus: 401 } }).isAuth).toBe(true)
      expect(classifySyncError({ code: 'UNAUTHORIZED' }).isAuth).toBe(true)
    })

    it('ignores 403 and FORBIDDEN, which the server never sends', () => {
      expect(classifySyncError({ status: 403 }).isAuth).toBe(false)
      expect(classifySyncError({ shape: { data: { httpStatus: 403 } } }).isAuth).toBe(false)
      expect(classifySyncError({ data: { code: 'FORBIDDEN' } }).isAuth).toBe(false)
    })

    it("identifies SyncApiClient's auth errors by name", () => {
      expect(classifySyncError(named('AuthError', 'No active session token available')).isAuth).toBe(true)
      expect(classifySyncError(named('AuthExpiredError', 'Session expired')).isAuth).toBe(true)
      expect(classifySyncError(named('ForbiddenError', 'Access denied')).isAuth).toBe(false)
    })

    it('rejects primitives and unrelated errors containing unauthorized text', () => {
      expect(classifySyncError('Unauthorized').isAuth).toBe(false)
      expect(classifySyncError(401).isAuth).toBe(false)
      expect(classifySyncError(new Error('unauthorized access to proxy')).isAuth).toBe(false)
    })

    it('identifies auth error in nested cause', () => {
      const outer = new Error('Request failed', { cause: { httpStatus: 401 } })
      const classified = classifySyncError(outer)
      expect(classified.isAuth).toBe(true)
      expect(classified.status).toBe(401)
    })
  })

  describe('network errors', () => {
    it('detects standard fetch error messages', () => {
      expect(classifySyncError(new TypeError('Failed to fetch')).isNetwork).toBe(true)
      expect(classifySyncError(new Error('The network connection was lost.')).isNetwork).toBe(true)
      expect(classifySyncError(new Error('net::ERR_INTERNET_DISCONNECTED')).isNetwork).toBe(true)
    })

    // Not seen from a browser we test, but WebKit can pass on the system's wording
    it.each([
      'Could not connect: Connection refused',
      'Connection reset by peer',
      'Connection timed out',
    ])('detects "%s"', message => {
      expect(classifySyncError(new TypeError(message)).isNetwork).toBe(true)
    })

    it("ignores the engine's own timeouts and messages that only mention the network", () => {
      expect(classifySyncError(new Error('Sync worker shutdown timed out')).isNetwork).toBe(false)
      expect(classifySyncError(new Error('Heartbeat timeout')).isNetwork).toBe(false)
      expect(classifySyncError(new Error('Re-encryption aborted: network error (x)')).isNetwork).toBe(false)
      expect(classifySyncError(new Error('offline')).isNetwork).toBe(false)
    })

    it('detects transient network HTTP statuses', () => {
      expect(classifySyncError({ httpStatus: 502 }).isNetwork).toBe(true)
      expect(classifySyncError({ httpStatus: 503 }).isNetwork).toBe(true)
      expect(classifySyncError({ httpStatus: 504 }).isNetwork).toBe(true)
      expect(classifySyncError({ httpStatus: 408 }).isNetwork).toBe(true)
      expect(classifySyncError({ httpStatus: 429 }).isNetwork).toBe(true)
    })

    it('identifies network error in nested cause', () => {
      const outer = new Error('RPC error', { cause: new TypeError('Failed to fetch') })
      expect(classifySyncError(outer).isNetwork).toBe(true)
    })
  })

  describe('server errors', () => {
    it('detects 5xx HTTP statuses', () => {
      expect(classifySyncError({ httpStatus: 500 }).isServerError).toBe(true)
      expect(classifySyncError({ httpStatus: 502 }).isServerError).toBe(true)
      expect(classifySyncError({ httpStatus: 503 }).isServerError).toBe(true)
      expect(classifySyncError({ httpStatus: 599 }).isServerError).toBe(true)
      expect(classifySyncError({ httpStatus: 400 }).isServerError).toBe(false)
    })

    it('identifies server error in nested cause', () => {
      const outer = new Error('Outer', { cause: { status: 500 } })
      expect(classifySyncError(outer).isServerError).toBe(true)
    })
  })

  describe('transient vault errors', () => {
    it('identifies VaultNotInitializedError instance and name', () => {
      expect(classifySyncError(new VaultNotInitializedError()).isTransientVault).toBe(true)
      const err = new Error('Not ready')
      err.name = 'VaultNotInitializedError'
      expect(classifySyncError(err).isTransientVault).toBe(true)
    })

    it('ignores messages that only mention a locked or uninitialised vault', () => {
      expect(classifySyncError(new Error('Vault is locked')).isTransientVault).toBe(false)
      expect(classifySyncError('VaultNotInitializedError').isTransientVault).toBe(false)
      expect(classifySyncError({ message: 'SyncBridge not initialized' }).isTransientVault).toBe(false)
    })

    it('identifies transient vault error in nested cause', () => {
      const outer = new Error('Snapshot failure', {
        cause: new Error('Mid failure', { cause: new VaultNotInitializedError() }),
      })
      expect(classifySyncError(outer).isTransientVault).toBe(true)
    })
  })

  describe('missing key errors', () => {
    it('identifies MissingKeyError instance and extracts kver', () => {
      const err = new MissingKeyError('k2', 'Key missing')
      const classified = classifySyncError(err)
      expect(classified.isMissingKey).toBe(true)
      expect(classified.kver).toBe('k2')
      expect(classified.message).toBe('Key missing')
    })

    it('identifies duck-typed MissingKeyError and extracts kver', () => {
      const duckTyped = { name: 'MissingKeyError', kver: 'k3', message: 'Missing key 3' }
      const classified = classifySyncError(duckTyped)
      expect(classified.isMissingKey).toBe(true)
      expect(classified.kver).toBe('k3')
    })

    it('identifies missing key in nested cause', () => {
      const outer = new Error('Decryption failed', { cause: new MissingKeyError('k4') })
      const classified = classifySyncError(outer)
      expect(classified.isMissingKey).toBe(true)
      expect(classified.kver).toBe('k4')
    })
  })

  describe('error parsing', () => {
    it('uses the string form of non-string primitives as the message', () => {
      expect(classifySyncError(123).message).toBe('123')
    })

    it('uses an empty message for objects without a string message', () => {
      expect(classifySyncError({ status: 500 }).message).toBe('')
      expect(classifySyncError({ message: 42 }).message).toBe('')
    })

    it('extracts name, message and code from a standard Error', () => {
      const error = Object.assign(new TypeError('Invalid type'), { code: 'UNAUTHORIZED' })
      const classified = classifySyncError(error)
      expect(classified.message).toBe('Invalid type')
      expect(classified.status).toBeUndefined()
      expect(classified.isAuth).toBe(true)
    })

    it('parses numeric string statuses and ignores non-numeric ones', () => {
      expect(classifySyncError({ status: '503' }).status).toBe(503)
      expect(classifySyncError({ status: '5xx' }).status).toBeUndefined()
      expect(classifySyncError({ status: Number.NaN }).status).toBeUndefined()
    })

    it('prefers the tRPC data envelope over top-level properties', () => {
      const classified = classifySyncError({ status: 500, code: 'INTERNAL_SERVER_ERROR', data: { httpStatus: 401, code: 'UNAUTHORIZED' } })
      expect(classified.status).toBe(401)
      expect(classified.isAuth).toBe(true)
      expect(classified.isServerError).toBe(false)
    })

    it('takes the outermost status, falling back to the first status in the cause chain', () => {
      expect(classifySyncError({ status: 400, cause: { status: 503 } }).status).toBe(400)
      expect(classifySyncError({ message: 'Outer', cause: { cause: { status: 503 } } })).toMatchObject({
        status: 503,
        message: 'Outer',
        isNetwork: true,
      })
    })

    it('takes the outermost kver in the cause chain', () => {
      expect(classifySyncError({ kver: 'k1', cause: { name: 'MissingKeyError', kver: 'k2' } })).toMatchObject({
        isMissingKey: true,
        kver: 'k1',
      })
    })

    it('handles circular cause references without hanging', () => {
      const errorA: Error & { cause?: unknown } = new Error('Error A')
      const errorB: Error & { cause?: unknown } = new Error('Error B', { cause: errorA })
      errorA.cause = errorB
      const classified = classifySyncError(errorA)
      expect(classified.message).toBe('Error A')
      expect(classified.isNetwork).toBe(false)
    })
  })

  describe('multi-flag classification in a single pass', () => {
    it('classifies 503 error as both server error and network error', () => {
      const err = { httpStatus: 503, message: '503 Service Unavailable' }
      const classified = classifySyncError(err)
      expect(classified.isServerError).toBe(true)
      expect(classified.isNetwork).toBe(true)
      expect(classified.isAuth).toBe(false)
      expect(classified.status).toBe(503)
      expect(classified.message).toBe('503 Service Unavailable')
    })
  })
})

describe('isRequestFailure', () => {
  it.each([
    ['a network error', new TypeError('Failed to fetch')],
    ['a 5xx', { message: 'boom', data: { httpStatus: 500 } }],
    ['a 429', { message: 'slow down', data: { httpStatus: 429 } }],
    ['a rejected session', { message: 'UNAUTHORIZED', data: { httpStatus: 401 } }],
    ['an outdated build', { message: 'CLIENT_OUTDATED', data: { code: 'PRECONDITION_FAILED', httpStatus: 412 } }],
  ])('is true for %s', (_, error) => {
    expect(isRequestFailure(error)).toBe(true)
  })

  it.each([
    ['a bad request', { message: 'bad input', data: { httpStatus: 400, code: 'BAD_REQUEST' } }],
    ['a plain error', new Error('corrupt doc')],
  ])('is false for %s', (_, error) => {
    expect(isRequestFailure(error)).toBe(false)
  })
})
