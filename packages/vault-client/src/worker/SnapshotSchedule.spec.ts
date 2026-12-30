import { SnapshotSchedule } from './SnapshotSchedule'
import { ItemSyncState } from './ItemSyncState'
import { createMemoryItemRecords } from './__test__/testUtils'
import type { ItemId } from '@vault/shared'
import { SyncSessionState } from './SyncSessionState'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'

const ITEM_1 = 'item-1' as ItemId
const ITEM_2 = 'item-2' as ItemId

describe('SnapshotSchedule', () => {
  let schedule: SnapshotSchedule
  let state: ItemSyncState
  let session: SyncSessionState

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    session = new SyncSessionState()
    state = new ItemSyncState({ db: createMemoryItemRecords().db, session })
    schedule = new SnapshotSchedule({ state, session })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('requests nothing for an item an acknowledged push made dirty, however long it waits', () => {
    state.markDirty(ITEM_1)
    vi.setSystemTime(SYNC_TIMEOUTS.manifestSyncInterval)

    expect(schedule.isDue()).toBe(false)
    expect(schedule.takeRequest()).toBe(false)
  })

  it('queues each marked item with a new tick, and requests their upload', () => {
    schedule.markItemDirty(ITEM_1)
    schedule.markItemDirty(ITEM_2)
    schedule.markItemDirty(ITEM_1)

    expect(state.getDirtyTick(ITEM_1)).toBe(3)
    expect(state.getDirtyTick(ITEM_2)).toBe(2)
    expect(schedule.isDue()).toBe(true)
  })

  it('serves a request once, however often it was made', () => {
    schedule.requestNow()
    schedule.requestNow()

    expect(schedule.takeRequest()).toBe(true)
    expect(schedule.isDue()).toBe(false)
    expect(schedule.takeRequest()).toBe(false)
  })

  it('takes a request with nothing dirty, so it doesn\'t upload a later edit at once', () => {
    schedule.requestNow()
    schedule.takeRequest()

    state.markDirty(ITEM_1)

    expect(schedule.takeRequest()).toBe(false)
  })

  it('keeps a request made while an upload runs for the next snapshot phase', () => {
    schedule.requestNow()
    schedule.takeRequest()
    schedule.markItemDirty(ITEM_1)

    expect(schedule.takeRequest()).toBe(true)
  })

  describe('during a quota deferral', () => {
    it.each(['before', 'after'])('keeps a request made %s it began until it ends', order => {
      if (order === 'before') schedule.requestNow()
      session.outboundQuota.defer()
      if (order === 'after') schedule.requestNow()

      vi.setSystemTime(SYNC_TIMEOUTS.outboundQuotaRetry - 1)
      expect(schedule.isDue()).toBe(false)
      expect(schedule.takeRequest()).toBe(false)

      vi.setSystemTime(SYNC_TIMEOUTS.outboundQuotaRetry)
      expect(schedule.takeRequest()).toBe(true)
    })

    it('serves the request at once if the deferral is lifted', () => {
      schedule.requestNow()
      session.outboundQuota.defer()
      expect(schedule.takeRequest()).toBe(false)

      session.outboundQuota.lift()

      expect(schedule.takeRequest()).toBe(true)
    })
  })

  describe('deleteDirtyItem', () => {
    it('takes only that item out of the queue', () => {
      schedule.markItemDirty(ITEM_1)
      schedule.markItemDirty(ITEM_2)

      schedule.deleteDirtyItem(ITEM_1)
      schedule.deleteDirtyItem('item-not-dirty' as ItemId)

      expect(state.listDirty()).toEqual([ITEM_2])
      expect(schedule.isDue()).toBe(true)
    })
  })

  it('ignores marks once the session has shut down', () => {
    session.markShutdown()

    schedule.markItemDirty(ITEM_1)

    expect(state.dirtyCount).toBe(0)
    expect(schedule.isDue()).toBe(false)
  })
})
