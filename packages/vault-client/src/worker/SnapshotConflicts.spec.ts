import * as Automerge from '@automerge/automerge/slim'
import type { ItemId } from '@vault/shared'
import type { Keyring } from '../keys/Keyring'
import { createAccountKeys } from './__test__/syncLogHarness'
import { SnapshotConflicts, type SnapshotConflictsDeps } from './SnapshotConflicts'
import { encryptSnapshotHeads } from './snapshotHeads'

const ITEM = 'item-1' as ItemId

describe('SnapshotConflicts', () => {
  let keys: Keyring
  const doc = Automerge.change(Automerge.init<Record<string, number>>(), draft => { draft.a = 1 })
  const docHeads = Automerge.getHeads(doc)

  function setUp() {
    const docStore = {
      findHandle: vi.fn().mockResolvedValue({ isReady: () => true, doc: () => doc }),
      flushToStorage: vi.fn().mockResolvedValue(undefined),
      readLoadedDoc: vi.fn().mockReturnValue(doc),
    }
    const itemSyncState = {
      recordMerged: vi.fn().mockResolvedValue(undefined),
      noteServerVersion: vi.fn().mockReturnValue(true),
    }
    const reconciler = { fetchAtNextPoll: vi.fn() }
    const conflicts = new SnapshotConflicts({
      keys, docStore: docStore as unknown as SnapshotConflictsDeps['docStore'], itemSyncState, reconciler,
    })
    const settle = async (heads = docHeads, signal = new AbortController().signal) => (
      conflicts.settle([{ itemId: ITEM, version: 3, heads: await encryptSnapshotHeads(keys, ITEM, heads) }], 1, signal)
    )
    return { conflicts, docStore, itemSyncState, reconciler, settle }
  }

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    keys = await createAccountKeys()
  })

  it('records a version whose heads the doc has as merged, once the doc is stored', async () => {
    const { docStore, itemSyncState, reconciler, settle } = setUp()

    expect(await settle()).toEqual([ITEM])

    expect(itemSyncState.recordMerged).toHaveBeenCalledExactlyOnceWith([{ itemId: ITEM, version: 3, heads: docHeads, doc }])
    expect(docStore.flushToStorage).toHaveBeenCalledBefore(itemSyncState.recordMerged)
    expect(reconciler.fetchAtNextPoll).not.toHaveBeenCalled()
  })

  it('fetches a snapshot whose heads the doc lacks', async () => {
    const { itemSyncState, reconciler, settle } = setUp()

    expect(await settle(['f'.repeat(64)])).toEqual([])

    expect(itemSyncState.recordMerged).not.toHaveBeenCalled()
    expect(itemSyncState.noteServerVersion).toHaveBeenCalledWith(ITEM, 3)
    expect(reconciler.fetchAtNextPoll).toHaveBeenCalledWith(ITEM)
  })

  it('fetches a snapshot that has no heads, or whose heads won\'t decrypt', async () => {
    const { conflicts, reconciler } = setUp()
    const { signal } = new AbortController()

    expect(await conflicts.settle([{ itemId: ITEM, version: 3 }], 1, signal)).toEqual([])
    const heads = await encryptSnapshotHeads(await createAccountKeys(), ITEM, docHeads)
    expect(await conflicts.settle([{ itemId: ITEM, version: 4, heads }], 1, signal)).toEqual([])

    expect(reconciler.fetchAtNextPoll).toHaveBeenCalledTimes(2)
  })

  it('fetches the snapshot rather than count it as merged when the doc can\'t be stored', async () => {
    const { docStore, itemSyncState, reconciler, settle } = setUp()
    docStore.flushToStorage.mockRejectedValue(new Error('disk full'))

    expect(await settle()).toEqual([])

    expect(itemSyncState.recordMerged).not.toHaveBeenCalled()
    expect(reconciler.fetchAtNextPoll).toHaveBeenCalledWith(ITEM)
  })

  it('lets an item go up again, unfetched, when the user chose to replace that version', async () => {
    const { itemSyncState, reconciler, settle } = setUp()
    itemSyncState.noteServerVersion.mockReturnValue(false)

    expect(await settle(['f'.repeat(64)])).toEqual([ITEM])
    expect(reconciler.fetchAtNextPoll).not.toHaveBeenCalled()
  })

  it('notes nothing once aborted', async () => {
    const { itemSyncState, reconciler, settle } = setUp()

    await expect(settle(docHeads, AbortSignal.abort())).rejects.toThrow()

    expect(itemSyncState.noteServerVersion).not.toHaveBeenCalled()
    expect(reconciler.fetchAtNextPoll).not.toHaveBeenCalled()
  })
})
