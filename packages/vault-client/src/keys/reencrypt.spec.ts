import { reencryptAllItems, resumePendingReencryption, resumeReencryption } from './reencrypt'
import { REENCRYPT_PENDING_KEY_PREFIX } from './reencryptPending'
import { rotateVaultKey, exportKeyringData, getActiveKeyVersion } from './vault'
import * as vaultModule from './vault'
import { spyOnExports } from '../../test/moduleMocks'

const SyncBridge = {
  updateVaultKey: vi.fn().mockResolvedValue(undefined),
  prepareReencryption: vi.fn().mockResolvedValue(undefined),
  reencryptAllItems: vi.fn().mockImplementation(async (onProgress?: (done: number, total: number) => void) => {
    if (onProgress) {
      onProgress(5, 10)
      onProgress(10, 10)
    }
    return { succeeded: [], failed: [] }
  }),
}

const PENDING_KEY = `${REENCRYPT_PENDING_KEY_PREFIX}test-account`
let activeVersion: string

beforeEach(() => {
  activeVersion = '2'
  spyOnExports(vaultModule, {
    rotateVaultKey: vi.fn().mockImplementation(async () => { activeVersion = '3' }),
    getActiveKeyVersion: vi.fn(() => activeVersion),
    exportKeyringData: vi.fn().mockResolvedValue('mock-keyring-data'),
    reloadKeyringFromStorage: vi.fn().mockResolvedValue({ success: true, keyringData: 'mock-keyring-data' }),
  })
})

