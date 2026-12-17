import type { MockInstance } from 'vitest'
import * as accountClient from './AccountClient'
import * as deviceToken from './deviceToken'
import { getApiAuthToken, setApiAuthToken } from './runtime'
import { clearKeyData, establishSessionFromKeyHash, handleSessionExpired, lockVaultKeys } from './session'
import { vaultKeys } from './VaultKeyState'
import * as vaultTrpcClient from './vaultTrpcClient'
import { configureVaultStorageNames, createVaultStorageNames } from '../shared/storageNames'
import { createLinkedClient, gatewayResponse } from '../../test/vaultResponses'

describe('ending the session on the server', () => {
  let endSession: MockInstance<typeof accountClient.endSession>

  beforeEach(() => {
    vi.restoreAllMocks()
    endSession = vi.spyOn(accountClient, 'endSession').mockResolvedValue(undefined)
  })

  afterEach(() => {
    vaultKeys.clear()
    setApiAuthToken('')
  })

  it('ends the session when the keys are cleared', () => {
    vaultKeys.activeAccount = 'acct-1'
    setApiAuthToken('session-1')

    clearKeyData()

    expect(endSession).toHaveBeenCalledExactlyOnceWith('acct-1', 'session-1')
    expect(getApiAuthToken()).toBe('')
  })

  it('locks at once, without waiting for the server or failing when it can\'t be reached', async () => {
    endSession.mockReturnValue(new Promise(() => {}))
    vaultKeys.activeAccount = 'acct-1'
    setApiAuthToken('session-1')
    await lockVaultKeys()
    expect(getApiAuthToken()).toBe('')

    endSession.mockRejectedValue(new Error('offline'))
    vaultKeys.activeAccount = 'acct-1'
    setApiAuthToken('session-2')
    await expect(lockVaultKeys()).resolves.toBeUndefined()
    expect(endSession).toHaveBeenLastCalledWith('acct-1', 'session-2')
  })

  it('has nothing to end without a session', () => {
    vaultKeys.activeAccount = 'acct-1'
    clearKeyData()
    expect(endSession).not.toHaveBeenCalled()
  })

  it('ends a session that arrives after the vault was locked', async () => {
    vi.spyOn(deviceToken, 'loadDeviceToken').mockResolvedValue({ token: 'device', stored: true })
    vi.spyOn(accountClient, 'getSession').mockImplementation(async () => {
      vaultKeys.clear()
      return 'late-session'
    })

    await expect(establishSessionFromKeyHash('acct-1', 'key-hash')).rejects.toThrow('locked')

    expect(endSession).toHaveBeenCalledExactlyOnceWith('acct-1', 'late-session')
    expect(getApiAuthToken()).toBe('')
  })
})

describe('re-establishing a session when something other than the server answers', () => {
  /** Tries a silent re-login that gets `status` from a gateway, with a session token already in use */
  async function recoverThrough(status: number, message: string) {
    const client = createLinkedClient(async () => gatewayResponse(status, message))
    vi.spyOn(vaultTrpcClient, 'getVaultTrpcClient').mockReturnValue(client)
    return handleSessionExpired()
  }

  beforeEach(() => {
    vi.restoreAllMocks()
    configureVaultStorageNames(createVaultStorageNames('test'))
    vi.spyOn(deviceToken, 'loadDeviceToken').mockResolvedValue({ token: 'device', stored: true })
    vaultKeys.activeAccount = 'acct-1'
    vaultKeys.keyHash = 'key-hash'
    setApiAuthToken('session-1')
  })

  afterEach(() => {
    vaultKeys.clear()
    setApiAuthToken('')
  })

  it.each([
    [429, 'Too Many Requests'],
    [500, 'Internal Server Error'],
    [503, 'Service Unavailable'],
  ])('keeps the session on a %i', async (status, message) => {
    expect(await recoverThrough(status, message)).toBe('unreachable')
    expect(getApiAuthToken()).toBe('session-1')
  })

  it.each([
    [401, 'Unauthorized'],
    [403, 'Forbidden'],
  ])('loses the session on a %i', async (status, message) => {
    expect(await recoverThrough(status, message)).toBe('lost')
    expect(getApiAuthToken()).toBe('')
  })
})
