import { createTRPCProxyClient } from '@trpc/client'
import type { VaultRouter } from '@vault/server'
import { configureVaultStorageNames, createVaultStorageNames } from '../shared/storageNames'
import { PROTOCOL_VERSION_HEADER, VAULT_PROTOCOL_VERSION } from '@vault/shared'
import { classifySyncError } from '../utils/errorClassifier'
import { configureVaultEndpoint, createVaultLinks, getUntrackedVaultTrpcClient } from './vaultTrpcClient'
import { getTrackedFetch } from './trackedFetch'
import { setApiAuthToken } from './runtime'

function trpcErrorResponse(message: string, code: string, httpStatus: number) {
  return new Response(
    JSON.stringify([{ error: { message, code: -32000, data: { code, httpStatus } } }]),
    { status: httpStatus, headers: { 'content-type': 'application/json' } },
  )
}

describe('createVaultLinks', () => {
  const postMessage = vi.fn()

  beforeEach(() => {
    configureVaultStorageNames(createVaultStorageNames('test'))
    postMessage.mockReset()
    vi.stubGlobal('BroadcastChannel', class {
      postMessage = postMessage
      close() {}
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function createClient(customFetch: typeof fetch) {
    return createTRPCProxyClient<VaultRouter>({
      links: createVaultLinks({ url: 'http://vault.test/trpc', customFetch }),
    })
  }

  it("sends this build's protocol version", async () => {
    const customFetch = vi.fn<typeof fetch>(async () => trpcErrorResponse('Unauthorized', 'UNAUTHORIZED', 401))

    await expect(createClient(customFetch).accounts.raiseDataVersion.mutate({ account: 'acct' })).rejects.toThrow()

    const headers = new Headers(customFetch.mock.calls[0][1]?.headers)
    expect(headers.get(PROTOCOL_VERSION_HEADER)).toBe(String(VAULT_PROTOCOL_VERSION))
  })

  it("sends the realm's current session token", async () => {
    const customFetch = vi.fn<typeof fetch>(async () => trpcErrorResponse('Unauthorized', 'UNAUTHORIZED', 401))
    const client = createClient(customFetch)

    setApiAuthToken('first-token')
    await expect(client.accounts.raiseDataVersion.mutate({ account: 'acct' })).rejects.toThrow()
    setApiAuthToken('second-token')
    await expect(client.accounts.raiseDataVersion.mutate({ account: 'acct' })).rejects.toThrow()
    setApiAuthToken('')

    expect(new Headers(customFetch.mock.calls[0][1]?.headers).get('Authorization')).toBe('Basic first-token')
    const headers = new Headers(customFetch.mock.calls[1][1]?.headers)
    expect(headers.get('Authorization')).toBe('Basic second-token')
    expect(headers.get(PROTOCOL_VERSION_HEADER)).toBe(String(VAULT_PROTOCOL_VERSION))
  })

  it('sends queries as POSTs, keeping their input out of the URL', async () => {
    const customFetch = vi.fn<typeof fetch>(async () => trpcErrorResponse('Not found', 'NOT_FOUND', 404))

    await expect(createClient(customFetch).accounts.getSecurityParams.query({ account: 'secret-acct' })).rejects.toThrow()

    const [url, init] = customFetch.mock.calls[0]
    expect(init?.method).toBe('POST')
    expect(String(url)).not.toContain('secret-acct')
    expect(String(init?.body)).toContain('secret-acct')
  })

  it('announces when the server says this build is too old', async () => {
    const customFetch = vi.fn<typeof fetch>(async () => trpcErrorResponse('CLIENT_OUTDATED', 'PRECONDITION_FAILED', 412))

    await expect(createClient(customFetch).accounts.raiseDataVersion.mutate({ account: 'acct' })).rejects.toThrow()

    expect(postMessage).toHaveBeenCalledWith({ type: 'CLIENT_OUTDATED' })
  })

  it('does not announce other errors', async () => {
    const customFetch = vi.fn<typeof fetch>(async () => trpcErrorResponse('Unauthorized', 'UNAUTHORIZED', 401))

    await expect(createClient(customFetch).accounts.raiseDataVersion.mutate({ account: 'acct' })).rejects.toThrow()

    expect(postMessage).not.toHaveBeenCalled()
  })

  describe('a failed response whose body is not JSON', () => {
    const htmlResponse = (status: number, headers?: HeadersInit) => new Response('<html></html>', { status, headers })

    it('keeps its status for a request on its own', async () => {
      const client = createClient(async () => htmlResponse(503))

      const error = await client.accounts.raiseDataVersion.mutate({ account: 'acct' }).catch((err: unknown) => err)

      expect(classifySyncError(error)).toMatchObject({ status: 503, isNetwork: true })
    })

    it('keeps its status for every request of a batch', async () => {
      const customFetch = vi.fn<typeof fetch>(async () => htmlResponse(503))
      const client = createClient(customFetch)

      const results = await Promise.allSettled([
        client.accounts.raiseDataVersion.mutate({ account: 'acct-1' }),
        client.accounts.raiseDataVersion.mutate({ account: 'acct-2' }),
      ])

      expect(customFetch).toHaveBeenCalledTimes(1)
      expect(results.map(result => result.status === 'rejected' && classifySyncError(result.reason).status)).toEqual([503, 503])
    })

    it("keeps its status for the worker's background requests", async () => {
      vi.stubGlobal('fetch', async () => htmlResponse(503))
      configureVaultEndpoint('http://vault.test')
      try {
        const error = await getUntrackedVaultTrpcClient().accounts.raiseDataVersion.mutate({ account: 'acct' })
          .catch((err: unknown) => err)
        expect(classifySyncError(error).status).toBe(503)
      } finally {
        configureVaultEndpoint('')
      }
    })

    // The tracked fetch throws its own error for a body it can tell isn't JSON, and returns this one
    it('keeps its status through the tracked fetch when it claims to be JSON', async () => {
      vi.stubGlobal('fetch', async () => htmlResponse(503, { 'content-type': 'application/json' }))
      const client = createClient(getTrackedFetch(() => {}, () => {}))

      const error = await client.accounts.raiseDataVersion.mutate({ account: 'acct' }).catch((err: unknown) => err)

      expect(classifySyncError(error).status).toBe(503)
    })

    it('reports an abort while its body is arriving as an abort', async () => {
      const controller = new AbortController()
      const client = createClient(async (_input, init) => new Response(new ReadableStream({
        start(stream) {
          init?.signal?.addEventListener('abort', () => stream.error(init.signal?.reason))
          setTimeout(() => controller.abort(), 0)
        },
      }), { status: 503 }))

      const error = await client.accounts.raiseDataVersion.mutate({ account: 'acct' }, { signal: controller.signal })
        .catch((err: unknown) => err)

      expect(classifySyncError(error)).toMatchObject({ isAbort: true, status: undefined })
    })
  })

  describe('through trackedFetch', () => {
    const stop = vi.fn()

    function createTrackedClient(response: () => Response) {
      vi.stubGlobal('fetch', vi.fn(async () => response()))
      return createClient(getTrackedFetch(() => {}, stop))
    }

    beforeEach(() => {
      stop.mockReset()
    })

    it('announces when the server says this build is too old', async () => {
      const client = createTrackedClient(() => trpcErrorResponse('CLIENT_OUTDATED', 'PRECONDITION_FAILED', 412))

      await expect(client.accounts.raiseDataVersion.mutate({ account: 'acct' })).rejects.toThrow()

      expect(postMessage).toHaveBeenCalledWith({ type: 'CLIENT_OUTDATED' })
    })

    it("keeps the server's error code and message", async () => {
      const client = createTrackedClient(() => trpcErrorResponse('Incorrect current password', 'UNAUTHORIZED', 401))

      const error = await client.accounts.raiseDataVersion.mutate({ account: 'acct' }).catch((err: unknown) => err)

      expect(error).toMatchObject({ message: 'Incorrect current password', data: { code: 'UNAUTHORIZED', httpStatus: 401 } })
    })
  })
})
