import {
  clearLegacyLocalData,
  migrateLegacyLocalData,
  normalizeCursors,
  toItemSyncRecords,
} from './localData'
import { createRequire } from 'node:module'
import localforage from 'localforage'
import { IDBFactory, IDBKeyRange, IDBObjectStore as FakeIDBObjectStore } from 'fake-indexeddb'
import type { MockInstance } from 'vitest'
import type { ItemId } from '@vault/shared'
import * as vaultWorker from '@vault/client/worker'
import type { KeyValueStore } from '@vault/client/worker'

const accountId = 'acc-1'
const LEGACY_DATABASES = {
  cursors: { name: 'flock-sync-cursors', storeName: `cursors-${accountId}`, key: 'cursorByItemId' },
  indexDoc: { name: 'flock-item-metadata', storeName: `index-${accountId}`, key: 'indexDoc' },
  lastModified: { name: 'flock-sync-last-modified', storeName: `last-modified-${accountId}`, key: 'lastModifiedByItemId' },
  syncedHeads: { name: 'flock-sync-synced-heads', storeName: `synced-heads-${accountId}`, key: 'syncedHeadsByDocId' },
}
const MANUAL_RECOVERY_DB = `FlockVault_ManualRecoveryDB_${accountId}`

const nodeRequire = createRequire(import.meta.url)

/** A new copy of localforage, as in a new worker. It keeps the `indexedDB` it finds when it loads. */
function loadLocalForage(): LocalForage {
  const path = nodeRequire.resolve('localforage')
  delete nodeRequire.cache[path]
  const loaded = nodeRequire(path) as LocalForage
  delete nodeRequire.cache[path]
  return loaded
}

type Values = Record<string, unknown>

/** The session's store, which the hook is given */
let metadata: KeyValueStore

/** Stores values as an older build did */
async function seed(database: { name: string, storeName: string }, values: Values): Promise<void> {
  const store = loadLocalForage().createInstance(database)
  for (const [key, value] of Object.entries(values)) {
    await store.setItem(key, value)
  }
}

/** Everything in a store, or nothing if it doesn't exist */
async function readAll({ name, storeName }: { name: string, storeName: string }): Promise<Values> {
  if (!(await listDatabaseNames()).includes(name)) return {}
  const store = loadLocalForage().createInstance({ name, storeName })
  const values: Values = {}
  await store.iterate((value, key) => { values[key] = value })
  return values
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
}

async function listDatabaseNames(): Promise<string[]> {
  return (await indexedDB.databases()).map(({ name }) => name!)
}

const METADATA = { name: `flock-sync-metadata-${accountId}`, storeName: 'sync-metadata' }
const MANUAL_RECOVERY = { name: MANUAL_RECOVERY_DB, storeName: 'manual-recovery-items' }
const MANUAL_RECOVERY_META = { name: MANUAL_RECOVERY_DB, storeName: 'manual-recovery-metadata' }

const migrate = () => migrateLegacyLocalData(accountId, metadata)

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('IDBKeyRange', IDBKeyRange)
  const worker = loadLocalForage()
  vi.spyOn(localforage, 'createInstance').mockImplementation(config => worker.createInstance(config))
  metadata = vaultWorker.createSyncMetadataStore(accountId)
})

afterEach(async () => {
  await metadata.close()
})

