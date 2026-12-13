import {
  clearLegacyLocalData,
  migrateLegacyLocalData,
  normalizeCursors,
  toItemSyncRecords,
} from './localData'
import localforage from 'localforage'
import type { MockInstance } from 'vitest'
import type { ItemId } from '@vault/shared'
import * as vaultWorker from '@vault/client/worker'

/** An in-memory localforage instance */
class MemoryStore {
  data = new Map<string, any>()
  getItem = vi.fn(async (key: string) => this.data.get(key) ?? null)
  setItem = vi.fn(async (key: string, value: any) => {
    this.data.set(key, value)
    return value
  })

  removeItem = vi.fn(async (key: string) => {
    this.data.delete(key)
  })

  clear = vi.fn(async () => {
    this.data.clear()
  })

  keys = vi.fn(async () => Array.from(this.data.keys()))
  iterate = vi.fn(async (iteratee: (value: any, key: string, iterationNumber: number) => unknown) => {
    let iterationNumber = 1
    for (const [key, value] of this.data) {
      const result = iteratee(value, key, iterationNumber)
      if (result !== undefined) return result
      iterationNumber += 1
    }
    return undefined
  })
}

// The vault caches store instances, so tests reuse them and only clear their data
const stores = new Map<string, MemoryStore>()

function getStore({ name, storeName }: { name?: string, storeName?: string }): MemoryStore {
  const key = `${name}#${storeName}`
  let store = stores.get(key)
  if (!store) {
    store = new MemoryStore()
    stores.set(key, store)
  }
  return store
}

function resetStores() {
  for (const store of stores.values()) {
    store.data.clear()
  }
}

const accountId = 'acc-1'
const LEGACY_DATABASES = {
  cursors: { name: 'flock-sync-cursors', storeName: `cursors-${accountId}`, key: 'cursorByItemId' },
  indexDoc: { name: 'flock-item-metadata', storeName: `index-${accountId}`, key: 'indexDoc' },
  lastModified: { name: 'flock-sync-last-modified', storeName: `last-modified-${accountId}`, key: 'lastModifiedByItemId' },
  syncedHeads: { name: 'flock-sync-synced-heads', storeName: `synced-heads-${accountId}`, key: 'syncedHeadsByDocId' },
}
const MANUAL_RECOVERY_DB = `FlockVault_ManualRecoveryDB_${accountId}`

function metadataStore(): MemoryStore {
  return getStore({ name: `flock-sync-metadata-${accountId}`, storeName: 'sync-metadata' })
}

function manualRecoveryStore(): MemoryStore {
  return getStore({ name: MANUAL_RECOVERY_DB, storeName: 'manual-recovery-items' })
}

function manualRecoveryMetaStore(): MemoryStore {
  return getStore({ name: MANUAL_RECOVERY_DB, storeName: 'manual-recovery-metadata' })
}

function legacyStore(database: { name: string, storeName: string }): MemoryStore {
  return getStore(database)
}

function wasOpened(database: { name: string, storeName: string }): boolean {
  return vi.mocked(localforage.createInstance).mock.calls.some(
    ([config]) => config?.name === database.name && config?.storeName === database.storeName,
  )
}

function mockExistingDatabases(names: string[]) {
  const databases = vi.fn().mockResolvedValue(names.map(name => ({ name })))
  ;(globalThis as any).indexedDB = { databases }
  return databases
}

const originalIndexedDb = (globalThis as any).indexedDB

function restoreIndexedDb() {
  if (originalIndexedDb === undefined) {
    delete (globalThis as any).indexedDB
  } else {
    ;(globalThis as any).indexedDB = originalIndexedDb
  }
}

beforeEach(() => {
  vi.spyOn(localforage, 'createInstance').mockImplementation(config => getStore(config ?? {}) as unknown as LocalForage)
})

