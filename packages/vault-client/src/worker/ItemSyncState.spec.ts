import * as Automerge from '@automerge/automerge/slim'
import { IDBFactory } from 'fake-indexeddb'
import type { ItemId } from '@vault/shared'
import { ItemSyncState } from './ItemSyncState'
import { SyncSessionState } from './SyncSessionState'
import { SyncLogDatabase } from './stores/SyncLogDatabase'
import { SYNC_LOG_STORES } from '../shared/syncLogStorage'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'
import type { ItemSyncRecord } from './stores/itemSyncRecords'

const ITEM_1 = 'item-1' as ItemId
const ITEM_2 = 'item-2' as ItemId

describe('ItemSyncState', () => {
  let db: SyncLogDatabase
  const states: ItemSyncState[] = []

  const stored = () => db.getAll<ItemSyncRecord>(SYNC_LOG_STORES.items)
  const storedRecord = async (itemId: ItemId) => (await stored()).find(record => record.itemId === itemId)

  /** A tab's state over the shared database */
  function createState(now?: () => number): ItemSyncState {
    const state = new ItemSyncState({ db, session: new SyncSessionState(), now })
    states.push(state)
    return state
  }

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    db = new SyncLogDatabase('account-1')
  })

  afterEach(async () => {
    for (const state of states.splice(0)) {
      await state.shutdown({ clearLocalData: true })
    }
    await db.close()
  })

  describe('server heads', () => {
    it('has no heads for an item it has never seen', () => {
      const state = createState()

      expect(state.getServerHeads(ITEM_1)).toEqual([])
      expect(state.hasServerHeads(ITEM_1)).toBe(false)
    })

    it('loads the stored heads', async () => {
      await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_1, serverHeads: ['a'] }, { itemId: ITEM_2, baseVersion: 2 })
      const state = createState()

      await state.load()

      expect(state.getServerHeads(ITEM_1)).toEqual(['a'])
      expect(state.hasServerHeads(ITEM_2)).toBe(false)
      expect(state.getBaseVersion(ITEM_2)).toBe(2)
    })

    it('writes nothing when no heads changed', async () => {
      await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_1, serverHeads: ['a'] })
      const state = createState()
      await state.load()
      const update = vi.spyOn(db, 'update')

      state.setServerHeads(ITEM_1, ['a'])
      await state.save()

      expect(update).not.toHaveBeenCalled()
    })
  })

  describe('advancing server heads to a snapshot\'s', () => {
    /** A doc whose server heads are past a stale snapshot's, and one where they're on another branch */
    function histories() {
      const base = Automerge.change(Automerge.init<Record<string, number>>({ actor: 'aa' }), doc => { doc.a = 1 })
      const pushed = Automerge.change(Automerge.clone(base), doc => { doc.b = 1 })
      const other = Automerge.change(Automerge.clone(base, { actor: 'bb' }), doc => { doc.c = 1 })
      return {
        doc: Automerge.merge(Automerge.clone(pushed), other),
        base: Automerge.getHeads(base),
        pushed: Automerge.getHeads(pushed),
        other: Automerge.getHeads(other),
      }
    }

    it('takes the snapshot\'s heads for an item with none', async () => {
      const state = createState()
      const { doc, other } = histories()

      await state.recordMerged([{ itemId: ITEM_1, version: 1, heads: other, doc }])

      expect(state.getServerHeads(ITEM_1)).toEqual(other)
    })

    it('never moves them back to a snapshot they are already past', async () => {
      const state = createState()
      const { doc, base, pushed } = histories()
      state.setServerHeads(ITEM_1, pushed)

      await state.recordMerged([{ itemId: ITEM_1, version: 1, heads: base, doc }])

      expect(state.getServerHeads(ITEM_1)).toEqual(pushed)
    })

    it('moves them to a snapshot past them', async () => {
      const state = createState()
      const { doc, base, pushed } = histories()
      state.setServerHeads(ITEM_1, base)

      await state.recordMerged([{ itemId: ITEM_1, version: 1, heads: pushed, doc }])

      expect(state.getServerHeads(ITEM_1)).toEqual(pushed)
    })

    it('takes the frontier of both when they have diverged, so a push sends nothing either holds', async () => {
      const state = createState()
      const { doc, pushed, other } = histories()
      state.setServerHeads(ITEM_1, pushed)

      await state.recordMerged([{ itemId: ITEM_1, version: 1, heads: other, doc }])

      expect(state.getServerHeads(ITEM_1).sort()).toEqual([...pushed, ...other].sort())
      expect(state.isCovered(ITEM_1, doc)).toBe(true)
    })

    it('keeps its heads when there is no loaded doc to compare them in', async () => {
      const state = createState()
      const { base, pushed } = histories()
      state.setServerHeads(ITEM_1, pushed)

      await state.recordMerged([{ itemId: ITEM_1, version: 1, heads: base }])

      expect(state.getServerHeads(ITEM_1)).toEqual(pushed)
    })
  })

  describe('saving', () => {
    it('saves after the debounce, and within the max wait while changes keep coming', async () => {
      vi.useFakeTimers()
      try {
        const state = createState()
        // Fake timers would hold up fake-indexeddb's transactions
        const update = vi.spyOn(db, 'update').mockResolvedValue(undefined)
        for (let elapsed = 0; elapsed < SYNC_TIMEOUTS.itemSyncSaveMaxWait; elapsed += SYNC_TIMEOUTS.itemSyncSave / 2) {
          state.markDirty(ITEM_1)
          await vi.advanceTimersByTimeAsync(SYNC_TIMEOUTS.itemSyncSave / 2)
        }
        expect(update).toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('saves at once when a pending save is flushed', async () => {
      const state = createState()
      state.markDirty(ITEM_1)

      state.flushPendingSave()
      await vi.waitFor(async () => expect(await stored()).toEqual([{ itemId: ITEM_1, dirty: true }]))
    })

    it('throws a failure, keeping the fields unsaved for the next save', async () => {
      const state = createState()
      const quota = new DOMException('Quota exceeded', 'QuotaExceededError')
      vi.spyOn(db, 'update').mockRejectedValueOnce(quota)
      state.setServerHeads(ITEM_1, ['a'])

      await expect(state.save()).rejects.toBe(quota)
      state.markDirty(ITEM_1)
      await state.save()

      expect(await stored()).toEqual([{ itemId: ITEM_1, serverHeads: ['a'], dirty: true }])
    })

    it('saves fields a failed save left unsaved when flushed, though no save is pending', async () => {
      const state = createState()
      vi.spyOn(db, 'update').mockRejectedValueOnce(new Error('IndexedDB write failed'))
      state.markDirty(ITEM_1)
      await expect(state.save()).rejects.toThrow('IndexedDB write failed')

      state.flushPendingSave()

      await vi.waitFor(async () => expect(await stored()).toEqual([{ itemId: ITEM_1, dirty: true }]))
    })

    it('saves on shutdown, unless local data is being cleared', async () => {
      const clearing = createState()
      clearing.setServerHeads(ITEM_1, ['a'])
      await clearing.shutdown({ clearLocalData: true })
      expect(await stored()).toEqual([])

      const stopping = createState()
      stopping.setServerHeads(ITEM_1, ['a'])
      await stopping.shutdown()
      expect(await stored()).toEqual([{ itemId: ITEM_1, serverHeads: ['a'] }])
    })

    it('ignores changes once it has stopped', async () => {
      const state = createState()
      await state.shutdown()
      const update = vi.spyOn(db, 'update')

      state.markDirty(ITEM_1)
      state.setServerHeads(ITEM_1, ['a'])
      await state.save()

      expect(update).not.toHaveBeenCalled()
    })
  })

  describe('across tabs, a save writes only the fields this tab changed', () => {
    it('keeps another item\'s record', async () => {
      await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_1, serverHeads: ['from another tab'] })
      const state = createState()

      state.setServerHeads(ITEM_2, ['mine'])
      await state.save()

      expect(await stored()).toEqual([
        { itemId: ITEM_1, serverHeads: ['from another tab'] },
        { itemId: ITEM_2, serverHeads: ['mine'] },
      ])
    })

    it('keeps the active tab\'s newer heads when a tab with stale ones marks the item dirty', async () => {
      await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_1, serverHeads: ['old'] })
      const activeTab = createState()
      const staleTab = createState()
      await Promise.all([activeTab.load(), staleTab.load()])

      activeTab.setServerHeads(ITEM_1, ['new'])
      activeTab.markDirty(ITEM_1)
      await activeTab.save()
      staleTab.markDirty(ITEM_1)
      await staleTab.save()

      expect(staleTab.getServerHeads(ITEM_1)).toEqual(['old'])
      expect(await storedRecord(ITEM_1)).toEqual({ itemId: ITEM_1, serverHeads: ['new'], dirty: true })
    })

    it('keeps the new active tab\'s fields when a displaced tab saves after it loaded', async () => {
      const oldTab = createState()
      const newTab = createState()
      oldTab.setServerHeads(ITEM_1, ['from the old tab'])
      oldTab.markDirty(ITEM_1)
      await oldTab.save()
      newTab.queueFlagged(await newTab.load())

      // The new active tab uploads the item's snapshot, and then the old one saves a late change
      newTab.clearDirty(ITEM_1)
      newTab.raiseBaseVersion(ITEM_1, 4)
      newTab.setServerHeads(ITEM_1, ['from the new tab'])
      await newTab.save()
      oldTab.raiseBaseVersion(ITEM_1, 2)
      await oldTab.save()

      expect(await storedRecord(ITEM_1)).toEqual({ itemId: ITEM_1, serverHeads: ['from the new tab'], baseVersion: 4 })
    })

    it('keeps the rest of the item\'s record', async () => {
      await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_1, baseVersion: 4, dirty: true, pulledAt: 10 })
      const state = createState()

      state.setServerHeads(ITEM_1, ['a'])
      await state.save()

      expect(await stored()).toEqual([{ itemId: ITEM_1, baseVersion: 4, dirty: true, pulledAt: 10, serverHeads: ['a'] }])
    })

    it('clears a flag only when this tab cleared it', async () => {
      await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_1, dirty: true }, { itemId: ITEM_2, dirty: true })
      const state = createState()
      state.queueFlagged(await state.load())

      state.clearDirty(ITEM_1)
      state.setServerHeads(ITEM_2, ['a'])
      await state.save()

      expect(await stored()).toEqual([{ itemId: ITEM_1 }, { itemId: ITEM_2, dirty: true, serverHeads: ['a'] }])
    })
  })

  describe('load', () => {
    it('refuses to load once this tab has changed the records', async () => {
      const state = createState()
      state.setServerHeads(ITEM_1, ['mine'])

      await expect(state.load()).rejects.toThrow('must load before anything changes them')
    })

    it('takes the stored values of fields this tab has saved', async () => {
      const state = createState()
      state.setServerHeads(ITEM_1, ['mine'])
      await state.save()
      await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_1, serverHeads: ['from the active tab'] })

      await state.load()

      expect(state.getServerHeads(ITEM_1)).toEqual(['from the active tab'])
    })

    it('lists items flagged dirty', async () => {
      await db.put(
        SYNC_LOG_STORES.items,
        { itemId: ITEM_1, dirty: true },
        { itemId: ITEM_2, dirty: true },
        { itemId: 'item-3' as ItemId, baseVersion: 2 },
      )
      const state = createState()

      await state.load()

      expect(state.listFlagged()).toEqual([ITEM_1, ITEM_2])
    })
  })

  describe('dirty items', () => {
    it('ticks each marking, so a stale tick leaves the item dirty', async () => {
      const state = createState()
      state.markDirty(ITEM_1)
      const firstTick = state.getDirtyTick(ITEM_1)!
      state.markDirty(ITEM_2)
      state.markDirty(ITEM_1)

      expect(state.getDirtyTick(ITEM_1)).toBeGreaterThan(firstTick)
      expect(state.clearDirty(ITEM_1, firstTick)).toBe(false)
      expect(state.listDirty()).toEqual([ITEM_1, ITEM_2])

      expect(state.clearDirty(ITEM_1, state.getDirtyTick(ITEM_1))).toBe(true)
      await state.save()

      expect(state.isDirty(ITEM_1)).toBe(false)
      expect(state.dirtyCount).toBe(1)
      expect(await stored()).toEqual([{ itemId: ITEM_1 }, { itemId: ITEM_2, dirty: true }])
    })

    it('clears without a tick whatever the tick, and only an item it queued', async () => {
      await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_2, dirty: true })
      const state = createState()
      await state.load()
      state.markDirty(ITEM_1)

      expect(state.clearDirty(ITEM_1)).toBe(true)
      // Flagged by an earlier session, but not queued in this one
      expect(state.clearDirty(ITEM_2)).toBe(false)
      expect(state.listFlagged()).toEqual([ITEM_2])
    })

    it('keeps the queue over a load, which replaces the records', async () => {
      const state = createState()
      state.markDirty(ITEM_1)
      const tick = state.getDirtyTick(ITEM_1)
      await state.save()
      await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_1, baseVersion: 3 })

      await state.load()

      expect(state.getDirtyTick(ITEM_1)).toBe(tick)
      expect(await stored()).toEqual([{ itemId: ITEM_1, baseVersion: 3 }])
    })

    it('never saves a tick', async () => {
      const state = createState()
      state.markDirty(ITEM_1)

      await state.save()

      expect(await stored()).toEqual([{ itemId: ITEM_1, dirty: true }])
    })

    it('loads the flagged items it has not queued and queues them once', async () => {
      await db.put(
        SYNC_LOG_STORES.items,
        { itemId: ITEM_1, dirty: true },
        { itemId: ITEM_2, dirty: true },
        { itemId: 'item-3' as ItemId, dirty: true },
        { itemId: 'item-4' as ItemId, baseVersion: 2 },
      )
      const state = createState()
      const flagged = await state.load()
      const update = vi.spyOn(db, 'update')

      expect(flagged).toEqual([ITEM_1, ITEM_2, 'item-3'])
      expect(state.queueFlagged([ITEM_1, ITEM_2, 'item-4' as ItemId])).toBe(2)
      expect(state.queueFlagged(flagged)).toBe(1)
      await state.save()
      expect(await state.load()).toEqual([])

      expect(state.listDirty()).toEqual([ITEM_1, ITEM_2, 'item-3'])
      // Every queued item already had its flag, so the save writes nothing
      expect(update).not.toHaveBeenCalled()
    })

    it('forgets the queue once stopped', async () => {
      const state = createState()
      state.markDirty(ITEM_1)

      await state.shutdown({ clearLocalData: true })
      state.markDirty(ITEM_2)

      expect(state.dirtyCount).toBe(0)
    })
  })

  describe('base versions (sync rule 8)', () => {
    it('never lowers a base version in memory', () => {
      const state = createState()

      state.raiseBaseVersion(ITEM_1, 5)
      state.raiseBaseVersion(ITEM_1, 3)

      expect(state.getBaseVersion(ITEM_1)).toBe(5)
    })

    it('keeps the higher of this tab\'s and the stored one on save', async () => {
      const state = createState()
      state.raiseBaseVersion(ITEM_1, 5)
      await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_1, baseVersion: 7 })

      await state.save()

      expect(await storedRecord(ITEM_1)).toEqual({ itemId: ITEM_1, baseVersion: 7 })
    })

    it('forgets a base version, stored or not yet saved, and keeps the rest of the record', async () => {
      await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_1, baseVersion: 3, serverHeads: ['a'] })
      const state = createState()
      await state.load()
      state.raiseBaseVersion(ITEM_1, 5)

      await state.resetBaseVersion(ITEM_1)
      expect(state.getBaseVersion(ITEM_1)).toBe(0)
      await state.save()
      expect(await storedRecord(ITEM_1)).toEqual({ itemId: ITEM_1, serverHeads: ['a'], awaitingSnapshot: expect.any(Number) })

      await state.recordMerged([{ itemId: ITEM_1, version: 1 }])
      expect(await storedRecord(ITEM_1)).toEqual({ itemId: ITEM_1, serverHeads: ['a'], baseVersion: 1 })
    })

    it('keeps a base version it can\'t forget in storage', async () => {
      const state = createState()
      state.raiseBaseVersion(ITEM_1, 5)
      vi.spyOn(db, 'update').mockRejectedValueOnce(new Error('quota'))

      await expect(state.resetBaseVersion(ITEM_1)).rejects.toThrow('quota')

      expect(state.getBaseVersion(ITEM_1)).toBe(5)
      expect(state.isAwaitingSnapshot(ITEM_1)).toBe(false)
    })

    it('records base versions and saves them, logging a failure', async () => {
      const state = createState()
      vi.spyOn(db, 'update').mockRejectedValueOnce(new Error('quota'))

      await expect(state.recordMerged([{ itemId: ITEM_1, version: 3 }])).resolves.toBeUndefined()
      await state.recordMerged([{ itemId: ITEM_2, version: 4 }])

      expect(state.listBaseVersions()).toEqual(new Map([[ITEM_1, 3], [ITEM_2, 4]]))
      expect(await stored()).toEqual([{ itemId: ITEM_1, baseVersion: 3 }, { itemId: ITEM_2, baseVersion: 4 }])
    })
  })

  describe('recording merged snapshots', () => {
    /** An item that waits for the server's snapshot, with a pulled change no snapshot has confirmed */
    async function waitingItem() {
      const state = createState(() => 100)
      await state.resetBaseVersion(ITEM_1)
      state.recordPulledChange(ITEM_1)
      await state.save()
      return state
    }

    it('writes the heads, version, confirmed pull and end of the wait in one transaction', async () => {
      const state = await waitingItem()
      const update = vi.spyOn(db, 'update')

      await state.recordMerged([
        { itemId: ITEM_1, version: 3, heads: ['a'], isPullConfirmed: true },
        { itemId: ITEM_2, version: 1 },
      ])

      expect(update).toHaveBeenCalledTimes(1)
      expect(await stored()).toEqual([
        { itemId: ITEM_1, serverHeads: ['a'], baseVersion: 3 },
        { itemId: ITEM_2, baseVersion: 1 },
      ])
      expect(state.isAwaitingSnapshot(ITEM_1)).toBe(false)
      expect(state.listUnconfirmedPulls().size).toBe(0)
    })

    it('keeps a pull the snapshot doesn\'t confirm', async () => {
      const state = await waitingItem()

      await state.recordMerged([{ itemId: ITEM_1, version: 3 }])

      expect(await stored()).toEqual([{ itemId: ITEM_1, baseVersion: 3, pulledAt: 100 }])
    })

    it('changes nothing in storage and goes on waiting when the write fails', async () => {
      const state = await waitingItem()
      const before = await stored()
      vi.spyOn(db, 'update').mockRejectedValueOnce(new Error('quota'))

      await state.recordMerged([{ itemId: ITEM_1, version: 3, heads: ['a'] }])

      expect(await stored()).toEqual(before)
      expect(state.isAwaitingSnapshot(ITEM_1)).toBe(true)
      // The next save writes the rest, and only merging the snapshot again ends the wait
      await state.save()
      expect(await storedRecord(ITEM_1)).toMatchObject({ baseVersion: 3, serverHeads: ['a'], awaitingSnapshot: expect.any(Number) })
      await state.recordMerged([{ itemId: ITEM_1, version: 3, heads: ['a'] }])
      expect(await storedRecord(ITEM_1)).not.toHaveProperty('awaitingSnapshot')
    })
  })

  describe('items awaiting the server\'s snapshot', () => {
    async function awaiting() {
      const state = createState()
      await state.resetBaseVersion(ITEM_1)
      return state
    }

    it('are marked though nothing was known of them, and in a later session', async () => {
      await awaiting()
      const later = createState()
      await later.load()

      expect(later.isAwaitingSnapshot(ITEM_1)).toBe(true)
      expect(later.listAwaitingSnapshot()).toEqual([ITEM_1])
    })

    it('keep their base versions and local copies when a manifest sync marks them', async () => {
      const state = createState()
      await state.recordMerged([{ itemId: ITEM_1, version: 3 }])

      await state.awaitSnapshots([ITEM_1, ITEM_2])

      expect(state.listAwaitingSnapshot()).toEqual([ITEM_1, ITEM_2])
      expect(await stored()).toEqual([
        { itemId: ITEM_1, baseVersion: 3, awaitingSnapshot: expect.any(Number) },
        { itemId: ITEM_2, awaitingSnapshot: expect.any(Number) },
      ])
    })

    it('wait in this session though the marks can\'t be stored', async () => {
      const state = createState()
      vi.spyOn(db, 'update').mockRejectedValueOnce(new Error('quota'))

      await expect(state.awaitSnapshots([ITEM_1])).rejects.toThrow('quota')

      expect(state.isAwaitingSnapshot(ITEM_1)).toBe(true)
    })

    it('go on waiting when this device uploads a snapshot or saves the record', async () => {
      const state = await awaiting()
      state.raiseBaseVersion(ITEM_1, 3)
      state.markDirty(ITEM_1)
      await state.save()

      expect(state.isAwaitingSnapshot(ITEM_1)).toBe(true)
      expect(await storedRecord(ITEM_1)).toMatchObject({ baseVersion: 3, dirty: true, awaitingSnapshot: expect.any(Number) })
    })

    it('stop once a snapshot has merged, still queued if they were', async () => {
      const state = await awaiting()
      await state.resetBaseVersion(ITEM_2)
      state.markDirty(ITEM_1)

      await state.recordMerged([{ itemId: ITEM_1, version: 3 }, { itemId: ITEM_2, version: 1 }])

      expect(state.listAwaitingSnapshot()).toEqual([])
      expect(state.listDirty()).toEqual([ITEM_1])
      expect(await storedRecord(ITEM_2)).toEqual({ itemId: ITEM_2, baseVersion: 1 })
    })

    it('go on waiting when that can\'t be stored', async () => {
      const state = await awaiting()
      vi.spyOn(db, 'update').mockRejectedValueOnce(new Error('quota'))

      await state.stopAwaitingSnapshots([ITEM_1])
      expect(state.isAwaitingSnapshot(ITEM_1)).toBe(true)

      await state.stopAwaitingSnapshots([ITEM_1])
      expect(state.isAwaitingSnapshot(ITEM_1)).toBe(false)
    })

    it('end in the same write as the dirty flag when this device\'s snapshot is to replace the server\'s', async () => {
      const state = await awaiting()
      const update = vi.spyOn(db, 'update')

      await state.replaceServerSnapshot(ITEM_1)

      expect(update).toHaveBeenCalledTimes(1)
      expect(state.isAwaitingSnapshot(ITEM_1)).toBe(false)
      expect(state.isDirty(ITEM_1)).toBe(true)
      const stored = await storedRecord(ITEM_1)
      expect(stored).toMatchObject({ dirty: true })
      expect(stored).not.toHaveProperty('awaitingSnapshot')
    })

    it('reject a replacement that can\'t be stored, such as after shutdown', async () => {
      const state = await awaiting()
      vi.spyOn(db, 'update').mockRejectedValueOnce(new Error('quota'))

      await expect(state.replaceServerSnapshot(ITEM_1)).rejects.toThrow('quota')
      expect(state.isAwaitingSnapshot(ITEM_1)).toBe(true)

      await state.shutdown()
      await expect(state.replaceServerSnapshot(ITEM_1)).rejects.toThrow('shut down')
    })

    it('keep a mark a newer session has set since', async () => {
      const frozen = await awaiting()
      const newer = createState()
      await newer.load()
      await newer.resetBaseVersion(ITEM_1)

      await frozen.recordMerged([{ itemId: ITEM_1, version: 3 }])

      const later = createState()
      await later.load()
      expect(later.isAwaitingSnapshot(ITEM_1)).toBe(true)
    })

    it('are none in records from builds before the mark existed', async () => {
      await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_1, serverHeads: ['a'], baseVersion: 2, dirty: true })
      const state = createState()
      await state.load()

      expect(state.listAwaitingSnapshot()).toEqual([])
    })
  })

  describe('server versions this device hasn\'t merged', () => {
    it('hold the item until that version, or a newer one, has merged', async () => {
      const state = createState()
      state.raiseBaseVersion(ITEM_1, 2)

      expect(state.noteServerVersion(ITEM_1, 2)).toBe(false)
      expect(state.noteServerVersion(ITEM_1, 4)).toBe(true)
      expect(state.noteServerVersion(ITEM_1, 3)).toBe(true)
      expect(state.isHeld(ITEM_1)).toBe(true)
      expect(state.isAwaitingSnapshot(ITEM_1)).toBe(false)

      await state.recordMerged([{ itemId: ITEM_1, version: 3 }])
      expect(state.isHeld(ITEM_1)).toBe(true)
      await state.recordMerged([{ itemId: ITEM_1, version: 4 }])
      expect(state.isHeld(ITEM_1)).toBe(false)
    })

    it('are kept for the session only', async () => {
      const state = createState()
      state.raiseBaseVersion(ITEM_1, 2)
      state.noteServerVersion(ITEM_1, 4)
      await state.save()

      const later = createState()
      await later.load()

      expect(later.isHeld(ITEM_1)).toBe(false)
      expect(await storedRecord(ITEM_1)).toEqual({ itemId: ITEM_1, baseVersion: 2 })
    })

    it('may be replaced if they won\'t decrypt, without counting as merged', () => {
      const state = createState()
      state.raiseBaseVersion(ITEM_1, 2)
      state.noteServerVersion(ITEM_1, 4)

      state.allowReplacing(ITEM_1, 4)

      expect(state.isHeld(ITEM_1)).toBe(false)
      expect(state.getReplaceableVersion(ITEM_1)).toBe(4)
      expect(state.getBaseVersion(ITEM_1)).toBe(2)
      expect(state.noteServerVersion(ITEM_1, 5)).toBe(true)
    })

    it('may no longer be replaced once the local copy is discarded', async () => {
      const state = createState()
      state.allowReplacing(ITEM_1, 4)

      await state.resetBaseVersion(ITEM_1)

      expect(state.isHeld(ITEM_1)).toBe(true)
      expect(state.getReplaceableVersion(ITEM_1)).toBe(0)
    })

    it('count as merged once the user chooses to replace them, in the same write as the dirty flag', async () => {
      const state = createState()
      state.noteServerVersion(ITEM_1, 3)
      const update = vi.spyOn(db, 'update')

      await state.replaceServerSnapshot(ITEM_1, 4)

      expect(update).toHaveBeenCalledTimes(1)
      expect(state.isHeld(ITEM_1)).toBe(false)
      expect(await storedRecord(ITEM_1)).toEqual({ itemId: ITEM_1, baseVersion: 4, dirty: true })
    })

    it('stay unmerged when that choice can\'t be stored', async () => {
      const state = createState()
      state.raiseBaseVersion(ITEM_1, 2)
      state.noteServerVersion(ITEM_1, 4)
      vi.spyOn(db, 'update').mockRejectedValueOnce(new Error('quota'))

      await expect(state.replaceServerSnapshot(ITEM_1)).rejects.toThrow('quota')

      expect(state.isHeld(ITEM_1)).toBe(true)
      expect(state.getBaseVersion(ITEM_1)).toBe(2)
      await state.save()
      expect(await storedRecord(ITEM_1)).toMatchObject({ baseVersion: 2 })
    })

    it('count as merged when first learnt of after the user chose to replace an unknown one', async () => {
      const state = createState()
      await state.resetBaseVersion(ITEM_1)
      await state.replaceServerSnapshot(ITEM_1)

      expect(state.noteServerVersion(ITEM_1, 4)).toBe(false)
      expect(state.getBaseVersion(ITEM_1)).toBe(4)
      expect(state.noteServerVersion(ITEM_1, 5)).toBe(true)
    })
  })

  describe('unconfirmed pulls (S2)', () => {
    it('keeps when an item first gained pulled changes, which the next save stores', async () => {
      const now = vi.fn().mockReturnValueOnce(100).mockReturnValueOnce(200)
      const state = createState(now)

      state.recordPulledChange(ITEM_1)
      await state.save()
      expect(await storedRecord(ITEM_1)).toEqual({ itemId: ITEM_1, pulledAt: 100 })
      state.recordPulledChange(ITEM_1)
      await state.save()

      expect(state.listUnconfirmedPulls()).toEqual(new Map([[ITEM_1, 100]]))
      expect(await storedRecord(ITEM_1)).toEqual({ itemId: ITEM_1, pulledAt: 100 })
    })

    it('keeps the earlier time another tab stored', async () => {
      const state = createState(() => 200)
      await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_1, pulledAt: 100 })

      state.recordPulledChange(ITEM_1)
      await state.save()

      expect(await storedRecord(ITEM_1)).toEqual({ itemId: ITEM_1, pulledAt: 100 })
    })

    it('keeps the record unsaved when a save fails, for the next save', async () => {
      const state = createState(() => 100)
      vi.spyOn(db, 'update').mockRejectedValueOnce(new Error('IndexedDB write failed'))
      state.recordPulledChange(ITEM_1)

      await expect(state.save()).rejects.toThrow('IndexedDB write failed')
      expect(state.hasUnsaved(ITEM_1, 'pulledAt')).toBe(true)
      await state.save()

      expect(await storedRecord(ITEM_1)).toEqual({ itemId: ITEM_1, pulledAt: 100 })
    })

    it('forgets items a snapshot has confirmed', async () => {
      const state = createState()
      state.recordPulledChange(ITEM_1)
      await state.save()

      await state.confirmPulledChanges([ITEM_1])

      expect(state.listUnconfirmedPulls().size).toBe(0)
      expect(await stored()).toEqual([{ itemId: ITEM_1 }])
    })

    it('survive a reload', async () => {
      const state = createState(() => 100)
      state.recordPulledChange(ITEM_1)
      await state.save()

      const reloaded = createState()
      await reloaded.load()

      expect(reloaded.listUnconfirmedPulls()).toEqual(new Map([[ITEM_1, 100]]))
    })
  })

  describe('snapshot coverage (S1, log before snapshot)', () => {
    const base = () => Automerge.change(Automerge.init<{ title?: string }>(), d => { d.title = 'base' })

    it('covers a doc at its server heads', () => {
      const state = createState()
      const doc = base()
      state.setServerHeads(ITEM_1, Automerge.getHeads(doc))

      expect(state.isCovered(ITEM_1, doc)).toBe(true)
    })

    it('defers a doc with changes after its server heads', () => {
      const state = createState()
      const doc = base()
      state.setServerHeads(ITEM_1, Automerge.getHeads(doc))

      const edited = Automerge.change(doc, d => { d.title = 'edited' })

      expect(state.isCovered(ITEM_1, edited)).toBe(false)
    })

    it('defers a doc with no known server heads, which is all unpushed', () => {
      expect(createState().isCovered(ITEM_1, base())).toBe(false)
    })
  })

  describe('pending marks', () => {
    it('writes a mark through at once, and a save never touches it', async () => {
      let now = 1_000
      const state = createState(() => now)

      await state.markPending([ITEM_1])
      expect(state.isPending(ITEM_1)).toBe(true)
      expect((await storedRecord(ITEM_1))?.pending).toEqual({ tick: state.getPendingTick(ITEM_1), createdAt: 1_000 })

      state.raiseBaseVersion(ITEM_1, 3)
      await db.update<ItemSyncRecord>(SYNC_LOG_STORES.items, [ITEM_1], current => current && {
        ...current,
        pending: { tick: 99, createdAt: 500 },
      })
      await state.save()
      expect(await storedRecord(ITEM_1)).toEqual({ itemId: ITEM_1, baseVersion: 3, pending: { tick: 99, createdAt: 500 } })

      now = 5_000
      await state.markPending([ITEM_1])
      const renewed = await storedRecord(ITEM_1)
      // The stored mark's age wins, as a frozen session's would
      expect(renewed?.pending?.createdAt).toBe(500)
      expect(renewed?.pending?.tick).not.toBe(99)
      expect(state.listPendingMarks().get(ITEM_1)).toEqual(renewed?.pending)
    })

    it('clears a mark only while its tick is still the one given', async () => {
      const state = createState()
      await state.markPending([ITEM_1])
      const tick = state.getPendingTick(ITEM_1)!
      await state.markPending([ITEM_1])

      await state.clearPending(ITEM_1, tick)
      expect(state.listPending()).toEqual([ITEM_1])
      expect((await storedRecord(ITEM_1))?.pending).toBeDefined()

      await state.clearPending(ITEM_1, state.getPendingTick(ITEM_1)!)
      expect(state.isPending(ITEM_1)).toBe(false)
      expect(await storedRecord(ITEM_1)).toEqual({ itemId: ITEM_1 })
    })

    it("keeps a frozen session's newer mark when clearing this session's", async () => {
      const state = createState()
      await state.markPending([ITEM_1])
      const tick = state.getPendingTick(ITEM_1)!
      await createState().markPending([ITEM_1])

      await state.clearPending(ITEM_1, tick)

      expect(state.isPending(ITEM_1)).toBe(false)
      expect((await storedRecord(ITEM_1))?.pending?.tick).not.toBe(tick)
    })

    it('records why a push skipped an item, writing only when the reason changes', async () => {
      const state = createState()
      await state.recordPendingBlocked(ITEM_1, 'unloadable')
      expect(await storedRecord(ITEM_1)).toBeUndefined()

      await state.markPending([ITEM_1])
      const update = vi.spyOn(db, 'update')
      await state.recordPendingBlocked(ITEM_1, 'unloadable')
      await state.recordPendingBlocked(ITEM_1, 'unloadable')

      expect(update).toHaveBeenCalledTimes(1)
      expect((await storedRecord(ITEM_1))?.pending?.blocked).toBe('unloadable')
      // A new mark keeps the reason until a push records another
      await state.markPending([ITEM_1])
      expect(state.listPendingMarks().get(ITEM_1)?.blocked).toBe('unloadable')
    })

    it('loads the stored marks', async () => {
      await db.put(SYNC_LOG_STORES.items, { itemId: ITEM_1, pending: { tick: 1, createdAt: 100 } })
      const state = createState()

      await state.load()

      expect(state.listPending()).toEqual([ITEM_1])
      expect(state.getPendingTick(ITEM_1)).toBe(1)
    })

    it('refuses to load once an item is marked, even by a mark that failed to store', async () => {
      const state = createState()
      vi.spyOn(db, 'update').mockRejectedValueOnce(new Error('disk full'))
      await expect(state.markPending([ITEM_1])).rejects.toThrow('disk full')

      await expect(state.load()).rejects.toThrow('must load before anything changes them')
    })

    it('refuses a load that an item was marked during', async () => {
      const state = createState()
      const { promise, resolve } = Promise.withResolvers<void>()
      const getAll = db.getAll.bind(db)
      vi.spyOn(db, 'getAll').mockImplementationOnce(async (...args: Parameters<typeof db.getAll>) => {
        await promise
        return getAll(...args)
      })

      const load = state.load()
      await state.markPending([ITEM_1])
      resolve()

      await expect(load).rejects.toThrow('must load before anything changes them')
    })

    it('stores a mark after the session has stopped, but keeps none in memory', async () => {
      const state = createState()
      await state.shutdown()

      await state.markPending([ITEM_1])

      expect(state.isPending(ITEM_1)).toBe(false)
      expect((await storedRecord(ITEM_1))?.pending).toBeDefined()
    })
  })
})
