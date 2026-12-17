import * as Automerge from '@automerge/automerge/slim'
import { MAX_INCREMENTAL_MESSAGE_BYTES, type ItemId } from '@vault/shared'
import type { Keyring } from '../keys/Keyring'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'
import { FakeVaultServer } from './__test__/FakeVaultServer'
import { createAccountKeys, Device, installLocalStorage } from './__test__/syncLogHarness'
import { toDocumentIdFromItemId } from './utils/automerge'

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  for (let offset = 0; offset < length; offset += 65536) {
    crypto.getRandomValues(bytes.subarray(offset, Math.min(offset + 65536, length)))
  }
  return bytes
}

/** The ways a fetch can fail for one item, which don't fail the poll */
const ITEM_FAILURES = ['refused', 'left out', 'deferred', 'undecryptable', 'missing key', 'unmergeable'] as const
type Failure = typeof ITEM_FAILURES[number] | 'unreachable'

/** The user's "Replace from server", and an indexed item found with no local data */
const RECOVERIES = ['replace', 'restoreMissing'] as const
type Recovery = typeof RECOVERIES[number]

/**
 * An item whose local copy is gone, whose snapshot can't be fetched, and which the log restores
 * without a change only that snapshot holds. A snapshot of what the log restored mustn't replace it.
 */
