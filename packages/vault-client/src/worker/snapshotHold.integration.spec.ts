import * as Automerge from '@automerge/automerge/slim'
import { FRESH_LOG_GAP_MS, MAX_INCREMENTAL_MESSAGE_BYTES, SYNC_LOG_TTL_DAYS, type ItemId } from '@vault/shared'
import type { Keyring } from '../keys/Keyring'
import { GAP_HEAL_DELAYS, SYNC_TIMEOUTS } from '../shared/syncConfig'
import { FakeVaultServer } from './__test__/FakeVaultServer'
import { createAccountKeys, Device, installLocalStorage, rotateKey } from './__test__/syncLogHarness'
import { REPEATED_ERROR_LIMIT } from './SnapshotFetcher'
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

const DAY = 24 * 60 * 60 * 1000

/**
 * An item whose local doc lacks a change only the server's snapshot holds, which can't be fetched. Either
 * the local copy is gone and the log restores it without that change, or another device made the change
 * while this one was away. A snapshot of the local doc mustn't replace the server's.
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
   * B, which never comes back, put a blob in the server's snapshot that isn't in the log. A hasn't
   * merged it, has an edit of its own in the log, owes the server a snapshot, and can't read its copy.
   */
  async function itemWithServerOnlyChange() {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    const itemId = await a.create('item-1', { title: 'first' })
    await a.sync()
    await b.poll()
    const blob = randomBytes(1024)
    await b.editInSnapshotOnly(itemId, { blob })
    await b.stop()
    await a.edit(itemId, { title: 'second' })
    await a.poll()
    await a.restart({ unreadable: [itemId] })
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
    await a.services.docs.delete(documentId)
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
      // So that the first poll can't upload one
      server.isOverStorageQuota = true
      await a.poll()
      await a.restart({ unreadable: [itemId] })
      server.isOverStorageQuota = false
      expect(server.items.has(itemId)).toBe(false)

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
      expect(a.services.itemSyncState.isHeld(itemId)).toBe(false)
    })
  })

  describe('fetching an item again after its fetch failed on its own', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    /** Polls once at the end of each wait between targeted fetches, all before the next hourly manifest sync */
    async function pollThroughBackoff(a: Device): Promise<void> {
      for (const delay of GAP_HEAL_DELAYS.slice(0, 3)) {
        vi.advanceTimersByTime(delay)
        expect(await a.poll()).toBe('success')
      }
    }

    it.each(['refused', 'left out', 'deferred', 'missing key', 'unmergeable'] as const)(
      'restores a missing item at the first retry, without another manifest sync (%s)',
      async failure => {
        const { a, itemId, blob } = await itemWithServerOnlyChange()
        const restoreFetches = failFetches(a, failure)
        await recover(a, itemId, 'restoreMissing')
        expect((await a.read(itemId))?.blob).toBeUndefined()
        restoreFetches()
        const fetchManifest = vi.spyOn(server, 'fetchManifest')
        const fetchSnapshots = vi.spyOn(server, 'fetchSnapshotsByIds')

        // The next poll, a few seconds later, leaves it to the backoff
        await a.poll()
        expect(fetchSnapshots).not.toHaveBeenCalled()

        vi.advanceTimersByTime(GAP_HEAL_DELAYS[0])
        await a.poll()

        expect(await a.read(itemId)).toMatchObject({ title: 'second', blob })
        expect(a.services.itemSyncState.isHeld(itemId)).toBe(false)

        // And it's done with once merged
        await pollThroughBackoff(a)
        expect(fetchSnapshots).toHaveBeenCalledTimes(1)
        expect(fetchManifest).not.toHaveBeenCalled()
      },
    )

    it('stops fetching an indexed item the server doesn\'t have', async () => {
      const a = await startDevice('device-a')
      await a.sync()
      const itemId = 'item-gone' as ItemId
      await a.services.indexManager.addItemIds([itemId])
      const onHealingChange = vi.spyOn(a.context.statusManager, 'setDegradedPull')
      const fetchSnapshots = vi.spyOn(server, 'fetchSnapshotsByIds')

      await a.services.itemRecoveryService.restoreMissing(itemId)
      await a.poll()
      expect(fetchSnapshots).toHaveBeenCalled()
      expect(onHealingChange).toHaveBeenLastCalledWith(false)
      fetchSnapshots.mockClear()

      await pollThroughBackoff(a)
      expect(fetchSnapshots).not.toHaveBeenCalled()
    })

    it('stops fetching an item once it\'s quarantined for hydration errors', async () => {
      const { a, itemId } = await itemWithServerOnlyChange()
      failFetches(a, 'unmergeable')
      const fetchSnapshots = vi.spyOn(server, 'fetchSnapshotsByIds')
      await recover(a, itemId, 'restoreMissing')
      await pollThroughBackoff(a)

      expect(await a.quarantined()).toEqual([itemId])
      expect(fetchSnapshots).toHaveBeenCalledTimes(REPEATED_ERROR_LIMIT)
      expect(a.services.itemSyncState.isHeld(itemId)).toBe(true)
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
      await setup.a.restart()
      await setup.a.edit(setup.itemId, { title: 'third' })
      await setup.a.poll()
      await setup.a.restart({ unreadable: [setup.itemId] })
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
      expect(a.services.itemSyncState.isHeld(itemId)).toBe(true)

      restoreFetches()
      await a.services.itemRecoveryService.retryRecoveryItem(itemId)
      await uploadAll(a)
      expect(await readFromServer(itemId)).toMatchObject({ title: 'third', blob })
    })

    it('stops holding once the snapshot merges, and uploads the later rows after the grace', async () => {
      const { a, itemId, blob } = await itemWithHiddenEdit()

      expect(await recover(a, itemId, 'replace')).toBe('replaced')
      expect(a.services.itemSyncState.isHeld(itemId)).toBe(false)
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
    expect(a.services.itemSyncState.isHeld(itemId)).toBe(false)
  })

  it('stores the reset base version before it removes the local copy', async () => {
    const { a, itemId } = await itemWithServerOnlyChange()
    // The app dies as the removal starts
    vi.spyOn(a.services.docStorage, 'removeRange').mockRejectedValue(new Error('closed'))
    await expect(a.services.itemRecoveryService.replaceFromServer(itemId)).rejects.toThrow('closed')

    await a.crash()
    await a.start()

    expect(a.services.itemSyncState.getReplaceableVersion(itemId)).toBe(0)
    await a.manifestSync()
    expect(a.services.itemSyncState.getReplaceableVersion(itemId)).toBe(server.items.get(itemId)!.version)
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
    expect(a.services.itemSyncState.isHeld(itemId)).toBe(false)
  })

  describe('overwriting the server\'s copy with this device\'s', () => {
    /** A holds a good copy with nothing left to push. The server's newer snapshot won't decrypt, so A quarantined it. */
    async function itemWithBrokenServerCopy({ isHeld }: { isHeld: boolean }) {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await b.sync()
      // Not in the log, or A would hold the snapshot's heads already and never fetch it
      await b.editInSnapshotOnly(itemId, { note: 'lost' })
      await b.stop()
      const stored = server.items.get(itemId)!
      const { cipher } = stored.snapshot!
      stored.snapshot = { ...stored.snapshot!, cipher: `${cipher[0] === 'A' ? 'B' : 'A'}${cipher.slice(1)}` }

      await a.manifestSync()
      if (isHeld) await expect(a.replaceFromServer(itemId)).rejects.toThrow(/could not be downloaded/)

      expect(await a.quarantined()).toEqual([itemId])
      expect(await a.pending()).toEqual([])
      expect(a.services.itemSyncState.isHeld(itemId)).toBe(isHeld)
      return { a, itemId, version: stored.version }
    }

    async function expectReplaced(a: Device, itemId: ItemId, version: number): Promise<void> {
      expect(server.items.get(itemId)!.version).toBe(version + 1)
      expect(await a.quarantined()).toEqual([])
      expect(a.services.itemSyncState.isHeld(itemId)).toBe(false)
      expect(await readFromServer(itemId)).toMatchObject({ title: 'first' })
    }

    describe.each([
      ['not held', false],
      ['held after a failed "Replace from server"', true],
    ])('an item %s', (_, isHeld) => {
      it('replaces the server\'s snapshot, which a new device can then read without the log', async () => {
        const { a, itemId, version } = await itemWithBrokenServerCopy({ isHeld })

        await a.services.itemOperations.forceOverwriteRecoveryItem(itemId)
        // Due by itself, without a flush
        await a.poll()
        await a.manifestSync()
        await a.manifestSync()
        await expectReplaced(a, itemId, version)

        server.expireLog()
        const later = Date.now() + FRESH_LOG_GAP_MS
        server.clock = () => later
        const newcomer = await startDevice('device-c')
        await newcomer.sync()
        expect(await newcomer.read(itemId)).toMatchObject({ title: 'first' })
      })

      it('replaces it with the tombstone if the item was deleted, without listing it again', async () => {
        const { a, itemId } = await itemWithBrokenServerCopy({ isHeld })
        await a.edit(itemId, { deleted: true })

        await a.services.itemOperations.forceOverwriteRecoveryItem(itemId)
        expect(await a.liveIds()).not.toContain(itemId)
        expect(await a.tombstoneIds()).toContain(itemId)
        expect(await a.quarantined()).toEqual([])

        await a.sync()
        const newcomer = await startDevice('device-c')
        await newcomer.sync()
        expect(await newcomer.liveIds()).not.toContain(itemId)
        const { manifest } = server.fetchManifest({ account: 'any' })
        expect(manifest.find(entry => entry.itemId === itemId)?.isDeleted).toBe(true)
      })

      it('still replaces it after a crash straight after the overwrite', async () => {
        const { a, itemId, version } = await itemWithBrokenServerCopy({ isHeld })

        await a.services.itemOperations.forceOverwriteRecoveryItem(itemId)
        expect(await a.quarantined()).toEqual([])
        await a.crash()
        await a.start()
        await a.uploadSnapshots()

        await expectReplaced(a, itemId, version)
      })

      it('fails and stays quarantined if the upload it owes can\'t be stored, and can be tried again', async () => {
        const { a, itemId, version } = await itemWithBrokenServerCopy({ isHeld })
        a.failNextStateSave()

        await expect(a.services.itemOperations.forceOverwriteRecoveryItem(itemId)).rejects.toThrow('The disk is full')
        expect(await a.quarantined()).toEqual([itemId])
        expect(a.services.itemSyncState.isHeld(itemId)).toBe(isHeld)

        await a.services.itemOperations.forceOverwriteRecoveryItem(itemId)
        await a.poll()
        await expectReplaced(a, itemId, version)
      })
    })
  })

  it('queues a held item again at the startup audit, and holds it there', async () => {
    const { a, itemId, version } = await heldItem()
    await a.services.recoveryManager.unquarantine(itemId)

    await a.restart()

    expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)
    await uploadAll(a)
    expect(server.items.get(itemId)!.version).toBe(version)
  })

  it('stops holding an item whose doc turns out to contain the snapshot, without a fetch', async () => {
    const a = await startDevice('device-a')
    const itemId = await a.create('item-1', { title: 'first' })
    await a.sync()
    await a.restart()
    failFetches(a, 'left out')
    await recover(a, itemId, 'restoreMissing')
    await a.manifestSync()

    expect(a.services.itemSyncState.isHeld(itemId)).toBe(false)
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

  it('refuses to recreate an oversized item that is held, until the server\'s snapshot merges', async () => {
    const { a, itemId, blob } = await itemWithServerOnlyChange()
    await a.restart()
    await a.services.recoveryManager.quarantine(itemId, 'oversized', { code: 'oversized', sizeKb: 400 })
    const restoreFetches = failFetches(a, 'left out')
    a.services.manifestSyncManager.request({ force: true })
    await a.poll()
    expect(a.services.itemSyncState.isHeld(itemId)).toBe(true)

    await expect(a.services.itemRecoveryService.recreateOversizedItem(itemId)).rejects.toThrow(/hasn't merged the server's copy/)
    expect(await a.liveIds()).toEqual([itemId])
    expect(await a.quarantined()).toEqual([itemId])

    restoreFetches()
    a.services.manifestSyncManager.request({ force: true })
    await a.poll()
    const newId = await a.services.itemRecoveryService.recreateOversizedItem(itemId)
    expect(await a.liveIds()).toEqual([newId])
    const copy = await a.read(newId)
    expect(copy?.title).toBe('second')
    // Copied as JSON, which turns bytes into an object
    expect(Object.values(copy!.blob as object)).toEqual(Array.from(blob))
  })

  it('refuses to recreate one after a restart too, before anything has shown the server\'s version', async () => {
    const { a, itemId } = await heldItem()
    await a.services.recoveryManager.quarantine(itemId, 'oversized', { code: 'oversized', sizeKb: 400 })
    await a.crash()
    await a.start()
    expect(a.services.itemSyncState.isHeld(itemId)).toBe(false)

    await expect(a.services.itemRecoveryService.recreateOversizedItem(itemId)).rejects.toThrow(/hasn't merged the server's copy/)
    expect(await a.liveIds()).toEqual([itemId])

    // Nor can it tell without a manifest
    await a.restart()
    vi.spyOn(server, 'fetchManifest').mockImplementation(() => { throw new TypeError('Failed to fetch') })
    await expect(a.services.itemRecoveryService.recreateOversizedItem(itemId)).rejects.toThrow()
    expect(await a.liveIds()).toEqual([itemId])
  })

  describe('when the server\'s snapshot won\'t decrypt', () => {
    it('doesn\'t replace it just after giving up the local copy, even after a restart', async () => {
      const { a, itemId, version } = await heldItem('undecryptable')
      await a.crash()
      await a.start()
      await a.edit(itemId, { title: 'third' })
      await uploadAll(a)
      await uploadAll(a)

      expect(await a.quarantined()).toEqual([itemId])
      expect(server.items.get(itemId)!.version).toBe(version)
    })

    it('doesn\'t replace one that decrypts but won\'t merge, though an older one didn\'t decrypt', async () => {
      const { a, itemId, blob } = await itemWithServerOnlyChange()
      const { version } = server.items.get(itemId)!
      failFetches(a, 'unmergeable')
      for (let syncs = 0; syncs < REPEATED_ERROR_LIMIT; syncs += 1) await a.manifestSync()
      expect(await a.quarantined()).toEqual([itemId])
      // A stale read of the version before it, reported late
      await a.services.recoveryManager.quarantine(
        itemId, 'snapshotDecryption', { code: 'decryptionFailed' }, { serverVersion: version - 1 },
      )

      await a.restart()
      failFetches(a, 'unmergeable')
      await a.edit(itemId, { title: 'third' })
      await uploadAll(a)

      expect(server.items.get(itemId)!.version).toBe(version)
      expect((await readFromServer(itemId)).blob).toEqual(blob)
    })
  })

  it('reports a held item as not rewritten, and rewrites it once it has merged', async () => {
    const { a, itemId, blob, version, restoreFetches } = await heldItem()
    const other = await a.create('item-2', { title: 'other' })
    const result = await a.services.snapshotRewriter.request({ belowKeyVersion: await rotateKey(keys) })
    await a.services.orchestrator.shutdown()

    expect(result).toEqual({ succeeded: [other], failed: [{ itemId, error: expect.any(String) }] })
    expect(server.items.get(itemId)!.version).toBe(version)

    restoreFetches()
    await a.manifestSync()
    await a.uploadSnapshots()
    expect(server.items.get(itemId)!.version).toBe(version + 1)
    expect(await readFromServer(itemId)).toMatchObject({ title: 'second', blob })
  })

  it('brings no poll forward for a held item, nor other items\' snapshots', async () => {
    const { a, itemId } = await itemWithServerOnlyChange()
    failFetches(a, 'left out')
    await a.services.recoveryManager.quarantine(itemId, 'localDecryption', { code: 'decryptionFailed' })
    // Directly, which leaves the orchestrator polling on its own schedule
    await expect(a.services.itemRecoveryService.replaceFromServer(itemId)).rejects.toThrow(/could not be downloaded/)
    await a.services.orchestrator.pollNow()

    // The next poll waits out the usual interval, rather than coming sooner for a snapshot or a retry
    expect(a.services.orchestrator['pollState'].phase).toMatchObject({ kind: 'waiting', reason: 'cadence' })
    expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)
    expect(a.services.snapshotSchedule.isDue()).toBe(false)
    await a.services.orchestrator.shutdown()
  })

  it('uploads a held item in the poll that merges its snapshot', async () => {
    const { a, itemId, blob, version, restoreFetches } = await heldItem()
    await a.services.recoveryManager.unquarantine(itemId)
    await a.poll()
    expect(a.services.snapshotSchedule.isDue()).toBe(false)
    restoreFetches()

    await a.manifestSync()

    expect(server.items.get(itemId)!.version).toBe(version + 1)
    expect(await readFromServer(itemId)).toMatchObject({ title: 'second', blob })
  })

  // Uploading first would replace the only copy of the change with a snapshot that lacks it
  it('merges a newer snapshot before replacing it, in one poll', async () => {
    const { a, itemId, blob } = await itemWithServerOnlyChange()
    await a.restart()
    const version = server.items.get(itemId)!.version

    await a.manifestSync()

    expect(server.items.get(itemId)!.version).toBe(version + 1)
    expect(await readFromServer(itemId)).toMatchObject({ title: 'second', blob })
    expect(a.services.itemSyncState.isDirty(itemId)).toBe(false)
  })

  describe('when a manifest sync can\'t merge a newer snapshot', () => {
    /**
     * A was away for longer than the log keeps rows, with an edit it hasn't pushed. Meanwhile B, which
     * never comes back, edited the item and uploaded its snapshot, now the only copy of that edit.
     */
    async function itemEditedWhileAway() {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await b.sync()
      a.setOnline(false)
      await a.edit(itemId, { mine: 'from A' })
      await b.edit(itemId, { theirs: 'from B' })
      await b.sync()
      await b.stop()
      server.expireLog()
      const later = Date.now() + (SYNC_LOG_TTL_DAYS + 1) * DAY
      vi.spyOn(Date, 'now').mockReturnValue(later)
      a.setOnline(true)
      return { a, itemId, version: server.items.get(itemId)!.version }
    }

    it('uploads nothing while catch-up\'s manifest can\'t be fetched, keeping the request for the poll that merges it', async () => {
      const { a, itemId, version } = await itemEditedWhileAway()
      a.services.snapshotSchedule.markItemDirty(itemId)
      const fetchManifest = vi.spyOn(server, 'fetchManifest').mockImplementation(() => { throw new TypeError('Failed to fetch') })

      expect(await a.poll()).toBe('failure')
      expect(server.items.get(itemId)!.version).toBe(version)
      expect(a.services.snapshotSchedule.isDue()).toBe(true)

      fetchManifest.mockRestore()
      expect(await a.poll()).toBe('success')
      expect(server.items.get(itemId)!.version).toBe(version + 1)
      expect(await readFromServer(itemId)).toMatchObject({ mine: 'from A', theirs: 'from B' })
    })

    it.each(ITEM_FAILURES.filter(failure => failure !== 'undecryptable'))(
      'keeps it through catch-up and later syncs (%s), then merges it and uploads both edits',
      async failure => {
        const { a, itemId, version } = await itemEditedWhileAway()
        const restoreFetches = failFetches(a, failure)

        expect(await a.poll()).toBe('success')
        expect(a.services.puller.isCaughtUp).toBe(true)
        expect(await a.pending()).toEqual([])
        // Enough syncs to quarantine an item that won't merge, which is still held then
        await uploadAll(a)
        await uploadAll(a)

        expect(server.items.get(itemId)!.version).toBe(version)
        expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)
        expect(await a.quarantined()).toEqual(failure === 'unmergeable' ? [itemId] : [])

        restoreFetches()
        if (failure === 'unmergeable') await a.services.itemRecoveryService.retryRecoveryItem(itemId)
        await uploadAll(a)
        expect(await a.read(itemId)).toMatchObject({ mine: 'from A', theirs: 'from B' })
        expect(await readFromServer(itemId)).toMatchObject({ mine: 'from A', theirs: 'from B' })
        expect(await a.quarantined()).toEqual([])
      },
    )

    it('holds the item through a crash', async () => {
      const { a, itemId, version } = await itemEditedWhileAway()
      failFetches(a, 'missing key')
      await a.poll()

      await a.crash()
      await a.start()
      await a.edit(itemId, { mine: 'again' })
      await uploadAll(a)

      expect(server.items.get(itemId)!.version).toBe(version)
    })

    it('replaces a snapshot that won\'t decrypt, which no device could read', async () => {
      const { a, itemId, version } = await itemEditedWhileAway()
      failFetches(a, 'undecryptable')
      const quarantine = vi.spyOn(a.services.recoveryManager, 'quarantine')
      const putSnapshots = vi.spyOn(server, 'putSnapshots')

      // Catch-up's manifest sync finds that it won't decrypt, and the same poll uploads this device's edit
      expect(await a.poll()).toBe('success')

      expect(quarantine).toHaveBeenCalledExactlyOnceWith(
        itemId, 'snapshotDecryption', expect.anything(), expect.objectContaining({ serverVersion: version }),
      )
      expect(quarantine).toHaveBeenCalledBefore(putSnapshots)
      expect(server.items.get(itemId)!.version).toBe(version + 1)
      expect(await a.quarantined()).toEqual([])
    })

    it('doesn\'t hold an item quarantined for that snapshot when a full resync can\'t fetch it', async () => {
      const { a, itemId } = await itemEditedWhileAway()
      const restoreFetches = failFetches(a, 'undecryptable')
      await a.poll()
      restoreFetches()
      failFetches(a, 'left out')

      a.services.manifestSyncManager.request({ force: true })
      await a.poll()

      expect(a.services.itemSyncState.isHeld(itemId)).toBe(false)
    })

    it('holds an item the device didn\'t have, which the log created without all the snapshot holds', async () => {
      const b = await startDevice('device-b')
      const itemId = await b.create('item-1', { title: 'first' })
      await b.poll()
      const blob = randomBytes(1024)
      await b.editInSnapshotOnly(itemId, { blob })
      await b.stop()
      const { version } = server.items.get(itemId)!

      const a = await startDevice('device-a')
      const restoreFetches = failFetches(a, 'missing key')
      await a.poll()
      expect((await a.read(itemId))?.title).toBe('first')
      await a.edit(itemId, { title: 'second' })
      await uploadAll(a)
      expect(server.items.get(itemId)!.version).toBe(version)

      restoreFetches()
      await uploadAll(a)
      expect(await readFromServer(itemId)).toMatchObject({ title: 'second', blob })
    })
  })
})