describe('reencryptAllItems coordinator', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
  })

  it('rotates vault key, updates sync worker keyring, and triggers worker re-encryption', async () => {
    const progressCalls: [number, number][] = []
    const onProgress = (done: number, total: number) => {
      progressCalls.push([done, total])
    }

    await reencryptAllItems(SyncBridge, 'test-account', onProgress)

    expect(rotateVaultKey).toHaveBeenCalledTimes(1)
    expect(exportKeyringData).toHaveBeenCalledTimes(1)
    expect(SyncBridge.updateVaultKey).toHaveBeenCalledWith('mock-keyring-data')
    expect(SyncBridge.reencryptAllItems).toHaveBeenCalledWith(onProgress, { belowKeyVersion: '3' })
    expect(progressCalls).toEqual([
      [5, 10],
      [10, 10],
    ])
    expect(localStorage.getItem(`${REENCRYPT_PENDING_KEY_PREFIX}test-account`)).toBeNull()
  })

  it('has the worker catch up before rotating, passing the options through', async () => {
    const order: string[] = []
    vi.mocked(SyncBridge.prepareReencryption).mockImplementationOnce(async () => {
      order.push('prepare')
    })
    vi.mocked(rotateVaultKey).mockImplementationOnce(async () => {
      order.push('rotate')
      activeVersion = '3'
    })
    const options = { signal: new AbortController().signal }

    await reencryptAllItems(SyncBridge, 'test-account', undefined, options)

    expect(order).toEqual(['prepare', 'rotate'])
    expect(SyncBridge.prepareReencryption).toHaveBeenCalledWith(options)
    expect(SyncBridge.reencryptAllItems).toHaveBeenCalledWith(expect.any(Function), { ...options, belowKeyVersion: '3' })
  })

  it('changes nothing when the worker cannot catch up', async () => {
    vi.mocked(SyncBridge.prepareReencryption).mockRejectedValueOnce(new Error('could not start'))

    await expect(reencryptAllItems(SyncBridge, 'test-account')).rejects.toThrow('could not start')

    expect(rotateVaultKey).not.toHaveBeenCalled()
    expect(SyncBridge.reencryptAllItems).not.toHaveBeenCalled()
    expect(localStorage.getItem(`${REENCRYPT_PENDING_KEY_PREFIX}test-account`)).toBeNull()
  })

  it('throws an error if keyring is missing after rotation', async () => {
    vi.mocked(exportKeyringData).mockResolvedValueOnce('')

    await expect(reencryptAllItems(SyncBridge, 'test-account')).rejects.toThrow('Keyring not found in memory')

    expect(rotateVaultKey).toHaveBeenCalledTimes(1)
    expect(SyncBridge.updateVaultKey).not.toHaveBeenCalled()
    expect(SyncBridge.reencryptAllItems).not.toHaveBeenCalled()
    // Intent flag should remain set for crash recovery
    expect(localStorage.getItem(`${REENCRYPT_PENDING_KEY_PREFIX}test-account`)).toBe('true')
  })

  it('fails early and does not update worker or re-encrypt items when rotateVaultKey fails', async () => {
    vi.mocked(rotateVaultKey).mockRejectedValueOnce(
      new Error('Key rotation failed: keyring upload unsuccessful. Local state rolled back.')
    )

    await expect(reencryptAllItems(SyncBridge, 'test-account')).rejects.toThrow(
      'Key rotation failed: keyring upload unsuccessful. Local state rolled back.'
    )

    expect(rotateVaultKey).toHaveBeenCalledTimes(1)
    expect(exportKeyringData).not.toHaveBeenCalled()
    expect(SyncBridge.updateVaultKey).not.toHaveBeenCalled()
    expect(SyncBridge.reencryptAllItems).not.toHaveBeenCalled()
    // Nothing was rotated, so a later resume must not re-encrypt
    expect(localStorage.getItem(`${REENCRYPT_PENDING_KEY_PREFIX}test-account`)).toBeNull()
  })

  it('keeps the mark of an earlier interrupted run when rotating fails', async () => {
    localStorage.setItem(PENDING_KEY, 'true')
    vi.mocked(rotateVaultKey).mockRejectedValueOnce(new Error('Key rotation failed'))

    await expect(reencryptAllItems(SyncBridge, 'test-account')).rejects.toThrow('Key rotation failed')

    expect(localStorage.getItem(PENDING_KEY)).toBe('true')
  })

  describe('resumeReencryption', () => {
    it('gives the worker the active key and rewrites what is below it, without rotating', async () => {
      const onProgress = vi.fn()

      await resumeReencryption(SyncBridge, 'test-account', onProgress)

      expect(rotateVaultKey).not.toHaveBeenCalled()
      expect(SyncBridge.updateVaultKey).toHaveBeenCalledWith('mock-keyring-data')
      expect(SyncBridge.reencryptAllItems).toHaveBeenCalledWith(onProgress, { belowKeyVersion: '2' })
      expect(localStorage.getItem(PENDING_KEY)).toBeNull()
    })

    it('loads a key another tab rotated to before looking for what is below it', async () => {
      vi.mocked(vaultModule.reloadKeyringFromStorage).mockImplementationOnce(async () => {
        activeVersion = '3'
        return { success: true }
      })

      await resumeReencryption(SyncBridge, 'test-account')

      expect(SyncBridge.reencryptAllItems).toHaveBeenCalledWith(expect.any(Function), { belowKeyVersion: '3' })
    })

    it('keeps the mark and rewrites nothing if another tab changed the password', async () => {
      vi.mocked(vaultModule.reloadKeyringFromStorage).mockResolvedValueOnce({ success: false, passwordChanged: true })

      await expect(resumeReencryption(SyncBridge, 'test-account')).rejects.toThrow('password was changed')

      expect(SyncBridge.reencryptAllItems).not.toHaveBeenCalled()
      expect(localStorage.getItem(PENDING_KEY)).toBe('true')
    })

    it('marks the run as pending until it finishes', async () => {
      vi.mocked(SyncBridge.reencryptAllItems).mockRejectedValueOnce(new Error('Network error'))

      await expect(resumeReencryption(SyncBridge, 'test-account')).rejects.toThrow('Network error')

      expect(localStorage.getItem(PENDING_KEY)).toBe('true')
    })

    it('leaves the mark for a rotation that happened during it', async () => {
      vi.mocked(SyncBridge.reencryptAllItems).mockImplementationOnce(async () => {
        activeVersion = '3'
        return { succeeded: [], failed: [] }
      })

      await resumeReencryption(SyncBridge, 'test-account')

      expect(getActiveKeyVersion()).toBe('3')
      expect(localStorage.getItem(PENDING_KEY)).toBe('true')
    })
  })

  describe('resumePendingReencryption', () => {
    it('does nothing if no re-encryption is pending', async () => {
      await resumePendingReencryption(SyncBridge, 'test-account')

      expect(SyncBridge.reencryptAllItems).not.toHaveBeenCalled()
    })

    it('resumes re-encryption and clears pending flag if flag is set', async () => {
      localStorage.setItem(`${REENCRYPT_PENDING_KEY_PREFIX}test-account`, 'true')

      await resumePendingReencryption(SyncBridge, 'test-account')

      expect(SyncBridge.reencryptAllItems).toHaveBeenCalledTimes(1)
      expect(localStorage.getItem(`${REENCRYPT_PENDING_KEY_PREFIX}test-account`)).toBeNull()
    })

    it('retains pending flag if resume re-encryption fails', async () => {
      localStorage.setItem(`${REENCRYPT_PENDING_KEY_PREFIX}test-account`, 'true')
      vi.mocked(SyncBridge.reencryptAllItems).mockRejectedValueOnce(new Error('Network error'))

      await resumePendingReencryption(SyncBridge, 'test-account')

      expect(SyncBridge.reencryptAllItems).toHaveBeenCalledTimes(1)
      expect(localStorage.getItem(`${REENCRYPT_PENDING_KEY_PREFIX}test-account`)).toBe('true')
    })
  })
})

