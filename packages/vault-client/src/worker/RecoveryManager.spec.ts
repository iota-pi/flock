import { INBOUND_MESSAGE_RESOLVABLE_KINDS, RecoveryManager } from './RecoveryManager'
import { ClientEventHub } from './SyncEventHub'
import type { ItemId } from '@vault/shared'
import * as manualRecoveryStoreModule from '../shared/manualRecoveryStore'
import { spyOnExports } from '../../test/moduleMocks'

const mockReadManualRecoveryEntries = vi.fn()
const mockReadManualRecoveryCount = vi.fn()
const mockRemoveManualRecoveryEntryById = vi.fn()
const mockRemoveManualRecoveryEntryByItemId = vi.fn()
const mockRemoveManualRecoveryEntryIfMatches = vi.fn()
const mockUpsertManualRecoveryEntry = vi.fn()

beforeEach(() => {
  spyOnExports(manualRecoveryStoreModule, {
    readManualRecoveryEntries: (...args: any[]) => mockReadManualRecoveryEntries(...args),
    readManualRecoveryCount: (...args: any[]) => mockReadManualRecoveryCount(...args),
    removeManualRecoveryEntryById: (...args: any[]) => mockRemoveManualRecoveryEntryById(...args),
    removeManualRecoveryEntryByItemId: (...args: any[]) => mockRemoveManualRecoveryEntryByItemId(...args),
    removeManualRecoveryEntryIfMatches: (...args: any[]) => mockRemoveManualRecoveryEntryIfMatches(...args),
    upsertManualRecoveryEntry: (...args: any[]) => mockUpsertManualRecoveryEntry(...args),
  })
})