describe('migrateLegacyLocalData', () => {
  let importRecords: MockInstance<typeof vaultWorker.importItemSyncRecords>
  let importMarks: MockInstance<typeof vaultWorker.importPendingMarks>

  beforeEach(async () => {
    importRecords = vi.spyOn(vaultWorker, 'importItemSyncRecords').mockResolvedValue(undefined)
    importMarks = vi.spyOn(vaultWorker, 'importPendingMarks').mockResolvedValue(undefined)
    // Most tests don't care about manual recovery, so mark it done
    await seed(METADATA, { manualRecoveryMigrated: true })
  })

  it('moves values from the consolidated store\'s legacy keys to the current keys', async () => {
    await seed(METADATA, {
      cursorByItemId: [['item-1', 50], ['item-2', 70]],
      lastModifiedByItemId: [['item-1', 4000]],
      syncedHeadsByDocId: [['doc-1', ['head-1']]],
    })

    await migrate()

    expect(await readAll(METADATA)).toEqual({
      cursors: { globalCursor: 70, retries: [['item-1', 50], ['item-2', 70]] },
      manualRecoveryMigrated: true,
    })
    // item-1's snapshot was up to date, so its record would be empty
    expect(importRecords).toHaveBeenCalledWith(accountId, [{ itemId: 'doc-1', serverHeads: ['head-1'] }])
  })

  it('moves values from the per-store databases', async () => {
    await seed(LEGACY_DATABASES.cursors, { cursorByItemId: [['item-1', 77]] })
    await seed(LEGACY_DATABASES.indexDoc, { indexDoc: { itemIds: ['legacy-1'], tombstoneIds: ['legacy-2'] } })
    await seed(LEGACY_DATABASES.lastModified, { lastModifiedByItemId: [['item-1', 8888]] })
    await seed(LEGACY_DATABASES.syncedHeads, { syncedHeadsByDocId: [['doc-1', ['head-db']]] })

    await migrate()

    expect(await readAll(METADATA)).toEqual({
      cursors: { globalCursor: 77, retries: [['item-1', 77]] },
      indexDoc: { itemIds: ['legacy-1'], tombstoneIds: ['legacy-2'] },
      manualRecoveryMigrated: true,
    })
    expect(importRecords).toHaveBeenCalledWith(accountId, [{ itemId: 'doc-1', serverHeads: ['head-db'] }])
    for (const database of Object.values(LEGACY_DATABASES)) {
      expect(await readAll(database)).toEqual({})
    }
  })

  it('prefers the consolidated store\'s legacy key over a per-store database', async () => {
    await seed(LEGACY_DATABASES.syncedHeads, { syncedHeadsByDocId: [['doc-db', ['head-db']]] })
    await seed(METADATA, { syncedHeadsByDocId: [['doc-key', ['head-key']]] })

    await migrate()

    expect(importRecords).toHaveBeenCalledWith(accountId, [{ itemId: 'doc-key', serverHeads: ['head-key'] }])
  })

  it('keeps current values, drops stale legacy keys and leaves the databases alone', async () => {
    await seed(METADATA, {
      cursors: { globalCursor: 500 },
      indexDoc: { itemIds: ['current'] },
      lastModified: [['item-1', { localModifiedAt: 9000 }]],
      syncedHeads: [['doc-1', ['current']]],
      cursorByItemId: [['item-1', 10]],
    })
    await seed(LEGACY_DATABASES.indexDoc, { indexDoc: { itemIds: ['stale'] } })
    const databases = vi.spyOn(indexedDB, 'databases')

    await migrate()

    expect(databases).not.toHaveBeenCalled()
    expect(await readAll(METADATA)).toEqual({
      cursors: { globalCursor: 500 },
      indexDoc: { itemIds: ['current'] },
      manualRecoveryMigrated: true,
    })
    expect(importRecords).toHaveBeenCalledWith(accountId, [
      { itemId: 'item-1', dirty: true },
      { itemId: 'doc-1', serverHeads: ['current'] },
    ])
  })

  it('upgrades cursor arrays and numeric timestamps stored under the current keys', async () => {
    await seed(METADATA, {
      cursors: [['item-1', 10], ['item-2', 100]],
      lastModified: [
        ['item-1', 5000],
        ['item-2', { localModifiedAt: 6000, lastSnapshotAt: 5500, baseVersion: 3 }],
      ],
    })

    await migrate()

    expect(await metadata.get('cursors')).toEqual({ globalCursor: 100, retries: [['item-1', 10], ['item-2', 100]] })
    expect(importRecords).toHaveBeenCalledWith(accountId, [{ itemId: 'item-2', baseVersion: 3, dirty: true }])
  })

  it('moves no sync records when there are no whole-account values', async () => {
    await migrate()

    expect(importRecords).not.toHaveBeenCalled()
  })

  it("moves the outbox's pending marks into the item records", async () => {
    await migrate()

    expect(importMarks).toHaveBeenCalledWith(accountId)
  })

  it('keeps the whole-account values when the records fail to import, so a later run repeats', async () => {
    importRecords.mockRejectedValueOnce(new Error('quota'))
    await seed(METADATA, { syncedHeads: [['doc-1', ['head-1']]] })

    await expect(migrate()).rejects.toThrow('quota')

    expect(await metadata.get('syncedHeads')).toEqual([['doc-1', ['head-1']]])
  })

  it('does not create a per-store database that does not exist', async () => {
    await migrate()

    const names = await listDatabaseNames()
    for (const { name } of Object.values(LEGACY_DATABASES)) {
      expect(names).not.toContain(name)
    }
  })

  it('writes nothing on a second run', async () => {
    await seed(METADATA, { cursorByItemId: [['item-1', 50]] })
    await migrate()
    const write = vi.spyOn(metadata, 'write')

    await migrate()

    expect(write).not.toHaveBeenCalled()
    expect(await metadata.get('cursors')).toEqual({ globalCursor: 50, retries: [['item-1', 50]] })
  })

  it('skips a per-store database it cannot read', async () => {
    await seed(LEGACY_DATABASES.indexDoc, { indexDoc: { itemIds: ['legacy-1'] } })
    vi.mocked(localforage.createInstance).mockImplementationOnce(() => (
      { getItem: () => Promise.reject(new Error('corrupt')) } as unknown as LocalForage
    ))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(migrate()).resolves.toBeUndefined()

    expect(await metadata.get('indexDoc')).toBeUndefined()
    expect(warn).toHaveBeenCalled()
  })

  it('propagates failures of the consolidated store, storing nothing', async () => {
    await seed(METADATA, { cursorByItemId: [['item-1', 50]] })
    vi.spyOn(metadata, 'getMany').mockRejectedValueOnce(new Error('read failed'))

    await expect(migrate()).rejects.toThrow('read failed')
    expect(await metadata.get('cursors')).toBeUndefined()
  })

  it('never recreates a consolidated store deleted while it runs', async () => {
    importMarks.mockImplementation(async () => {
      await deleteDatabase(METADATA.name)
    })
    await seed(MANUAL_RECOVERY, { 'uuid-1': { id: 'uuid-1', itemId: 'item-1', reason: 'x', createdAt: 1 } })
    await metadata.write({ delete: ['manualRecoveryMigrated'] })

    await expect(migrate()).rejects.toThrow(/delet/)

    expect(await listDatabaseNames()).not.toContain(METADATA.name)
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
    vi.spyOn(vaultWorker, 'importPendingMarks').mockResolvedValue(undefined)
  })

  it('keys legacy entries by item ID and sets the flag', async () => {
    await seed(MANUAL_RECOVERY, {
      'some-legacy-uuid': {
        id: 'some-legacy-uuid',
        itemId: 'legacy-item-id',
        reason: 'legacy failure',
        createdAt: 1000,
      },
    })

    await migrate()

    expect(await readAll(MANUAL_RECOVERY)).toEqual({
      'legacy-item-id': {
        id: 'legacy-item-id',
        itemId: 'legacy-item-id',
        kind: 'unknown',
        detail: { code: 'unspecified' },
        createdAt: 1000,
      },
    })
    expect(await metadata.get('manualRecoveryMigrated')).toBe(true)
  })

  it('does not run again once the flag is set', async () => {
    await seed(METADATA, { manualRecoveryMigrated: true })
    await seed(MANUAL_RECOVERY, { 'uuid-2': { id: 'uuid-2', itemId: 'item-2', reason: 'x', createdAt: 1 } })

    await migrate()

    expect(Object.keys(await readAll(MANUAL_RECOVERY))).toEqual(['uuid-2'])
  })

  it('adopts the legacy __migrated_v2 flag without re-running', async () => {
    await seed(MANUAL_RECOVERY_META, { __migrated_v2: true })
    await seed(MANUAL_RECOVERY, {
      'unmigrated-uuid': { id: 'unmigrated-uuid', itemId: 'item-x', reason: 'test', createdAt: 1 },
    })

    await migrate()

    expect(await metadata.get('manualRecoveryMigrated')).toBe(true)
    expect(await readAll(MANUAL_RECOVERY_META)).toEqual({})
    expect(Object.keys(await readAll(MANUAL_RECOVERY))).toEqual(['unmigrated-uuid'])
  })

  // The hook opens the legacy store first, which creates the database without the current one
  it('leaves a database that the session and older builds can use when neither store existed', async () => {
    await migrate()

    const store = vaultWorker.createManualRecoveryStore(accountId)
    await store.write({ put: { 'item-1': 'entry' } })
    await store.close()
    expect(await readAll(MANUAL_RECOVERY)).toEqual({ 'item-1': 'entry' })
  })

  it('keeps an entry whose own key held something else', async () => {
    await seed(MANUAL_RECOVERY, {
      'item-1': 'not-an-entry',
      'uuid-1': { id: 'uuid-1', itemId: 'item-1', reason: 'x', createdAt: 1 },
    })

    await migrate()

    expect(await readAll(MANUAL_RECOVERY)).toEqual({ 'item-1': expect.objectContaining({ itemId: 'item-1' }) })
  })

  it('stores all of its changes to the entries or none, and then runs again', async () => {
    const entry = { id: 'uuid-1', itemId: 'item-1', reason: 'x', createdAt: 1 }
    await seed(MANUAL_RECOVERY, { 'uuid-1': entry })
    vi.spyOn(FakeIDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
      throw new DOMException('Storage fault', 'UnknownError')
    })

    await expect(migrate()).rejects.toThrow('Storage fault')
    expect(await readAll(MANUAL_RECOVERY)).toEqual({ 'uuid-1': entry })
    expect(await metadata.get('manualRecoveryMigrated')).toBeUndefined()

    await migrate()
    expect(Object.keys(await readAll(MANUAL_RECOVERY))).toEqual(['item-1'])
  })

  it('merges duplicate entries for the same item without losing error context', async () => {
    await seed(MANUAL_RECOVERY, {
      'uuid-entry-1': {
        id: 'uuid-entry-1',
        itemId: 'duplicate-item-id',
        reason: 'Decryption failed: corrupted cipher',
        createdAt: 100_000,
      },
      'uuid-entry-2': {
        id: 'uuid-entry-2',
        itemId: 'duplicate-item-id',
        reason: 'Snapshot build failed: document missing',
        createdAt: 300_000,
      },
      'uuid-entry-3': {
        id: 'uuid-entry-3',
        itemId: 'duplicate-item-id',
        reason: 'Decryption failed: corrupted cipher',
        createdAt: 200_000,
      },
    })

    await migrate()

    // The combined reason is gone, leaving the kind it implies
    expect(await readAll(MANUAL_RECOVERY)).toEqual({
      'duplicate-item-id': {
        id: 'duplicate-item-id',
        itemId: 'duplicate-item-id',
        kind: 'pullDecryption',
        detail: { code: 'unspecified' },
        createdAt: 300_000,
      },
    })
  })

  describe('entries with a free-text reason', () => {
    beforeEach(async () => {
      await seed(METADATA, { manualRecoveryMigrated: true })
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
      await seed(MANUAL_RECOVERY, { 'item-1': { id: 'item-1', itemId: 'item-1', reason, createdAt: 1 } })

      await migrate()

      expect((await readAll(MANUAL_RECOVERY))['item-1']).toEqual({
        id: 'item-1', itemId: 'item-1', kind, detail: { code: 'unspecified' }, createdAt: 1,
      })
    })

    it('keeps the kind, detail and failed version an entry already has', async () => {
      await seed(MANUAL_RECOVERY, {
        'item-1': {
          id: 'item-1',
          itemId: 'item-1',
          reason: 'Snapshot failure: John Smith',
          kind: 'oversized',
          detail: { code: 'oversized', sizeKb: 400 },
          serverVersion: 7,
          createdAt: 1,
        },
      })

      await migrate()

      expect((await readAll(MANUAL_RECOVERY))['item-1']).toEqual({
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
      await seed(MANUAL_RECOVERY, { 'item-1': entry })

      await migrate()

      expect((await readAll(MANUAL_RECOVERY))['item-1']).toEqual(entry)
    })
  })

  it('removes entries that are not manual recovery entries', async () => {
    await seed(MANUAL_RECOVERY, { junk: 'not-an-entry' })

    await migrate()

    expect(await readAll(MANUAL_RECOVERY)).toEqual({})
  })
})

describe('clearLegacyLocalData', () => {
  it('clears the per-store databases that exist and the legacy manual recovery metadata', async () => {
    await seed(LEGACY_DATABASES.cursors, { cursorByItemId: [['item-1', 1]] })
    await seed(MANUAL_RECOVERY_META, { __migrated_v2: true })
    await seed(MANUAL_RECOVERY, { 'item-1': 'entry' })

    await clearLegacyLocalData(accountId)

    expect(await readAll(LEGACY_DATABASES.cursors)).toEqual({})
    expect(await readAll(MANUAL_RECOVERY_META)).toEqual({})
    expect(await readAll(MANUAL_RECOVERY)).toEqual({ 'item-1': 'entry' })
    expect(await listDatabaseNames()).not.toContain(LEGACY_DATABASES.indexDoc.name)
  })

  it('does nothing without an account', async () => {
    await clearLegacyLocalData('')

    expect(await listDatabaseNames()).toEqual([])
  })
})
