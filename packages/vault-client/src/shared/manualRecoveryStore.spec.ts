import localforage from 'localforage'
import * as storageManagerModule from '../utils/storageManager'
import { spyOnExports } from '../../test/moduleMocks'
import { createAccountStore } from './createAccountStore'

const mockReportQuotaExceeded = vi.fn()
let clearAccountStoreInstancesCacheForTesting: any
let clearManualRecoveryEntries: any
let readManualRecoveryCount: any
let readManualRecoveryEntries: any
let removeManualRecoveryEntryByItemId: any
let upsertManualRecoveryEntry: any
let removeManualRecoveryEntryIfMatches: any
let isServerCopyQuarantine: any

beforeEach(() => {
  spyOnExports(storageManagerModule, {
    runStorageOperation: vi.fn(async (op: any) => {
      try {
        return await op()
      } catch (err) {
        mockReportQuotaExceeded()
        throw err
      }
    }),
  })
})

describe('manualRecoveryStore', () => {
  const accountId = 'test-account-id'

  beforeAll(async () => {
    clearAccountStoreInstancesCacheForTesting = (await import('./createAccountStore')).clearAccountStoreInstancesCacheForTesting
    const mod = await import('./manualRecoveryStore')
    clearManualRecoveryEntries = mod.clearManualRecoveryEntries
    readManualRecoveryCount = mod.readManualRecoveryCount
    readManualRecoveryEntries = mod.readManualRecoveryEntries
    removeManualRecoveryEntryByItemId = mod.removeManualRecoveryEntryByItemId
    upsertManualRecoveryEntry = mod.upsertManualRecoveryEntry
    removeManualRecoveryEntryIfMatches = mod.removeManualRecoveryEntryIfMatches
    isServerCopyQuarantine = mod.isServerCopyQuarantine
  })
  beforeEach(async () => {
    clearAccountStoreInstancesCacheForTesting()
    await clearManualRecoveryEntries(accountId)
  })

  it('upserts entries by item id and updates count', async () => {
    await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'hydrationFailed' }, kind: 'unknown' })
    await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'waitingForChanges' }, kind: 'unknown' })

    const entries = await readManualRecoveryEntries(accountId)
    expect(entries).toHaveLength(1)
    expect(entries[0].itemId).toBe('item-1')
    expect(entries[0].detail).toEqual({ code: 'waitingForChanges' })
    expect(entries[0].reason).toBe('Waiting for changes from another device')
    expect(await readManualRecoveryCount(accountId)).toBe(1)
  })

  it('persists kind on upsert and returns it on read', async () => {
    await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'oversized', sizeKb: 400 }, kind: 'oversized' })

    const entries = await readManualRecoveryEntries(accountId)
    expect(entries[0].kind).toBe('oversized')
  })

  it.each([[undefined], ['bogus']])('reads an entry with kind %j as unknown', async storedKind => {
    const storage = localforage.createInstance({
      name: 'test-vault-manual-recovery-test-account-id',
      storeName: 'manual-recovery-items',
    })
    await storage.setItem('item-1', {
      id: 'item-1',
      itemId: 'item-1',
      createdAt: 1,
      ...(storedKind ? { kind: storedKind } : {}),
    })

    const entries = await readManualRecoveryEntries(accountId)
    expect(entries).toHaveLength(1)
    expect(entries[0].kind).toBe('unknown')
  })

  describe('free text', () => {
    function rawStorage() {
      return localforage.createInstance({
        name: 'test-vault-manual-recovery-test-account-id',
        storeName: 'manual-recovery-items',
      })
    }

    it('never stores a reason, only the detail', async () => {
      await upsertManualRecoveryEntry(accountId, {
        itemId: 'item-1', detail: { code: 'oversized', sizeKb: 400 }, kind: 'oversized',
      })

      const stored = await rawStorage().getItem<Record<string, unknown>>('item-1')
      expect(stored).not.toHaveProperty('reason')
      expect(stored?.detail).toEqual({ code: 'oversized', sizeKb: 400 })
      const entries = await readManualRecoveryEntries(accountId)
      expect(entries[0].reason).toMatch(/400 KB/)
    })

    it.each([
      [{ code: 'oversized', sizeKb: 'John Smith' }],
      [{ code: 'snapshotFailed', stage: 'John Smith' }],
      [{ code: 'bogus' }],
      ['John Smith'],
    ])('treats an invalid detail %j as unspecified', async detail => {
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail, kind: 'unknown' })

      const stored = await rawStorage().getItem<Record<string, unknown>>('item-1')
      expect(stored?.detail).toEqual({ code: 'unspecified' })
    })

    it('reads a detail without the fields its code does not allow', async () => {
      await rawStorage().setItem('item-1', {
        id: 'item-1',
        itemId: 'item-1',
        kind: 'snapshotFailure',
        detail: { code: 'snapshotFailed', stage: 'build', message: 'John Smith' },
        createdAt: 1,
      })

      const entries = await readManualRecoveryEntries(accountId)
      expect(entries[0].detail).toEqual({ code: 'snapshotFailed', stage: 'build' })
    })
  })

  describe('serverVersion', () => {
    function legacyStorage() {
      return localforage.createInstance({
        name: 'test-vault-manual-recovery-test-account-id',
        storeName: 'manual-recovery-items',
      })
    }

    it('persists the failed server version', async () => {
      await upsertManualRecoveryEntry(accountId, {
        itemId: 'item-1', detail: { code: 'decryptionFailed' }, kind: 'snapshotDecryption', serverVersion: 4,
      })

      const entries = await readManualRecoveryEntries(accountId)
      expect(entries[0]).toEqual(expect.objectContaining({ kind: 'snapshotDecryption', serverVersion: 4 }))
    })

    it('reads entries stored without serverVersion, or with an invalid one, without it', async () => {
      await legacyStorage().setItem('item-legacy', {
        id: 'item-legacy', itemId: 'item-legacy', reason: 'decrypt', kind: 'snapshotDecryption', createdAt: 1,
      })
      await legacyStorage().setItem('item-bad', {
        id: 'item-bad', itemId: 'item-bad', reason: 'decrypt', kind: 'snapshotDecryption', createdAt: 2, serverVersion: 'x',
      })

      const entries = await readManualRecoveryEntries(accountId)
      expect(entries).toHaveLength(2)
      for (const entry of entries) {
        expect(entry).not.toHaveProperty('serverVersion')
      }
    })

    it('keeps the newest failed version when a later quarantine has none', async () => {
      await upsertManualRecoveryEntry(accountId, {
        itemId: 'item-1', detail: { code: 'decryptionFailed' }, kind: 'snapshotDecryption', serverVersion: 4,
      })
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'unspecified' }, kind: 'unknown' })
      await upsertManualRecoveryEntry(accountId, {
        itemId: 'item-1', detail: { code: 'hydrationFailed' }, kind: 'unknown', serverVersion: 4,
      })

      const entries = await readManualRecoveryEntries(accountId)
      expect(entries[0]).toEqual(expect.objectContaining({ detail: { code: 'hydrationFailed' }, serverVersion: 4 }))
    })

    // Or a readable snapshot would count as one that won't decrypt, which an upload may replace
    it('ignores a failure of an older version, whatever its kind', async () => {
      await upsertManualRecoveryEntry(accountId, {
        itemId: 'item-1', detail: { code: 'hydrationFailed' }, kind: 'unknown', serverVersion: 4,
      })

      const { changed } = await upsertManualRecoveryEntry(accountId, {
        itemId: 'item-1', detail: { code: 'decryptionFailed' }, kind: 'snapshotDecryption', serverVersion: 3,
      })

      expect(changed).toBe(false)
      const entries = await readManualRecoveryEntries(accountId)
      expect(entries[0]).toEqual(expect.objectContaining({ kind: 'unknown', serverVersion: 4 }))
    })

    it('records a newer failed version on a stronger entry without replacing it', async () => {
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'oversized', sizeKb: 400 }, kind: 'oversized' })
      await upsertManualRecoveryEntry(accountId, {
        itemId: 'item-1', detail: { code: 'decryptionFailed' }, kind: 'snapshotDecryption', serverVersion: 6,
      })

      const entries = await readManualRecoveryEntries(accountId)
      expect(entries[0]).toEqual(expect.objectContaining({ kind: 'oversized', detail: { code: 'oversized', sizeKb: 400 }, serverVersion: 6 }))
    })
  })

  describe('upsert precedence', () => {
    it.each([
      ['pullDecryption'],
      ['unknown'],
      ['snapshotFailure'],
    ])('does not replace an oversized entry with %s', async weaker => {
      const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(1000)
      const first = await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'oversized', sizeKb: 400 }, kind: 'oversized' })
      dateSpy.mockReturnValue(2000)

      const result = await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'unspecified' }, kind: weaker })
      dateSpy.mockRestore()

      expect(result).toEqual({ entry: first.entry, changed: false })
      const entries = await readManualRecoveryEntries(accountId)
      expect(entries[0]).toEqual(expect.objectContaining({
        kind: 'oversized', detail: { code: 'oversized', sizeKb: 400 }, createdAt: 1000,
      }))
    })

    it('replaces pullDecryption with unknown', async () => {
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'decryptionFailed' }, kind: 'pullDecryption' })
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'unspecified' }, kind: 'unknown' })

      const entries = await readManualRecoveryEntries(accountId)
      expect(entries[0]).toEqual(expect.objectContaining({ kind: 'unknown', detail: { code: 'unspecified' } }))
    })

    it('replaces unknown with snapshotFailure', async () => {
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'unspecified' }, kind: 'unknown' })
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'snapshotFailed', stage: 'upload' }, kind: 'snapshotFailure' })

      const entries = await readManualRecoveryEntries(accountId)
      expect(entries[0]).toEqual(expect.objectContaining({ kind: 'snapshotFailure', detail: { code: 'snapshotFailed', stage: 'upload' } }))
    })

    it('refreshes an oversized entry with a new oversized quarantine', async () => {
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'oversized', sizeKb: 400 }, kind: 'oversized' })
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'oversized', sizeKb: 500 }, kind: 'oversized' })

      const entries = await readManualRecoveryEntries(accountId)
      expect(entries[0]).toEqual(expect.objectContaining({ kind: 'oversized', detail: { code: 'oversized', sizeKb: 500 } }))
    })
  })

  describe('repeated reports', () => {
    const report = (serverVersion?: number) => upsertManualRecoveryEntry(accountId, {
      itemId: 'item-1', detail: { code: 'decryptionFailed' }, kind: 'snapshotDecryption', serverVersion,
    })

    it('writes an unchanged report once', async () => {
      const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(1000)
      const first = await report(3)
      dateSpy.mockReturnValue(2000)
      const writesBefore = vi.mocked(storageManagerModule.runStorageOperation).mock.calls.length

      const second = await report(3)
      dateSpy.mockRestore()

      expect(first.changed).toBe(true)
      expect(second).toEqual({ entry: first.entry, changed: false })
      expect(vi.mocked(storageManagerModule.runStorageOperation).mock.calls.length).toBe(writesBefore)
      const entries = await readManualRecoveryEntries(accountId)
      expect(entries[0]).toEqual(expect.objectContaining({ serverVersion: 3, createdAt: 1000 }))
    })

    it('updates the entry for a newer failed version', async () => {
      await report(3)

      const result = await report(4)

      expect(result.changed).toBe(true)
      const entries = await readManualRecoveryEntries(accountId)
      expect(entries[0].serverVersion).toBe(4)
    })

    it('keeps the newer version and writes nothing for a report of an older one', async () => {
      await report(4)

      const result = await report(3)

      expect(result.changed).toBe(false)
      expect(result.entry.serverVersion).toBe(4)
    })

    it('updates the entry when the detail changes', async () => {
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'waitingForChanges' }, kind: 'missingChanges' })

      const result = await upsertManualRecoveryEntry(accountId, {
        itemId: 'item-1', detail: { code: 'changesWontApply' }, kind: 'missingChanges',
      })

      expect(result.changed).toBe(true)
      const entries = await readManualRecoveryEntries(accountId)
      expect(entries[0].detail).toEqual({ code: 'changesWontApply' })
    })

    it('follows whether a local copy is readable', async () => {
      for (const code of ['decryptionFailed', 'serverCopyUnavailable', 'decryptionFailed'] as const) {
        await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code }, kind: 'localDecryption' })

        expect((await readManualRecoveryEntries(accountId))[0].detail).toEqual({ code })
      }
    })
  })

  describe('removeManualRecoveryEntryIfMatches', () => {
    it('removes an entry with a matching kind', async () => {
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'decryptionFailed' }, kind: 'pullDecryption' })

      expect(await removeManualRecoveryEntryIfMatches(accountId, 'item-1', new Set(['pullDecryption']))).toBe(true)
      expect(await readManualRecoveryCount(accountId)).toBe(0)
    })

    it('keeps an entry with a non-matching kind', async () => {
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'oversized', sizeKb: 400 }, kind: 'oversized' })

      expect(await removeManualRecoveryEntryIfMatches(accountId, 'item-1', new Set(['pullDecryption']))).toBe(false)
      expect(await readManualRecoveryCount(accountId)).toBe(1)
    })

    it('returns false for a missing entry', async () => {
      expect(await removeManualRecoveryEntryIfMatches(accountId, 'missing', new Set(['pullDecryption']))).toBe(false)
    })

    it('removes only the server-copy quarantines that the predicate accepts', async () => {
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'hydrationFailed' }, kind: 'unknown' })
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-2', detail: { code: 'unspecified' }, kind: 'unknown' })
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-3', detail: { code: 'decryptionFailed' }, kind: 'snapshotDecryption' })
      await upsertManualRecoveryEntry(accountId, { itemId: 'item-4', detail: { code: 'decryptionFailed' }, kind: 'localDecryption' })

      const removed = []
      for (const itemId of ['item-1', 'item-2', 'item-3', 'item-4']) {
        removed.push(await removeManualRecoveryEntryIfMatches(accountId, itemId, isServerCopyQuarantine))
      }

      expect(removed).toEqual([true, false, true, false])
    })

    it('serializes with concurrent upserts so an oversized quarantine is never lost', async () => {
      for (const upsertFirst of [true, false]) {
        await clearManualRecoveryEntries(accountId)
        await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'decryptionFailed' }, kind: 'pullDecryption' })

        const upsert = () => upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'oversized', sizeKb: 400 }, kind: 'oversized' })
        const remove = () => removeManualRecoveryEntryIfMatches(accountId, 'item-1', new Set(['pullDecryption']))
        await (upsertFirst ? Promise.all([upsert(), remove()]) : Promise.all([remove(), upsert()]))

        const entries = await readManualRecoveryEntries(accountId)
        expect(entries).toHaveLength(1)
        expect(entries[0].kind).toBe('oversized')
      }
    })
  })

  it('removes the entry of one item', async () => {
    await upsertManualRecoveryEntry(accountId, { itemId: 'item-1', detail: { code: 'unspecified' }, kind: 'unknown' })
    await upsertManualRecoveryEntry(accountId, { itemId: 'item-2', detail: { code: 'unspecified' }, kind: 'unknown' })

    await removeManualRecoveryEntryByItemId(accountId, 'item-1')
    expect(await readManualRecoveryCount(accountId)).toBe(1)

    await removeManualRecoveryEntryByItemId(accountId, 'item-2')
    expect(await readManualRecoveryCount(accountId)).toBe(0)
  })

  it('sorts entries by createdAt descending, then by id lexicographically', async () => {
    const now = Date.now()
    const dateSpy = vi.spyOn(Date, 'now')

    dateSpy.mockReturnValueOnce(now - 1000)
    await upsertManualRecoveryEntry(accountId, { itemId: 'item-b', detail: { code: 'unspecified' }, kind: 'unknown' })

    dateSpy.mockReturnValueOnce(now)
    await upsertManualRecoveryEntry(accountId, { itemId: 'item-c', detail: { code: 'unspecified' }, kind: 'unknown' })

    dateSpy.mockReturnValueOnce(now - 1000)
    await upsertManualRecoveryEntry(accountId, { itemId: 'item-a', detail: { code: 'unspecified' }, kind: 'unknown' })

    const entries = await readManualRecoveryEntries(accountId)
    expect(entries).toHaveLength(3)

    expect(entries[0].itemId).toBe('item-c')
    expect(entries[1].itemId).toBe('item-a')
    expect(entries[2].itemId).toBe('item-b')

    dateSpy.mockRestore()
  })

  it('handles quota errors in upsertManualRecoveryEntry', async () => {
    const quotaError = new DOMException('quota exceeded', 'QuotaExceededError')
    const storage = createAccountStore('manual-recovery-items', accountId)
    // localforage replaces its methods once it's ready
    await storage.ready()
    const setItemSpy = vi.spyOn(storage, 'setItem').mockRejectedValueOnce(quotaError)

    await expect(
      upsertManualRecoveryEntry(accountId, { itemId: 'item-quota', detail: { code: 'unspecified' }, kind: 'unknown' })
    ).rejects.toThrow(quotaError)

    expect(mockReportQuotaExceeded).toHaveBeenCalled()
    setItemSpy.mockRestore()
  })

  // The engine takes an item missing from the list as healthy, and would sync it again
  it('reads every entry, however many there are, newest first', async () => {
    const count = 600
    const baseTime = Date.now()
    const dateSpy = vi.spyOn(Date, 'now')
    for (let i = 0; i < count; i += 1) {
      dateSpy.mockReturnValueOnce(baseTime + i)
      await upsertManualRecoveryEntry(accountId, { itemId: `item-${i}`, detail: { code: 'unspecified' }, kind: 'unknown' })
    }
    dateSpy.mockRestore()

    const entries = await readManualRecoveryEntries(accountId)

    expect(entries.map((entry: any) => entry.itemId))
      .toEqual(Array.from({ length: count }, (_, i) => `item-${count - 1 - i}`))
  })

  it.each([
    { code: 'reencryptionFailed', stage: 'upload' },
    { code: 'snapshotNeverStored' },
    { code: 'keyVersionMissing' },
    { code: 'changesNeverArrived' },
  ])('still lists an older entry with the retired code $code, as unspecified', async detail => {
    const storage = createAccountStore('manual-recovery-items', accountId)
    await storage.setItem('item-1', { id: 'item-1', itemId: 'item-1', kind: 'snapshotFailure', detail, createdAt: 1 })

    expect(await readManualRecoveryEntries(accountId)).toEqual([expect.objectContaining({
      itemId: 'item-1', kind: 'snapshotFailure', detail: { code: 'unspecified' },
    })])
  })
})
