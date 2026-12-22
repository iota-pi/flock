import type { ItemId, ManifestEntry } from '@vault/shared'
import type { LegacyHooks } from './domain'
import { Level4Migration, type Level4MigrationDeps } from './Level4Migration'

describe('Level4Migration', () => {
  const isDirty = vi.fn<Level4MigrationDeps['itemSyncState']['isDirty']>()
  const markItemsDirtyNow = vi.fn<Level4MigrationDeps['snapshotSchedule']['markItemsDirtyNow']>()
  const getAutomergeItem = vi.fn<Level4MigrationDeps['docStore']['getAutomergeItem']>()
  const storeItems = vi.fn<Level4MigrationDeps['storeItems']>()

  beforeEach(() => {
    vi.resetAllMocks()
    isDirty.mockReturnValue(false)
  })

  function createMigration(hooks: LegacyHooks): Level4Migration {
    return new Level4Migration({
      hooks,
      docStore: { getAutomergeItem },
      itemSyncState: { isDirty },
      snapshotSchedule: { markItemsDirtyNow },
      storeItems,
    })
  }

  describe('uploading headless snapshots', () => {
    const heads = { iv: 'iv', cipher: 'heads', kver: '1' }

    function localState(manifest: ManifestEntry[]) {
      return {
        manifest,
        knownItemIds: ['live', 'deleted-on-server', 'with-heads', 'quarantined'] as ItemId[],
        tombstoneItemIds: ['tombstoned' as ItemId],
        quarantinedMap: new Map([['quarantined' as ItemId, {}]]),
      }
    }

    const HEADLESS = localState([
      { itemId: 'live' as ItemId, version: 1 },
      { itemId: 'deleted-on-server' as ItemId, version: 1, isDeleted: true },
      { itemId: 'with-heads' as ItemId, version: 1, heads },
      { itemId: 'quarantined' as ItemId, version: 1 },
      { itemId: 'tombstoned' as ItemId, version: 1 },
      { itemId: 'not-on-this-device' as ItemId, version: 1 },
    ])

    it('uploads only the known, live, unquarantined items whose snapshot has no heads', () => {
      createMigration({ uploadHeadlessSnapshots: true }).queueHeadlessSnapshots(HEADLESS)

      expect(markItemsDirtyNow).toHaveBeenCalledExactlyOnceWith(['live'])
    })

    it('reports the uploads finished once none of those items is dirty', () => {
      const migration = createMigration({ uploadHeadlessSnapshots: true })
      expect(migration.hasUploadedHeadlessSnapshots()).toBe(false)

      isDirty.mockImplementation(id => id === 'live')
      migration.queueHeadlessSnapshots(HEADLESS)
      expect(migration.hasUploadedHeadlessSnapshots()).toBe(false)

      isDirty.mockReturnValue(false)
      expect(migration.hasUploadedHeadlessSnapshots()).toBe(true)
    })

    it('reports them finished after a manifest that has none', () => {
      const migration = createMigration({ uploadHeadlessSnapshots: true })
      isDirty.mockReturnValue(true)

      migration.queueHeadlessSnapshots(localState([{ itemId: 'live' as ItemId, version: 1, heads }]))

      expect(markItemsDirtyNow).not.toHaveBeenCalled()
      expect(migration.hasUploadedHeadlessSnapshots()).toBe(true)
    })

    it('neither uploads them nor waits for them without the hook', () => {
      const migration = createMigration({ reapplyLostDeletes: true })
      migration.queueHeadlessSnapshots(HEADLESS)

      expect(markItemsDirtyNow).not.toHaveBeenCalled()
      expect(migration.hasUploadedHeadlessSnapshots()).toBe(true)
    })
  })

  describe('reapplying lost deletes', () => {
    const DELTAS = {
      upstreamIds: ['item-deleted', 'item-live'] as ItemId[],
      tombstoneSet: new Set(['item-deleted' as ItemId]),
    }

    it('deletes the doc of a tombstoned item the server still has live when the doc is live', async () => {
      getAutomergeItem.mockImplementation(async id => ({ id, name: 'live' }))

      await createMigration({ reapplyLostDeletes: true }).reapplyLostDeletes(DELTAS)

      expect(storeItems).toHaveBeenCalledExactlyOnceWith([{ id: 'item-deleted', deleted: true }])
    })

    it('leaves the doc alone when it is already deleted', async () => {
      getAutomergeItem.mockImplementation(async id => ({ id, deleted: true }))

      await createMigration({ reapplyLostDeletes: true }).reapplyLostDeletes(DELTAS)

      expect(storeItems).not.toHaveBeenCalled()
    })

    it('leaves the doc alone without the hook', async () => {
      getAutomergeItem.mockImplementation(async id => ({ id, name: 'live' }))

      await createMigration({ uploadHeadlessSnapshots: true }).reapplyLostDeletes(DELTAS)

      expect(getAutomergeItem).not.toHaveBeenCalled()
      expect(storeItems).not.toHaveBeenCalled()
    })
  })
})