describe('migrateLegacyLocalData', () => {
  let importRecords: MockInstance<typeof vaultWorker.importItemSyncRecords>
  let importMarks: MockInstance<typeof vaultWorker.importPendingMarks>

  beforeEach(() => {
    vi.clearAllMocks()
    resetStores()
    importRecords = vi.spyOn(vaultWorker, 'importItemSyncRecords').mockResolvedValue(undefined)
    importMarks = vi.spyOn(vaultWorker, 'importPendingMarks').mockResolvedValue(undefined)
    // Most tests don't care about manual recovery, so mark it done
    metadataStore().data.set('manualRecoveryMigrated', true)
  })

  afterEach(restoreIndexedDb)

  it('moves values from the consolidated store\'s legacy keys to the current keys', async () => {
    const metadata = metadataStore()
    metadata.data.set('cursorByItemId', [['item-1', 50], ['item-2', 70]])
    metadata.data.set('lastModifiedByItemId', [['item-1', 4000]])
    metadata.data.set('syncedHeadsByDocId', [['doc-1', ['head-1']]])

    await migrateLegacyLocalData(accountId)

    expect(metadata.data.get('cursors')).toEqual({ globalCursor: 70, retries: [['item-1', 50], ['item-2', 70]] })
    // item-1's snapshot was up to date, so its record would be empty
    expect(importRecords).toHaveBeenCalledWith(accountId, [{ itemId: 'doc-1', serverHeads: ['head-1'] }])
    expect(metadata.data.has('lastModified')).toBe(false)
    expect(metadata.data.has('syncedHeads')).toBe(false)
    expect(metadata.data.has('cursorByItemId')).toBe(false)
    expect(metadata.data.has('lastModifiedByItemId')).toBe(false)
    expect(metadata.data.has('syncedHeadsByDocId')).toBe(false)
  })

  it('moves values from the per-store databases', async () => {
    mockExistingDatabases(Object.values(LEGACY_DATABASES).map(db => db.name))
    legacyStore(LEGACY_DATABASES.cursors).data.set('cursorByItemId', [['item-1', 77]])
    legacyStore(LEGACY_DATABASES.indexDoc).data.set('indexDoc', { itemIds: ['legacy-1'] })
    legacyStore(LEGACY_DATABASES.lastModified).data.set('lastModifiedByItemId', [['item-1', 8888]])
    legacyStore(LEGACY_DATABASES.syncedHeads).data.set('syncedHeadsByDocId', [['doc-1', ['head-db']]])

    await migrateLegacyLocalData(accountId)

    const metadata = metadataStore()
    expect(metadata.data.get('cursors')).toEqual({ globalCursor: 77, retries: [['item-1', 77]] })
    expect(metadata.data.get('indexDoc')).toEqual({ itemIds: ['legacy-1'] })
    expect(importRecords).toHaveBeenCalledWith(accountId, [{ itemId: 'doc-1', serverHeads: ['head-db'] }])
    for (const database of Object.values(LEGACY_DATABASES)) {
      expect(legacyStore(database).data.has(database.key)).toBe(false)
    }
  })

  it('prefers the consolidated store\'s legacy key over a per-store database', async () => {
    mockExistingDatabases([LEGACY_DATABASES.syncedHeads.name])
    legacyStore(LEGACY_DATABASES.syncedHeads).data.set('syncedHeadsByDocId', [['doc-db', ['head-db']]])
    metadataStore().data.set('syncedHeadsByDocId', [['doc-key', ['head-key']]])

    await migrateLegacyLocalData(accountId)

    expect(importRecords).toHaveBeenCalledWith(accountId, [{ itemId: 'doc-key', serverHeads: ['head-key'] }])
  })

  it('keeps current values, drops stale legacy keys and leaves the databases alone', async () => {
    const databases = mockExistingDatabases(Object.values(LEGACY_DATABASES).map(db => db.name))
    const metadata = metadataStore()
    metadata.data.set('cursors', { globalCursor: 500 })
    metadata.data.set('indexDoc', { itemIds: ['current'] })
    metadata.data.set('lastModified', [['item-1', { localModifiedAt: 9000 }]])
    metadata.data.set('syncedHeads', [['doc-1', ['current']]])
    metadata.data.set('cursorByItemId', [['item-1', 10]])
    legacyStore(LEGACY_DATABASES.indexDoc).data.set('indexDoc', { itemIds: ['stale'] })

    await migrateLegacyLocalData(accountId)

    expect(metadata.data.get('cursors')).toEqual({ globalCursor: 500 })
    expect(metadata.data.get('indexDoc')).toEqual({ itemIds: ['current'] })
    expect(importRecords).toHaveBeenCalledWith(accountId, [
      { itemId: 'item-1', dirty: true },
      { itemId: 'doc-1', serverHeads: ['current'] },
    ])
    expect(metadata.data.has('cursorByItemId')).toBe(false)
    expect(databases).not.toHaveBeenCalled()
  })

  it('upgrades cursor arrays and numeric timestamps stored under the current keys', async () => {
    const metadata = metadataStore()
    metadata.data.set('cursors', [['item-1', 10], ['item-2', 100]])
    metadata.data.set('lastModified', [
      ['item-1', 5000],
      ['item-2', { localModifiedAt: 6000, lastSnapshotAt: 5500, baseVersion: 3 }],
    ])

    await migrateLegacyLocalData(accountId)

    expect(metadata.data.get('cursors')).toEqual({ globalCursor: 100, retries: [['item-1', 10], ['item-2', 100]] })
    expect(importRecords).toHaveBeenCalledWith(accountId, [{ itemId: 'item-2', baseVersion: 3, dirty: true }])
  })

  it('moves no sync records when there are no whole-account values', async () => {
    await migrateLegacyLocalData(accountId)

    expect(importRecords).not.toHaveBeenCalled()
  })

  it("moves the outbox's pending marks into the item records", async () => {
    await migrateLegacyLocalData(accountId)

    expect(importMarks).toHaveBeenCalledWith(accountId)
  })

  it('keeps the whole-account values when the records fail to import, so a later run repeats', async () => {
    importRecords.mockRejectedValueOnce(new Error('quota'))
    metadataStore().data.set('syncedHeads', [['doc-1', ['head-1']]])

    await expect(migrateLegacyLocalData(accountId)).rejects.toThrow('quota')

    expect(metadataStore().data.get('syncedHeads')).toEqual([['doc-1', ['head-1']]])
  })

  it('does not open a per-store database that does not exist', async () => {
    mockExistingDatabases([])

    await migrateLegacyLocalData(accountId)

    for (const database of Object.values(LEGACY_DATABASES)) {
      expect(wasOpened(database)).toBe(false)
    }
  })

  it('writes nothing on a second run', async () => {
    metadataStore().data.set('cursorByItemId', [['item-1', 50]])
    await migrateLegacyLocalData(accountId)
    metadataStore().setItem.mockClear()
    metadataStore().removeItem.mockClear()

    await migrateLegacyLocalData(accountId)

    expect(metadataStore().setItem).not.toHaveBeenCalled()
    expect(metadataStore().data.get('cursors')).toEqual({ globalCursor: 50, retries: [['item-1', 50]] })
  })

  it('skips a per-store database it cannot read', async () => {
    mockExistingDatabases([LEGACY_DATABASES.indexDoc.name])
    const broken = legacyStore(LEGACY_DATABASES.indexDoc)
    broken.getItem.mockRejectedValueOnce(new Error('corrupt'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(migrateLegacyLocalData(accountId)).resolves.toBeUndefined()

    expect(metadataStore().data.has('indexDoc')).toBe(false)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('propagates failures of the consolidated store', async () => {
    metadataStore().getItem.mockRejectedValueOnce(new Error('read failed'))

    await expect(migrateLegacyLocalData(accountId)).rejects.toThrow('read failed')
  })
})

describe('toItemSyncRecords', () => {
  it('keeps base versions, server heads, and flags items modified after their last snapshot', () => {
    expect(toItemSyncRecords(
      [
        ['item-1', { localModifiedAt: 2000, lastSnapshotAt: 1000, baseVersion: 2 }],
        ['item-2', { localModifiedAt: 1000 }],
        ['item-3', { localModifiedAt: 1000, lastSnapshotAt: 1000, baseVersion: 4 }],
      ],
      [['item-3', ['h3']], ['item-4', ['h4']]],
    )).toEqual([
      { itemId: 'item-1', baseVersion: 2, dirty: true },
      { itemId: 'item-2', dirty: true },
      { itemId: 'item-3', baseVersion: 4, serverHeads: ['h3'] },
      { itemId: 'item-4', serverHeads: ['h4'] },
    ])
  })

  it('skips entries it cannot read', () => {
    expect(toItemSyncRecords(
      [['item-1', null], 'garbage', ['item-2', { localModifiedAt: 'soon' }]],
      [['item-3', 'not heads'], ['item-4', [1, 2]], null],
    )).toEqual([])
    expect(toItemSyncRecords(null, { not: 'a list' })).toEqual([])
  })
})

describe('normalizeCursors', () => {
  it('ignores negative or non-finite values', () => {
    const raw: [ItemId, number][] = [
      ['item-1' as ItemId, 10],
      ['item-2' as ItemId, 100],
      ['item-3' as ItemId, -5],
      ['item-4' as ItemId, NaN],
      ['item-5' as ItemId, Infinity],
      ['item-6' as ItemId, 50],
    ]
    const normalized = normalizeCursors(raw)
    expect(normalized.globalCursor).toBe(100)
    expect(normalized.retries).toEqual([
      ['item-1', 10],
      ['item-2', 100],
      ['item-6', 50],
    ])
  })

  it('handles tens of thousands of items without stack overflow (no Math.max spread)', () => {
    const largeCount = 70_000
    const largeArray: [ItemId, number][] = Array.from({ length: largeCount }, (_, i) => [
      `item-${i}` as ItemId,
      i + 1,
    ])

    const normalized = normalizeCursors(largeArray)

    expect(normalized.globalCursor).toBe(largeCount)
    expect(normalized.retries?.length).toBe(largeCount)
  })
})

describe('manual recovery migration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetStores()
    vi.spyOn(vaultWorker, 'importPendingMarks').mockResolvedValue(undefined)
  })

  it('keys legacy entries by item ID and sets the flag', async () => {
    const storage = manualRecoveryStore()
    storage.data.set('some-legacy-uuid', {
      id: 'some-legacy-uuid',
      itemId: 'legacy-item-id',
      reason: 'legacy failure',
      createdAt: 1000,
    })

    await migrateLegacyLocalData(accountId)

    expect(storage.data.has('some-legacy-uuid')).toBe(false)
    expect(storage.data.get('legacy-item-id')).toEqual({
      id: 'legacy-item-id',
      itemId: 'legacy-item-id',
      kind: 'unknown',
      detail: { code: 'unspecified' },
      createdAt: 1000,
    })
    expect(metadataStore().data.get('manualRecoveryMigrated')).toBe(true)
  })

  it('does not run again once the flag is set', async () => {
    metadataStore().data.set('manualRecoveryMigrated', true)
    manualRecoveryStore().data.set('uuid-2', { id: 'uuid-2', itemId: 'item-2', reason: 'x', createdAt: 1 })

    await migrateLegacyLocalData(accountId)

    expect(manualRecoveryStore().data.has('uuid-2')).toBe(true)
  })

  it('adopts the legacy __migrated_v2 flag without re-running', async () => {
    manualRecoveryMetaStore().data.set('__migrated_v2', true)
    manualRecoveryStore().data.set('unmigrated-uuid', { id: 'unmigrated-uuid', itemId: 'item-x', reason: 'test', createdAt: 1 })

    await migrateLegacyLocalData(accountId)

    expect(metadataStore().data.get('manualRecoveryMigrated')).toBe(true)
    expect(manualRecoveryMetaStore().data.has('__migrated_v2')).toBe(false)
    expect(manualRecoveryStore().data.has('unmigrated-uuid')).toBe(true)
  })

  it('merges duplicate entries for the same item without losing error context', async () => {
    const storage = manualRecoveryStore()
    storage.data.set('uuid-entry-1', {
      id: 'uuid-entry-1',
      itemId: 'duplicate-item-id',
      reason: 'Decryption failed: corrupted cipher',
      createdAt: 100_000,
    })
    storage.data.set('uuid-entry-2', {
      id: 'uuid-entry-2',
      itemId: 'duplicate-item-id',
      reason: 'Snapshot build failed: document missing',
      createdAt: 300_000,
    })
    storage.data.set('uuid-entry-3', {
      id: 'uuid-entry-3',
      itemId: 'duplicate-item-id',
      reason: 'Decryption failed: corrupted cipher',
      createdAt: 200_000,
    })

    await migrateLegacyLocalData(accountId)

    expect([...storage.data.keys()]).toEqual(['duplicate-item-id'])
    // The combined reason is gone, leaving the kind it implies
    expect(storage.data.get('duplicate-item-id')).toEqual({
      id: 'duplicate-item-id',
      itemId: 'duplicate-item-id',
      kind: 'pullDecryption',
      detail: { code: 'unspecified' },
      createdAt: 300_000,
    })
  })

  describe('entries with a free-text reason', () => {
    beforeEach(() => {
      metadataStore().data.set('manualRecoveryMigrated', true)
    })

    it.each([
      ['Snapshot size (400 KB) exceeds 350 KB limit. Recreating the item.', 'oversized'],
      ['Snapshot failure: x', 'snapshotFailure'],
      ['Re-encryption upload failed: x', 'snapshotFailure'],
      ['Automated recovery is unavailable for this revision', 'pullDecryption'],
      ['Corrupted branches: a', 'pullDecryption'],
      ['Failed to parse: Unexpected token \'J\', "John Smith" is not valid JSON', 'pullDecryption'],
      ['Push failed after 5 consecutive attempts: Rate limit exceeded', 'unknown'],
    ])('replaces %j with the kind it implies, %s', async (reason, kind) => {
      manualRecoveryStore().data.set('item-1', { id: 'item-1', itemId: 'item-1', reason, createdAt: 1 })

      await migrateLegacyLocalData(accountId)

      expect(manualRecoveryStore().data.get('item-1')).toEqual({
        id: 'item-1', itemId: 'item-1', kind, detail: { code: 'unspecified' }, createdAt: 1,
      })
    })

    it('keeps the kind, detail and failed version an entry already has', async () => {
      manualRecoveryStore().data.set('item-1', {
        id: 'item-1',
        itemId: 'item-1',
        reason: 'Snapshot failure: John Smith',
        kind: 'oversized',
        detail: { code: 'oversized', sizeKb: 400 },
        serverVersion: 7,
        createdAt: 1,
      })

      await migrateLegacyLocalData(accountId)

      expect(manualRecoveryStore().data.get('item-1')).toEqual({
        id: 'item-1',
        itemId: 'item-1',
        kind: 'oversized',
        detail: { code: 'oversized', sizeKb: 400 },
        serverVersion: 7,
        createdAt: 1,
      })
    })

    it('leaves entries without a reason alone', async () => {
      const entry = { id: 'item-1', itemId: 'item-1', kind: 'oversized', detail: { code: 'oversized', sizeKb: 400 }, createdAt: 1 }
      manualRecoveryStore().data.set('item-1', entry)

      await migrateLegacyLocalData(accountId)

      expect(manualRecoveryStore().data.get('item-1')).toEqual(entry)
    })
  })

  it('removes entries that are not manual recovery entries', async () => {
    manualRecoveryStore().data.set('junk', 'not-an-entry')

    await migrateLegacyLocalData(accountId)

    expect(manualRecoveryStore().data.has('junk')).toBe(false)
  })
})

describe('clearLegacyLocalData', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetStores()
  })

  afterEach(restoreIndexedDb)

  it('clears the per-store databases that exist and the legacy manual recovery metadata', async () => {
    mockExistingDatabases([LEGACY_DATABASES.cursors.name])
    legacyStore(LEGACY_DATABASES.cursors).data.set('cursorByItemId', [['item-1', 1]])
    manualRecoveryMetaStore().data.set('__migrated_v2', true)

    await clearLegacyLocalData(accountId)

    expect(legacyStore(LEGACY_DATABASES.cursors).data.size).toBe(0)
    expect(manualRecoveryMetaStore().data.size).toBe(0)
    expect(wasOpened(LEGACY_DATABASES.indexDoc)).toBe(false)
  })

  it('does nothing without an account', async () => {
    await clearLegacyLocalData('')

    expect(localforage.createInstance).not.toHaveBeenCalled()
  })
})