describe('RecoveryManager', () => {
  let recoveryManager: RecoveryManager
  let eventHub: ClientEventHub
  let onEventMock: any

  beforeEach(() => {
    vi.clearAllMocks()

    eventHub = new ClientEventHub()
    onEventMock = vi.fn()
    eventHub.subscribe(onEventMock)

    mockReadManualRecoveryEntries.mockResolvedValue([])
    mockReadManualRecoveryCount.mockResolvedValue(0)
    mockRemoveManualRecoveryEntryById.mockResolvedValue(undefined)
    mockRemoveManualRecoveryEntryByItemId.mockResolvedValue(undefined)
    mockRemoveManualRecoveryEntryIfMatches.mockResolvedValue(true)
    mockUpsertManualRecoveryEntry.mockResolvedValue({ entry: {}, changed: true })

    recoveryManager = new RecoveryManager({
      accountId: 'account-123',
      eventHub,
    })
  })

  describe('quarantine', () => {
    it('upserts recovery entry and emits recoveryItemsChanged', async () => {
      const mockEntries = [{ id: 'item-1', itemId: 'item-1', reason: 'bad decrypt', kind: 'pullDecryption', createdAt: 12345 }]
      mockReadManualRecoveryEntries.mockResolvedValue(mockEntries)

      await recoveryManager.quarantine('item-1' as ItemId, 'snapshotFailure', { code: 'hydrationFailed' })

      expect(mockUpsertManualRecoveryEntry).toHaveBeenCalledWith('account-123', {
        itemId: 'item-1',
        detail: { code: 'hydrationFailed' },
        kind: 'snapshotFailure',
      })
      expect(onEventMock).toHaveBeenCalledWith({
        type: 'recoveryItemsChanged',
        entries: mockEntries,
      })
      expect(recoveryManager['isInFlight']('item-1' as ItemId)).toBe(false)
    })

    it('records a repeat at once, leaving the store to skip a write that changes nothing', async () => {
      await recoveryManager.quarantine('item-1' as ItemId, 'snapshotFailure', { code: 'unspecified' })
      await recoveryManager.quarantine('item-1' as ItemId, 'snapshotFailure', { code: 'unspecified' })

      expect(mockUpsertManualRecoveryEntry).toHaveBeenCalledTimes(2)
    })

    it('works when accountId is provided in constructor and called without explicit accountId', async () => {
      await recoveryManager.quarantine('item-2' as ItemId, 'snapshotFailure', { code: 'snapshotFailed', stage: 'build' })

      expect(mockUpsertManualRecoveryEntry).toHaveBeenCalledWith('account-123', {
        itemId: 'item-2',
        detail: { code: 'snapshotFailed', stage: 'build' },
        kind: 'snapshotFailure',
      })
    })

    it('respects in-flight protection', async () => {
      recoveryManager['setInFlight']('item-1' as ItemId, 'snapshotFailure', true)

      await recoveryManager.quarantine('item-1' as ItemId, 'snapshotFailure', { code: 'unspecified' })

      expect(mockUpsertManualRecoveryEntry).not.toHaveBeenCalled()
    })

    it('records a different kind that arrives while another is in flight for the item', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      let finishFirst!: () => void
      mockUpsertManualRecoveryEntry.mockImplementationOnce(() => new Promise(resolve => {
        finishFirst = () => resolve({ entry: {}, changed: true })
      }))

      const first = recoveryManager.quarantine('item-1' as ItemId, 'missingChanges', { code: 'waitingForChanges' })
      await recoveryManager.reportDecryptionFailure('item-1' as ItemId, 'snapshotDecryption', new Error('bad'))
      await recoveryManager.quarantine('item-1' as ItemId, 'missingChanges', { code: 'waitingForChanges' })
      finishFirst()
      await first

      expect(mockUpsertManualRecoveryEntry.mock.calls.map(([, input]) => input.kind)).toEqual([
        'missingChanges',
        'snapshotDecryption',
      ])
      consoleSpy.mockRestore()
    })

    it('records a different kind just after another kind', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await recoveryManager.reportDecryptionFailure('item-1' as ItemId, 'pullDecryption', new Error('bad'))
      await recoveryManager.reportDecryptionFailure('item-1' as ItemId, 'snapshotDecryption', new Error('bad'))

      expect(mockUpsertManualRecoveryEntry).toHaveBeenCalledTimes(2)
      consoleSpy.mockRestore()
    })

    it('does not announce a report that changed nothing', async () => {
      mockUpsertManualRecoveryEntry.mockResolvedValueOnce({ entry: {}, changed: false })

      await recoveryManager.quarantine('item-1' as ItemId, 'snapshotFailure', { code: 'unspecified' })

      expect(mockUpsertManualRecoveryEntry).toHaveBeenCalledTimes(1)
      expect(mockReadManualRecoveryEntries).not.toHaveBeenCalled()
      expect(onEventMock).not.toHaveBeenCalled()
    })

    it('clears in-flight flag even if upsert throws', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      mockUpsertManualRecoveryEntry.mockRejectedValueOnce(new Error('Storage failure'))

      await expect(
        recoveryManager.quarantine('item-fail' as ItemId, 'snapshotFailure', { code: 'unspecified' })
      ).rejects.toThrow('Storage failure')

      expect(recoveryManager['isInFlight']('item-fail' as ItemId)).toBe(false)
      consoleSpy.mockRestore()
    })
  })

  describe('unquarantine', () => {
    it('removes entry, clears in-flight, and emits recoveryItemsChanged', async () => {
      recoveryManager['setInFlight']('item-1' as ItemId, 'snapshotFailure', true)
      mockReadManualRecoveryEntries.mockResolvedValue([])

      await recoveryManager.unquarantine('item-1' as ItemId)

      expect(mockRemoveManualRecoveryEntryByItemId).toHaveBeenCalledWith('account-123', 'item-1')
      expect(recoveryManager['isInFlight']('item-1' as ItemId)).toBe(false)
      expect(onEventMock).toHaveBeenCalledWith({
        type: 'recoveryItemsChanged',
        entries: [],
      })
    })
  })

  describe('resolveQuarantines', () => {
    const kinds = INBOUND_MESSAGE_RESOLVABLE_KINDS

    it('does nothing when manual recovery count is 0', async () => {
      mockReadManualRecoveryCount.mockResolvedValue(0)

      await recoveryManager.resolveQuarantines(['item-1' as ItemId], kinds)

      expect(mockRemoveManualRecoveryEntryIfMatches).not.toHaveBeenCalled()
      expect(onEventMock).not.toHaveBeenCalled()
    })

    it('removes once per unique id and emits once', async () => {
      mockReadManualRecoveryCount.mockResolvedValue(2)

      await recoveryManager.resolveQuarantines(['item-1', 'item-2', 'item-1'] as ItemId[], kinds)

      expect(mockRemoveManualRecoveryEntryIfMatches).toHaveBeenCalledTimes(2)
      expect(mockRemoveManualRecoveryEntryIfMatches).toHaveBeenCalledWith('account-123', 'item-1', kinds)
      expect(mockRemoveManualRecoveryEntryIfMatches).toHaveBeenCalledWith('account-123', 'item-2', kinds)
      expect(onEventMock).toHaveBeenCalledTimes(1)
    })

    it('clears in-flight only for removed ids', async () => {
      mockReadManualRecoveryCount.mockResolvedValue(2)
      mockRemoveManualRecoveryEntryIfMatches.mockImplementation(async (_acc: string, id: string) => id === 'item-1')
      for (const id of ['item-1', 'item-2'] as ItemId[]) {
        recoveryManager['setInFlight'](id, 'snapshotFailure', true)
      }

      await recoveryManager.resolveQuarantines(['item-1', 'item-2'] as ItemId[], kinds)

      expect(recoveryManager['isInFlight']('item-1' as ItemId)).toBe(false)
      expect(recoveryManager['isInFlight']('item-2' as ItemId)).toBe(true)
    })

    it('does not emit when nothing was removed', async () => {
      mockReadManualRecoveryCount.mockResolvedValue(1)
      mockRemoveManualRecoveryEntryIfMatches.mockResolvedValue(false)

      await recoveryManager.resolveQuarantines(['item-1' as ItemId], kinds)

      expect(onEventMock).not.toHaveBeenCalled()
    })
  })

  describe('dismissEntry', () => {
    it('removes entry by id and emits event', async () => {
      await recoveryManager.dismissEntry('entry-456')

      expect(mockRemoveManualRecoveryEntryById).toHaveBeenCalledWith('account-123', 'entry-456')
      expect(onEventMock).toHaveBeenCalledTimes(1)
    })

    it('lets a dismissed item that fails again be reported at once', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await recoveryManager.reportDecryptionFailure('item-1' as ItemId, 'pullDecryption', new Error('fail 1'))

      // An entry's ID is its item's ID
      await recoveryManager.dismissEntry('item-1')
      await recoveryManager.reportDecryptionFailure('item-1' as ItemId, 'pullDecryption', new Error('fail 2'))

      expect(mockUpsertManualRecoveryEntry).toHaveBeenCalledTimes(2)
      consoleSpy.mockRestore()
    })
  })

  describe('listRecoveryItems', () => {
    it('returns entries from manual recovery store', async () => {
      const mockEntries = [{ id: 'item-1', itemId: 'item-1', reason: 'err', kind: 'pullDecryption', createdAt: 1 }]
      mockReadManualRecoveryEntries.mockResolvedValue(mockEntries)

      const result = await recoveryManager.listRecoveryItems()
      expect(result).toBe(mockEntries)
      expect(mockReadManualRecoveryEntries).toHaveBeenCalledWith('account-123', undefined)
    })
  })

  describe('resetRecoveryState', () => {
    it('clears in-flight state', () => {
      recoveryManager['setInFlight']('item-1' as ItemId, 'snapshotFailure', true)

      recoveryManager.resetRecoveryState()

      expect(recoveryManager['isInFlight']('item-1' as ItemId)).toBe(false)
    })
  })

  describe('reportDecryptionFailure', () => {
    it('creates manual recovery entry and emits recoveryItemsChanged', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const mockEntries = [{ id: 'entry-1', itemId: 'item-1', reason: 'fail', kind: 'pullDecryption', createdAt: 1 }]
      mockReadManualRecoveryEntries.mockResolvedValue(mockEntries)

      await recoveryManager.reportDecryptionFailure('item-1' as ItemId, 'pullDecryption', new Error('bad decrypt'))

      // Only the code is stored, never the error's message
      expect(mockUpsertManualRecoveryEntry).toHaveBeenCalledWith('account-123', {
        itemId: 'item-1',
        detail: { code: 'decryptionFailed' },
        kind: 'pullDecryption',
      })
      expect(onEventMock).toHaveBeenCalledWith({ type: 'recoveryItemsChanged', entries: mockEntries })
      consoleSpy.mockRestore()
    })

    it('upserts with the snapshotDecryption kind when reported from manifest hydration', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await recoveryManager.reportDecryptionFailure('item-1' as ItemId, 'snapshotDecryption', new Error('bad'))

      expect(mockUpsertManualRecoveryEntry).toHaveBeenCalledWith('account-123', expect.objectContaining({
        itemId: 'item-1',
        kind: 'snapshotDecryption',
      }))
      consoleSpy.mockRestore()
    })

    it('records the server version that failed', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await recoveryManager.reportDecryptionFailure(
        'item-1' as ItemId,
        'snapshotDecryption',
        new Error('bad'),
        { serverVersion: 7 },
      )

      expect(mockUpsertManualRecoveryEntry).toHaveBeenCalledWith('account-123', expect.objectContaining({
        itemId: 'item-1',
        kind: 'snapshotDecryption',
        serverVersion: 7,
      }))
      consoleSpy.mockRestore()
    })

    it('announces a repeated report only when the store changed the entry', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      mockUpsertManualRecoveryEntry
        .mockResolvedValueOnce({ entry: {}, changed: true })
        .mockResolvedValueOnce({ entry: {}, changed: false })
        .mockResolvedValueOnce({ entry: {}, changed: true })

      await recoveryManager.reportDecryptionFailure('item-1' as ItemId, 'snapshotDecryption', new Error('fail 1'), { serverVersion: 3 })
      await recoveryManager.reportDecryptionFailure('item-1' as ItemId, 'snapshotDecryption', new Error('fail 2'), { serverVersion: 3 })
      // A newer failed version is passed straight on, with no cooldown to hold it back
      await recoveryManager.reportDecryptionFailure('item-1' as ItemId, 'snapshotDecryption', new Error('fail 3'), { serverVersion: 4 })

      expect(mockUpsertManualRecoveryEntry.mock.calls.map(([, input]) => input.serverVersion)).toEqual([3, 3, 4])
      expect(onEventMock).toHaveBeenCalledTimes(2)
      consoleSpy.mockRestore()
    })

    it('reports again at once when the last report failed to record', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      mockUpsertManualRecoveryEntry.mockRejectedValueOnce(new Error('Storage failure'))

      await recoveryManager.reportDecryptionFailure('item-1' as ItemId, 'pullDecryption', new Error('fail 1'))
      await recoveryManager.reportDecryptionFailure('item-1' as ItemId, 'pullDecryption', new Error('fail 2'))

      expect(mockUpsertManualRecoveryEntry).toHaveBeenCalledTimes(2)
      consoleSpy.mockRestore()
    })
  })
})