describe('holding a snapshot until the server\'s has merged', () => {
  let server: FakeVaultServer
  let keys: Keyring
  const devices: Device[] = []

  async function startDevice(name: string): Promise<Device> {
    const device = new Device(name, server, keys)
    devices.push(device)
    return device.start()
  }

  beforeEach(async () => {
    installLocalStorage()
    server = new FakeVaultServer()
    keys = await createAccountKeys()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.all(devices.splice(0).map(device => device.context.session.isShutdown ? null : device.stop()))
  })

  async function changeTooLargeForTheLog(device: Device, itemId: ItemId, key: string, bytes: Uint8Array): Promise<void> {
    await device.services.docStore.changeDocument(itemId, draft => { draft[key] = bytes })
    await device.services.changeOutbox.mark(itemId)
  }

  /** The item in the server's snapshot */
  async function readFromServer(itemId: ItemId): Promise<Record<string, unknown>> {
    return Automerge.load(await keys.decryptBytes(server.items.get(itemId)!.snapshot!, itemId))
  }

  /**
   * B, which never comes back, put a blob in the server's snapshot that the log can't carry. A hasn't
   * merged it, has an edit of its own in the log, and owes the server a snapshot.
   */
  async function itemWithServerOnlyChange() {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    const itemId = await a.create('item-1', { title: 'first' })
    await a.sync()
    await b.poll()
    const blob = randomBytes(MAX_INCREMENTAL_MESSAGE_BYTES + 1024)
    await changeTooLargeForTheLog(b, itemId, 'blob', blob)
    await b.sync()
    await b.stop()
    await a.edit(itemId, { title: 'second' })
    await a.poll()
    // An unreadable copy never loads, so A starts again with the doc not in memory
    await a.restart()
    expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)
    expect((await readFromServer(itemId)).blob).toEqual(blob)
    return { a, itemId, blob }
  }

  /** Makes A's snapshot fetches fail, returning a function that lets them through again */
  function failFetches(a: Device, failure: Failure): () => void {
    if (failure === 'unmergeable') {
      const spy = vi.spyOn(a.services.docStore, 'hydrateAutomergeDocumentBinary').mockRejectedValue(new Error('corrupt'))
      return () => spy.mockRestore()
    }
    const fetch = server.fetchSnapshotsByIds.bind(server)
    const spy = vi.spyOn(server, 'fetchSnapshotsByIds').mockImplementation(input => {
      if (failure === 'unreachable') throw new TypeError('Failed to fetch')
      if (failure === 'refused') {
        throw Object.assign(new Error('BAD_REQUEST'), { data: { code: 'BAD_REQUEST', httpStatus: 400 } })
      }
      if (failure === 'left out') return { success: true, items: [], deferred: [] }
      if (failure === 'deferred') return { success: true, items: [], deferred: input.itemIds as ItemId[] }
      const result = fetch(input)
      const items = result.items.map(item => {
        if (!('snapshot' in item) || !item.snapshot) return item
        const { snapshot } = item
        const { cipher } = snapshot
        return {
          ...item,
          snapshot: failure === 'missing key'
            ? { ...snapshot, kver: '9' }
            : { ...snapshot, cipher: `${cipher[0] === 'A' ? 'B' : 'A'}${cipher.slice(1)}` },
        }
      })
      return { ...result, items }
    })
    // Rather than wait out the time a key has to arrive in
    const waitForKey = vi.spyOn(keys, 'waitForKey').mockResolvedValue(false)
    return () => {
      spy.mockRestore()
      waitForKey.mockRestore()
    }
  }

  /** Replaces or restores the item, returning how the replacement went */
  async function recover(a: Device, itemId: ItemId, recovery: Recovery): Promise<string> {
    if (recovery === 'replace') {
      await a.services.recoveryManager.quarantine(itemId, 'localDecryption', { code: 'decryptionFailed' })
      return a.replaceFromServer(itemId).then(() => 'replaced', () => 'failed')
    }
    const documentId = toDocumentIdFromItemId(itemId)
    a.services.repoManager.repo.delete(documentId)
    await a.services.repoManager.storage.removeRange([documentId])
    await a.services.itemRecoveryService.restoreMissing(itemId)
    await a.poll()
    return 'restored'
  }

  /** Sync for as long as it takes to upload whatever A would */
  async function uploadAll(a: Device): Promise<void> {
    await a.uploadSnapshots()
    await a.manifestSync()
    await a.uploadSnapshots()
  }

  describe.each(RECOVERIES)('%s', recovery => {
    it.each([...ITEM_FAILURES, 'unreachable'] as const)(
      'keeps the server\'s snapshot while its fetch fails (%s), then merges it and uploads both',
      async failure => {
        const { a, itemId, blob } = await itemWithServerOnlyChange()
        const version = server.items.get(itemId)!.version
        const restoreFetches = failFetches(a, failure)

        expect(await recover(a, itemId, recovery)).toBe(recovery === 'replace' ? 'failed' : 'restored')
        await uploadAll(a)

        expect(server.items.get(itemId)!.version).toBe(version)
        // Restoring a missing item quarantines it only for a snapshot that can't be used
        const isQuarantined = recovery === 'replace' || ['undecryptable', 'unmergeable'].includes(failure)
        expect(await a.quarantined()).toEqual(isQuarantined ? [itemId] : [])

        restoreFetches()
        await a.services.itemRecoveryService.retryRecoveryItem(itemId)
        await uploadAll(a)
        expect(await a.read(itemId)).toMatchObject({ title: 'second', blob })
        expect(await readFromServer(itemId)).toMatchObject({ title: 'second', blob })
        expect(await a.quarantined()).toEqual([])
      },
    )

    it('holds the item through a restart and a new edit, which still reaches the log', async () => {
      const { a, itemId, blob } = await itemWithServerOnlyChange()
      const version = server.items.get(itemId)!.version
      const restoreFetches = failFetches(a, 'left out')
      await recover(a, itemId, recovery)

      await a.crash()
      await a.start()
      const head = server.head
      await a.edit(itemId, { title: 'third' })
      await a.poll()
      expect(server.head).toBe(head + 1)
      expect(await a.pending()).toEqual([])
      await uploadAll(a)
      expect(server.items.get(itemId)!.version).toBe(version)
      expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)

      restoreFetches()
      await a.manifestSync()
      await a.uploadSnapshots()
      expect(await readFromServer(itemId)).toMatchObject({ title: 'third', blob })
    })

    it('uploads an item the server has no snapshot of, once a manifest shows that', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'only in the log' })
      await a.poll()
      await a.restart()

      await recover(a, itemId, recovery)
      await a.manifestSync()
      await a.uploadSnapshots()

      expect(await a.quarantined()).toEqual([])
      expect((await readFromServer(itemId)).title).toBe('only in the log')
    })

    it('uploads the delete of a held item, and stops holding it', async () => {
      const { a, itemId } = await itemWithServerOnlyChange()
      failFetches(a, 'left out')
      await recover(a, itemId, recovery)

      await a.edit(itemId, { deleted: true })
      await a.poll()
      await a.uploadSnapshots()
      expect(server.items.get(itemId)!.deleted).toBe(true)
      await a.manifestSync()

      expect(await a.liveIds()).toEqual([])
      expect(a.services.itemSyncState.listAwaitingSnapshot()).toEqual([])
    })
  })

  /** An item A replaced while its fetch fails, so that its snapshot is held */
  async function heldItem(failure: Failure = 'left out') {
    const setup = await itemWithServerOnlyChange()
    const restoreFetches = failFetches(setup.a, failure)
    expect(await recover(setup.a, setup.itemId, 'replace')).toBe('failed')
    return { ...setup, restoreFetches, version: server.items.get(setup.itemId)!.version }
  }

  describe('while a row of the item isn\'t visible yet', () => {
    /** As `itemWithServerOnlyChange`, with the first of two edits in the log hidden, so a page ends before both */
    async function itemWithHiddenEdit() {
      const setup = await itemWithServerOnlyChange()
      await setup.a.edit(setup.itemId, { title: 'third' })
      await setup.a.poll()
      await setup.a.restart()
      server.hiddenSeqs.add(server.head - 1)
      return setup
    }

    it('holds the item through the truncated page and the rows after it, until the snapshot merges', async () => {
      const { a, itemId, blob } = await itemWithHiddenEdit()
      const version = server.items.get(itemId)!.version
      const restoreFetches = failFetches(a, 'left out')

      expect(await recover(a, itemId, 'replace')).toBe('failed')
      expect((await a.read(itemId))?.title).toBe('first')
      await uploadAll(a)
      expect(server.items.get(itemId)!.version).toBe(version)

      server.hiddenSeqs.clear()
      await a.poll()
      expect((await a.read(itemId))?.title).toBe('third')
      await uploadAll(a)
      expect(server.items.get(itemId)!.version).toBe(version)
      expect(a.services.itemSyncState.isAwaitingSnapshot(itemId)).toBe(true)

      restoreFetches()
      await a.services.itemRecoveryService.retryRecoveryItem(itemId)
      await uploadAll(a)
      expect(await readFromServer(itemId)).toMatchObject({ title: 'third', blob })
    })

    it('stops holding once the snapshot merges, and uploads the later rows after the grace', async () => {
      const { a, itemId, blob } = await itemWithHiddenEdit()

      expect(await recover(a, itemId, 'replace')).toBe('replaced')
      expect(a.services.itemSyncState.isAwaitingSnapshot(itemId)).toBe(false)
      await uploadAll(a)
      // It lacks the edits still to come, but nothing the server's snapshot held
      expect(await readFromServer(itemId)).toMatchObject({ title: 'first', blob })

      server.hiddenSeqs.clear()
      await a.poll()
      expect(await a.read(itemId)).toMatchObject({ title: 'third', blob })
      const later = Date.now() + SYNC_TIMEOUTS.pulledChangesGrace
      vi.spyOn(Date, 'now').mockImplementation(() => later)
      await uploadAll(a)
      expect(await readFromServer(itemId)).toMatchObject({ title: 'third', blob })
    })
  })

  it('applies another device\'s delete to a held item', async () => {
    const { a, itemId } = await heldItem()
    const c = await startDevice('device-c')
    vi.mocked(server.fetchSnapshotsByIds).mockRestore()
    await c.poll()
    await c.edit(itemId, { deleted: true })
    await c.sync()
    server.expireLog()

    await a.manifestSync()

    expect(await a.liveIds()).toEqual([])
    expect(a.services.itemSyncState.listAwaitingSnapshot()).toEqual([])
  })

  it('stores the mark before it removes the local copy', async () => {
    const { a, itemId } = await itemWithServerOnlyChange()
    // The app dies as the removal starts
    vi.spyOn(a.services.repoManager.storage, 'removeRange').mockRejectedValue(new Error('closed'))
    await expect(a.services.itemRecoveryService.replaceFromServer(itemId)).rejects.toThrow('closed')

    await a.crash()
    await a.start()

    expect(a.services.itemSyncState.isAwaitingSnapshot(itemId)).toBe(true)
    await a.manifestSync()
    expect(a.services.itemSyncState.isAwaitingSnapshot(itemId)).toBe(false)
  })

  it('keeps holding through Retry while the snapshot won\'t decrypt, until a newer one comes', async () => {
    const { a, itemId, blob, version, restoreFetches } = await heldItem('undecryptable')

    await a.services.itemRecoveryService.retryRecoveryItem(itemId)
    await uploadAll(a)

    expect(server.items.get(itemId)!.version).toBe(version)
    expect(await a.quarantined()).toEqual([itemId])
    restoreFetches()

    const c = await startDevice('device-c')
    await c.poll()
    await c.edit(itemId, { note: 'newer' })
    await c.sync()
    expect(server.items.get(itemId)!.version).toBeGreaterThan(version)
    await a.manifestSync()
    expect(await a.read(itemId)).toMatchObject({ title: 'second', note: 'newer', blob })
    expect(a.services.itemSyncState.isAwaitingSnapshot(itemId)).toBe(false)
  })

  it('queues a held item again at the startup audit, and holds it there', async () => {
    const { a, itemId, version } = await heldItem()
    await a.services.recoveryManager.unquarantine(itemId)

    await a.restart()

    expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)
    await uploadAll(a)
    expect(server.items.get(itemId)!.version).toBe(version)
  })

  it('fetches the snapshot though the base version says this device has it, as an older build\'s upload leaves it', async () => {
    const { a, itemId, blob, version, restoreFetches } = await heldItem()
    await a.services.recoveryManager.unquarantine(itemId)
    a.services.itemSyncState.raiseBaseVersion(itemId, version)
    restoreFetches()

    await a.manifestSync()

    expect(await a.read(itemId)).toMatchObject({ title: 'second', blob })
    expect(a.services.itemSyncState.isAwaitingSnapshot(itemId)).toBe(false)
  })

  it('stops holding an item whose doc turns out to contain the snapshot, without a fetch', async () => {
    const a = await startDevice('device-a')
    const itemId = await a.create('item-1', { title: 'first' })
    await a.sync()
    await a.restart()
    failFetches(a, 'left out')
    await recover(a, itemId, 'restoreMissing')
    await a.manifestSync()

    expect(a.services.itemSyncState.isAwaitingSnapshot(itemId)).toBe(false)
    expect((await a.read(itemId))?.title).toBe('first')
  })

  it('doesn\'t set a held item aside as oversized until it has merged', async () => {
    const { a, itemId, blob, version, restoreFetches } = await heldItem()
    const more = randomBytes(MAX_INCREMENTAL_MESSAGE_BYTES + 32 * 1024)
    await a.services.recoveryManager.unquarantine(itemId)
    await changeTooLargeForTheLog(a, itemId, 'more', more)
    await uploadAll(a)

    expect(await a.quarantined()).toEqual([])
    expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)

    restoreFetches()
    await uploadAll(a)
    // Now recreating the item copies what only the server had too
    expect((await a.services.recoveryManager.listRecoveryItems()).map(entry => entry.kind)).toEqual(['oversized'])
    expect(await a.read(itemId)).toMatchObject({ blob, more })
    expect(server.items.get(itemId)!.version).toBe(version)
  })

  it('reports a held item as not rewritten, and rewrites it once it has merged', async () => {
    const { a, itemId, blob, version, restoreFetches } = await heldItem()
    const other = await a.create('item-2', { title: 'other' })
    const rewrite = a.services.snapshotRewriter.request()
    await vi.waitFor(() => expect(a.services.snapshotRewriter.stage).toBe('reencrypting'))
    await vi.waitFor(async () => {
      await a.services.orchestrator.pollNow()
      expect(a.services.snapshotRewriter.stage).toBeNull()
    })
    await a.services.orchestrator.shutdown()

    expect(await rewrite).toEqual({ succeeded: [other], failed: [{ itemId, error: expect.stringContaining('still waiting') }] })
    expect(server.items.get(itemId)!.version).toBe(version)

    restoreFetches()
    await a.manifestSync()
    await a.uploadSnapshots()
    expect(server.items.get(itemId)!.version).toBe(version + 1)
    expect(await readFromServer(itemId)).toMatchObject({ title: 'second', blob })
  })

  it('brings no poll forward for a held item, nor other items\' snapshots', { timeout: 20_000 }, async () => {
    const { a, itemId } = await itemWithServerOnlyChange()
    failFetches(a, 'left out')
    await a.services.recoveryManager.quarantine(itemId, 'localDecryption', { code: 'decryptionFailed' })
    // Directly, which leaves the orchestrator polling on its own schedule
    await expect(a.services.itemRecoveryService.replaceFromServer(itemId)).rejects.toThrow(/could not be downloaded/)
    await a.services.orchestrator.pollNow()
    const executePoll = vi.spyOn(a.services.poller, 'executePoll')

    // Past the delay a released or upstream snapshot is due after, and well short of the next idle poll
    await new Promise(resolve => setTimeout(resolve, SYNC_TIMEOUTS.upstreamSnapshotDebounce + 1500))

    expect(executePoll.mock.calls.length).toBeLessThanOrEqual(1)
    expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)
    expect(a.services.snapshotSchedule.isDue()).toBe(false)
    expect(a.services.snapshotSchedule.nextDueAt).toBeUndefined()
    await a.services.orchestrator.shutdown()
  })

  it('makes a held item\'s upload due soon after its snapshot merges', async () => {
    const { a, itemId, restoreFetches } = await heldItem()
    await a.services.recoveryManager.unquarantine(itemId)
    await a.poll()
    expect(a.services.snapshotSchedule.nextDueAt).toBeUndefined()
    restoreFetches()

    await a.manifestSync()

    expect(a.services.snapshotSchedule.nextDueAt).toBeLessThanOrEqual(Date.now() + SYNC_TIMEOUTS.upstreamSnapshotDebounce)
  })
})
