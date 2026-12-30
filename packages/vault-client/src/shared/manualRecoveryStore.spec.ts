import { IDBFactory, IDBObjectStore as FakeIDBObjectStore } from 'fake-indexeddb'
import type { ItemId } from '@vault/shared'
import * as storageManagerModule from '../utils/storageManager'
import type { KeyValueStore } from '../utils/KeyValueStore'
import { spyOnExports } from '../../test/moduleMocks'
import { failingRequest } from '../worker/__test__/closedDatabase'
import {
  clearManualRecoveryEntries,
  createManualRecoveryStore,
  isServerCopyQuarantine,
  readManualRecoveryCount,
  readManualRecoveryEntries,
  removeManualRecoveryEntryByItemId,
  removeManualRecoveryEntryIfMatches,
  upsertManualRecoveryEntry,
  type ManualRecoveryDetail,
} from './manualRecoveryStore'

const mockReportQuotaExceeded = vi.fn()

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

  let store: KeyValueStore

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    store = createManualRecoveryStore(accountId)
  })

  afterEach(async () => {
    await store.close()
  })

  it('upserts entries by item id and updates count', async () => {
    await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'hydrationFailed' }, kind: 'unknown' })
    await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'waitingForChanges' }, kind: 'unknown' })

    const entries = await readManualRecoveryEntries(store)
    expect(entries).toHaveLength(1)
    expect(entries[0].itemId).toBe('item-1')
    expect(entries[0].detail).toEqual({ code: 'waitingForChanges' })
    expect(entries[0].reason).toBe('Waiting for changes from another device')
    expect(await readManualRecoveryCount(store)).toBe(1)
  })

  it('persists kind on upsert and returns it on read', async () => {
    await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'oversized', sizeKb: 400 }, kind: 'oversized' })

    const entries = await readManualRecoveryEntries(store)
    expect(entries[0].kind).toBe('oversized')
  })

  /** Stores an entry as another build may have */
  function storeEntry(entry: { id: string } & Record<string, unknown>): Promise<void> {
    return store.write({ put: { [entry.id]: entry } })
  }

  it.each([[undefined], ['bogus']])('reads an entry with kind %j as unknown', async storedKind => {
    await storeEntry({
      id: 'item-1',
      itemId: 'item-1',
      createdAt: 1,
      ...(storedKind ? { kind: storedKind } : {}),
    })

    const entries = await readManualRecoveryEntries(store)
    expect(entries).toHaveLength(1)
    expect(entries[0].kind).toBe('unknown')
  })

  describe('free text', () => {
    it('never stores a reason, only the detail', async () => {
      await upsertManualRecoveryEntry(store, {
        itemId: 'item-1' as ItemId, detail: { code: 'oversized', sizeKb: 400 }, kind: 'oversized',
      })

      const stored = await store.get<Record<string, unknown>>('item-1')
      expect(stored).not.toHaveProperty('reason')
      expect(stored?.detail).toEqual({ code: 'oversized', sizeKb: 400 })
      const entries = await readManualRecoveryEntries(store)
      expect(entries[0].reason).toMatch(/400 KB/)
    })

    it.each([
      [{ code: 'oversized', sizeKb: 'John Smith' }],
      [{ code: 'snapshotFailed', stage: 'John Smith' }],
      [{ code: 'bogus' }],
      ['John Smith'],
    ])('treats an invalid detail %j as unspecified', async detail => {
      await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: detail as ManualRecoveryDetail, kind: 'unknown' })

      const stored = await store.get<Record<string, unknown>>('item-1')
      expect(stored?.detail).toEqual({ code: 'unspecified' })
    })

    it('reads a detail without the fields its code does not allow', async () => {
      await storeEntry({
        id: 'item-1',
        itemId: 'item-1',
        kind: 'snapshotFailure',
        detail: { code: 'snapshotFailed', stage: 'build', message: 'John Smith' },
        createdAt: 1,
      })

      const entries = await readManualRecoveryEntries(store)
      expect(entries[0].detail).toEqual({ code: 'snapshotFailed', stage: 'build' })
    })
  })

  describe('serverVersion', () => {
    it('persists the failed server version', async () => {
      await upsertManualRecoveryEntry(store, {
        itemId: 'item-1' as ItemId, detail: { code: 'decryptionFailed' }, kind: 'snapshotDecryption', serverVersion: 4,
      })

      const entries = await readManualRecoveryEntries(store)
      expect(entries[0]).toEqual(expect.objectContaining({ kind: 'snapshotDecryption', serverVersion: 4 }))
    })

    it('reads entries stored without serverVersion, or with an invalid one, without it', async () => {
      await storeEntry({
        id: 'item-legacy', itemId: 'item-legacy', reason: 'decrypt', kind: 'snapshotDecryption', createdAt: 1,
      })
      await storeEntry({
        id: 'item-bad', itemId: 'item-bad', reason: 'decrypt', kind: 'snapshotDecryption', createdAt: 2, serverVersion: 'x',
      })

      const entries = await readManualRecoveryEntries(store)
      expect(entries).toHaveLength(2)
      for (const entry of entries) {
        expect(entry).not.toHaveProperty('serverVersion')
      }
    })

    it('keeps the newest failed version when a later quarantine has none', async () => {
      await upsertManualRecoveryEntry(store, {
        itemId: 'item-1' as ItemId, detail: { code: 'decryptionFailed' }, kind: 'snapshotDecryption', serverVersion: 4,
      })
      await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'unspecified' }, kind: 'unknown' })
      await upsertManualRecoveryEntry(store, {
        itemId: 'item-1' as ItemId, detail: { code: 'hydrationFailed' }, kind: 'unknown', serverVersion: 4,
      })

      const entries = await readManualRecoveryEntries(store)
      expect(entries[0]).toEqual(expect.objectContaining({ detail: { code: 'hydrationFailed' }, serverVersion: 4 }))
    })

    // Or a readable snapshot would count as one that won't decrypt, which an upload may replace
    it('ignores a failure of an older version, whatever its kind', async () => {
      await upsertManualRecoveryEntry(store, {
        itemId: 'item-1' as ItemId, detail: { code: 'hydrationFailed' }, kind: 'unknown', serverVersion: 4,
      })

      const { changed } = await upsertManualRecoveryEntry(store, {
        itemId: 'item-1' as ItemId, detail: { code: 'decryptionFailed' }, kind: 'snapshotDecryption', serverVersion: 3,
      })

      expect(changed).toBe(false)
      const entries = await readManualRecoveryEntries(store)
      expect(entries[0]).toEqual(expect.objectContaining({ kind: 'unknown', serverVersion: 4 }))
    })

    it('records a newer failed version on a stronger entry without replacing it', async () => {
      await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'oversized', sizeKb: 400 }, kind: 'oversized' })
      await upsertManualRecoveryEntry(store, {
        itemId: 'item-1' as ItemId, detail: { code: 'decryptionFailed' }, kind: 'snapshotDecryption', serverVersion: 6,
      })

      const entries = await readManualRecoveryEntries(store)
      expect(entries[0]).toEqual(expect.objectContaining({ kind: 'oversized', detail: { code: 'oversized', sizeKb: 400 }, serverVersion: 6 }))
    })
  })

  describe('upsert precedence', () => {
    it.each([
      ['pullDecryption'],
      ['unknown'],
      ['snapshotFailure'],
    ] as const)('does not replace an oversized entry with %s', async weaker => {
      const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(1000)
      const first = await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'oversized', sizeKb: 400 }, kind: 'oversized' })
      dateSpy.mockReturnValue(2000)

      const result = await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'unspecified' }, kind: weaker })
      dateSpy.mockRestore()

      expect(result).toEqual({ entry: first.entry, changed: false })
      const entries = await readManualRecoveryEntries(store)
      expect(entries[0]).toEqual(expect.objectContaining({
        kind: 'oversized', detail: { code: 'oversized', sizeKb: 400 }, createdAt: 1000,
      }))
    })

    it('replaces pullDecryption with unknown', async () => {
      await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'decryptionFailed' }, kind: 'pullDecryption' })
      await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'unspecified' }, kind: 'unknown' })

      const entries = await readManualRecoveryEntries(store)
      expect(entries[0]).toEqual(expect.objectContaining({ kind: 'unknown', detail: { code: 'unspecified' } }))
    })

    it('replaces unknown with snapshotFailure', async () => {
      await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'unspecified' }, kind: 'unknown' })
      await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'snapshotFailed', stage: 'upload' }, kind: 'snapshotFailure' })

      const entries = await readManualRecoveryEntries(store)
      expect(entries[0]).toEqual(expect.objectContaining({ kind: 'snapshotFailure', detail: { code: 'snapshotFailed', stage: 'upload' } }))
    })

    it('refreshes an oversized entry with a new oversized quarantine', async () => {
      await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'oversized', sizeKb: 400 }, kind: 'oversized' })
      await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'oversized', sizeKb: 500 }, kind: 'oversized' })

      const entries = await readManualRecoveryEntries(store)
      expect(entries[0]).toEqual(expect.objectContaining({ kind: 'oversized', detail: { code: 'oversized', sizeKb: 500 } }))
    })
  })

  describe('repeated reports', () => {
    const report = (serverVersion?: number) => upsertManualRecoveryEntry(store, {
      itemId: 'item-1' as ItemId, detail: { code: 'decryptionFailed' }, kind: 'snapshotDecryption', serverVersion,
    })

    it('writes an unchanged report once', async () => {
      const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(1000)
      const first = await report(3)
      dateSpy.mockReturnValue(2000)
      const put = vi.spyOn(FakeIDBObjectStore.prototype, 'put')

      const second = await report(3)
      dateSpy.mockRestore()

      expect(first.changed).toBe(true)
      expect(second).toEqual({ entry: first.entry, changed: false })
      expect(put).not.toHaveBeenCalled()
      const entries = await readManualRecoveryEntries(store)
      expect(entries[0]).toEqual(expect.objectContaining({ serverVersion: 3, createdAt: 1000 }))
    })

    it('updates the entry for a newer failed version', async () => {
      await report(3)

      const result = await report(4)

      expect(result.changed).toBe(true)
      const entries = await readManualRecoveryEntries(store)
      expect(entries[0].serverVersion).toBe(4)
    })

    it('keeps the newer version and writes nothing for a report of an older one', async () => {
      await report(4)

      const result = await report(3)

      expect(result.changed).toBe(false)
      expect(result.entry.serverVersion).toBe(4)
    })

    it('updates the entry when the detail changes', async () => {
      await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'waitingForChanges' }, kind: 'missingChanges' })

      const result = await upsertManualRecoveryEntry(store, {
        itemId: 'item-1' as ItemId, detail: { code: 'changesWontApply' }, kind: 'missingChanges',
      })

      expect(result.changed).toBe(true)
      const entries = await readManualRecoveryEntries(store)
      expect(entries[0].detail).toEqual({ code: 'changesWontApply' })
    })

    it('follows whether a local copy is readable', async () => {
      for (const code of ['decryptionFailed', 'serverCopyUnavailable', 'decryptionFailed'] as const) {
        await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code }, kind: 'localDecryption' })

        expect((await readManualRecoveryEntries(store))[0].detail).toEqual({ code })
      }
    })
  })

  describe('removeManualRecoveryEntryIfMatches', () => {
    it('removes an entry with a matching kind', async () => {
      await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'decryptionFailed' }, kind: 'pullDecryption' })

      expect(await removeManualRecoveryEntryIfMatches(store, 'item-1' as ItemId, new Set(['pullDecryption']))).toBe(true)
      expect(await readManualRecoveryCount(store)).toBe(0)
    })

    it('keeps an entry with a non-matching kind', async () => {
      await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'oversized', sizeKb: 400 }, kind: 'oversized' })

      expect(await removeManualRecoveryEntryIfMatches(store, 'item-1' as ItemId, new Set(['pullDecryption']))).toBe(false)
      expect(await readManualRecoveryCount(store)).toBe(1)
    })

    it('returns false for a missing entry', async () => {
      expect(await removeManualRecoveryEntryIfMatches(store, 'missing' as ItemId, new Set(['pullDecryption']))).toBe(false)
    })

    it('removes only the server-copy quarantines that the predicate accepts', async () => {
      await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'hydrationFailed' }, kind: 'unknown' })
      await upsertManualRecoveryEntry(store, { itemId: 'item-2' as ItemId, detail: { code: 'unspecified' }, kind: 'unknown' })
      await upsertManualRecoveryEntry(store, { itemId: 'item-3' as ItemId, detail: { code: 'decryptionFailed' }, kind: 'snapshotDecryption' })
      await upsertManualRecoveryEntry(store, { itemId: 'item-4' as ItemId, detail: { code: 'decryptionFailed' }, kind: 'localDecryption' })

      const removed = []
      for (const itemId of ['item-1', 'item-2', 'item-3', 'item-4']) {
        removed.push(await removeManualRecoveryEntryIfMatches(store, itemId as ItemId, isServerCopyQuarantine))
      }

      expect(removed).toEqual([true, false, true, false])
    })

    it('serializes with concurrent upserts so an oversized quarantine is never lost', async () => {
      for (const upsertFirst of [true, false]) {
        await clearManualRecoveryEntries(accountId)
        await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'decryptionFailed' }, kind: 'pullDecryption' })

        const upsert = () => upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'oversized', sizeKb: 400 }, kind: 'oversized' })
        const remove = () => removeManualRecoveryEntryIfMatches(store, 'item-1' as ItemId, new Set(['pullDecryption']))
        await (upsertFirst ? Promise.all([upsert(), remove()]) : Promise.all([remove(), upsert()]))

        const entries = await readManualRecoveryEntries(store)
        expect(entries).toHaveLength(1)
        expect(entries[0].kind).toBe('oversized')
      }
    })
  })

  it('removes the entry of one item', async () => {
    await upsertManualRecoveryEntry(store, { itemId: 'item-1' as ItemId, detail: { code: 'unspecified' }, kind: 'unknown' })
    await upsertManualRecoveryEntry(store, { itemId: 'item-2' as ItemId, detail: { code: 'unspecified' }, kind: 'unknown' })

    await removeManualRecoveryEntryByItemId(store, 'item-1' as ItemId)
    expect(await readManualRecoveryCount(store)).toBe(1)

    await removeManualRecoveryEntryByItemId(store, 'item-2' as ItemId)
    expect(await readManualRecoveryCount(store)).toBe(0)
  })

  it('sorts entries by createdAt descending, then by item ID lexicographically', async () => {
    const now = Date.now()
    const dateSpy = vi.spyOn(Date, 'now')

    dateSpy.mockReturnValue(now - 1000)
    await upsertManualRecoveryEntry(store, { itemId: 'item-b' as ItemId, detail: { code: 'unspecified' }, kind: 'unknown' })

    dateSpy.mockReturnValue(now)
    await upsertManualRecoveryEntry(store, { itemId: 'item-c' as ItemId, detail: { code: 'unspecified' }, kind: 'unknown' })

    dateSpy.mockReturnValue(now - 1000)
    await upsertManualRecoveryEntry(store, { itemId: 'item-a' as ItemId, detail: { code: 'unspecified' }, kind: 'unknown' })

    const entries = await readManualRecoveryEntries(store)
    expect(entries).toHaveLength(3)

    expect(entries[0].itemId).toBe('item-c')
    expect(entries[1].itemId).toBe('item-a')
    expect(entries[2].itemId).toBe('item-b')

    dateSpy.mockRestore()
  })

  it('handles quota errors in upsertManualRecoveryEntry', async () => {
    vi.spyOn(FakeIDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore) {
      return failingRequest(this, new DOMException('quota exceeded', 'QuotaExceededError'))
    })

    await expect(
      upsertManualRecoveryEntry(store, { itemId: 'item-quota' as ItemId, detail: { code: 'unspecified' }, kind: 'unknown' })
    ).rejects.toMatchObject({ name: 'QuotaExceededError' })

    expect(mockReportQuotaExceeded).toHaveBeenCalledTimes(1)
  })

  // The engine takes an item missing from the list as healthy, and would sync it again
  it('reads every entry, however many there are, newest first', async () => {
    const count = 600
    const baseTime = Date.now()
    const dateSpy = vi.spyOn(Date, 'now')
    for (let i = 0; i < count; i += 1) {
      dateSpy.mockReturnValue(baseTime + i)
      await upsertManualRecoveryEntry(store, { itemId: `item-${i}` as ItemId, detail: { code: 'unspecified' }, kind: 'unknown' })
    }
    dateSpy.mockRestore()

    const entries = await readManualRecoveryEntries(store)

    expect(entries.map(entry => entry.itemId))
      .toEqual(Array.from({ length: count }, (_, i) => `item-${count - 1 - i}`))
  })

  it.each([
    { code: 'reencryptionFailed', stage: 'upload' },
    { code: 'snapshotNeverStored' },
    { code: 'keyVersionMissing' },
    { code: 'changesNeverArrived' },
  ])('still lists an older entry with the retired code $code, as unspecified', async detail => {
    await storeEntry({ id: 'item-1', itemId: 'item-1', kind: 'snapshotFailure', detail, createdAt: 1 })

    expect(await readManualRecoveryEntries(store)).toEqual([expect.objectContaining({
      itemId: 'item-1' as ItemId, kind: 'snapshotFailure', detail: { code: 'unspecified' },
    })])
  })
})
