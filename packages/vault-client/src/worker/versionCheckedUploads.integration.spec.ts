import * as Automerge from '@automerge/automerge/slim'
import { FRESH_LOG_GAP_MS, type ItemId } from '@vault/shared'
import type { Keyring } from '../keys/Keyring'
import { SYNC_LOG_STORES } from '../shared/syncLogStorage'
import { FakeVaultServer } from './__test__/FakeVaultServer'
import {
  createAccountKeys,
  createDeviceKeys,
  Device,
  installLocalStorage,
  rotateKey,
} from './__test__/syncLogHarness'
import { MAX_PULL_RETRIES } from './ItemReconciler'

function damaged<T extends { cipher: string }>(payload: T): T {
  const { cipher } = payload
  return { ...payload, cipher: `${cipher[0] === 'A' ? 'B' : 'A'}${cipher.slice(1)}` }
}

/**
 * Each live snapshot goes up with the server version this device has merged, and the server refuses
 * one that would replace a newer snapshot (see "Version-checked uploads" in docs/sync-design.md)
 */
describe('version-checked uploads', () => {
  let server: FakeVaultServer
  let keys: Keyring
  const devices: Device[] = []

  async function startDevice(name: string, deviceKeys = keys): Promise<Device> {
    const device = new Device(name, server, deviceKeys)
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

  /** The item in the server's snapshot */
  async function readFromServer(itemId: ItemId): Promise<Record<string, unknown>> {
    return Automerge.load(await keys.decryptBytes(server.items.get(itemId)!.snapshot!, itemId))
  }

  /** The item on a new device, once the log has expired */
  async function readFromNewDevice(itemId: ItemId): Promise<Record<string, unknown> | null> {
    server.expireLog()
    const later = Date.now() + FRESH_LOG_GAP_MS
    server.clock = () => later
    const newcomer = await startDevice('newcomer')
    await newcomer.sync()
    return newcomer.read(itemId)
  }

  function versionOf(itemId: ItemId): number {
    return server.items.get(itemId)!.version
  }

  /** An item both devices hold and have merged the server's snapshot of */
  async function sharedItem(bKeys = keys) {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b', bKeys)
    const itemId = await a.create('item-1', { title: 'first' })
    await a.sync()
    await b.sync()
    await b.manifestSync()
    expect(b.services.itemSyncState.getBaseVersion(itemId)).toBe(versionOf(itemId))
    return { a, b, itemId }
  }

  /** A's change, whose row is damaged. Only it and the server's snapshot hold the change. */
  async function damagedRow() {
    const { a, b, itemId } = await sharedItem()
    await a.edit(itemId, { theirs: 'from A' })
    await a.sync()
    await a.stop()
    const row = server.rows.at(-1)!
    row.encryptedMessage = damaged(row.encryptedMessage)
    return { b, itemId }
  }

  /** Polls until the device gives up on the item's damaged row, which quarantines the item */
  async function dropDamagedRow(device: Device, itemId: ItemId): Promise<void> {
    const parked = () => device.services.syncLogDatabase.getAll(SYNC_LOG_STORES.parked)
    await device.poll()
    expect(await parked()).toHaveLength(1)
    for (let i = 0; i < MAX_PULL_RETRIES; i += 1) {
      device.services.itemReconciler.reconcile(itemId, { fetch: false })
      await device.poll()
    }
    expect(await parked()).toEqual([])
    expect(await device.quarantined()).toEqual([itemId])
  }

  /** The base versions sent for the item, in order, with `undefined` for an upload that carried none */
  function sentBaseVersions(spy: { mock: { calls: Parameters<FakeVaultServer['putSnapshots']>[] } }, itemId: ItemId) {
    return spy.mock.calls.flatMap(([{ snapshots }]) => snapshots)
      .filter(snapshot => snapshot.itemId === itemId)
      .map(snapshot => snapshot.baseVersion)
  }

  /** Leaves the item out of the server's answers, which fails the fetch for it alone */
  function failFetches(itemId: ItemId): () => void {
    server.unfetchable = itemId
    return () => { server.unfetchable = null }
  }

  it('sends the version it has merged with each live upload, 0 for none', async () => {
    const put = vi.spyOn(server, 'putSnapshots')
    const a = await startDevice('device-a')
    const itemId = await a.create('item-1', { title: 'first' })
    await a.sync()
    await a.edit(itemId, { title: 'second' })
    await a.sync()

    expect(sentBaseVersions(put, itemId)).toEqual([0, 1])
  })

  describe('a device with a row it can\'t open', () => {
    it('keeps the change in the server\'s snapshot while the row\'s key hasn\'t come, then uploads both', async () => {
      const bKeys = await createDeviceKeys(keys)
      const { a, b, itemId } = await sharedItem(bKeys)
      await rotateKey(keys)
      await a.edit(itemId, { theirs: 'from A' })
      await a.sync()
      await a.stop()
      const version = versionOf(itemId)
      const put = vi.spyOn(server, 'putSnapshots')

      await b.edit(itemId, { mine: 'from B' })
      for (let i = 0; i < 3; i += 1) {
        expect(await b.poll()).toBe('success')
        await b.uploadSnapshots()
      }

      expect(versionOf(itemId)).toBe(version)
      expect(put).toHaveBeenCalledTimes(1)
      expect(await b.quarantined()).toEqual([])

      await b.receiveKeys(keys)
      await b.sync()
      expect(await readFromServer(itemId)).toMatchObject({ theirs: 'from A', mine: 'from B' })
      expect(await readFromNewDevice(itemId)).toMatchObject({ theirs: 'from A', mine: 'from B' })
    })

    async function editAndCheckBothSurvive(b: Device, itemId: ItemId): Promise<void> {
      await b.edit(itemId, { mine: 'from B' })
      await b.sync()
      await b.sync()

      expect(await readFromServer(itemId)).toMatchObject({ theirs: 'from A', mine: 'from B' })
      expect(await b.quarantined()).toEqual([])
      expect(await readFromNewDevice(itemId)).toMatchObject({ theirs: 'from A', mine: 'from B' })
    }

    it('keeps the change a damaged row holds, edited before the row is dropped', async () => {
      const { b, itemId } = await damagedRow()
      await expect(editAndCheckBothSurvive(b, itemId)).resolves.toBeUndefined()
    })

    it('keeps the change a damaged row holds, edited after the row is dropped', async () => {
      const { b, itemId } = await damagedRow()
      await dropDamagedRow(b, itemId)

      await expect(editAndCheckBothSurvive(b, itemId)).resolves.toBeUndefined()
    })

    it('uploads an edit to the quarantined item though it restarts before the snapshot goes up', async () => {
      const { b, itemId } = await damagedRow()
      await dropDamagedRow(b, itemId)
      await b.edit(itemId, { mine: 'from B' })
      await b.poll()
      expect(await b.pending()).toEqual([])
      await b.restart()
      expect(await b.quarantined()).toEqual([itemId])

      await b.uploadSnapshots()
      await b.uploadSnapshots()

      expect(await readFromServer(itemId)).toMatchObject({ theirs: 'from A', mine: 'from B' })
      expect(await b.quarantined()).toEqual([])
      expect(await readFromNewDevice(itemId)).toMatchObject({ theirs: 'from A', mine: 'from B' })
    })
  })

  describe('a refused upload', () => {
    it('goes up again in the same poll, without a fetch, if the doc has the server\'s changes', async () => {
      const { a, b, itemId } = await sharedItem()
      await a.edit(itemId, { theirs: 'from A' })
      await a.sync()
      const version = versionOf(itemId)
      const put = vi.spyOn(server, 'putSnapshots')
      const fetch = vi.spyOn(server, 'fetchSnapshotsByIds')
      await b.edit(itemId, { mine: 'from B' })

      await b.uploadSnapshots()

      expect(sentBaseVersions(put, itemId)).toEqual([version - 1, version])
      expect(fetch).not.toHaveBeenCalled()
      expect(versionOf(itemId)).toBe(version + 1)
      expect(await readFromServer(itemId)).toMatchObject({ theirs: 'from A', mine: 'from B' })
      expect(b.services.itemSyncState.isDirty(itemId)).toBe(false)
    })

    it('waits for the server\'s snapshot to merge if the doc lacks any of it, without failing the poll', async () => {
      const { a, b, itemId } = await sharedItem()
      await a.editInSnapshotOnly(itemId, { theirs: 'only in the snapshot' })
      const version = versionOf(itemId)
      const put = vi.spyOn(server, 'putSnapshots')
      const pollNow = vi.mocked(b.services.orchestrator.flush)
      await b.edit(itemId, { mine: 'from B' })
      await b.poll()
      b.services.snapshotSchedule.requestNow()
      pollNow.mockClear()

      expect(await b.poll()).toBe('success')

      expect(versionOf(itemId)).toBe(version)
      expect(pollNow).not.toHaveBeenCalled()
      expect(b.services.snapshotSchedule.nextDueAt).toBeUndefined()
      expect(b.services.itemSyncState.isDirty(itemId)).toBe(true)
      expect(await b.quarantined()).toEqual([])

      expect(await b.poll()).toBe('success')
      expect(sentBaseVersions(put, itemId)).toEqual([version - 1, version])
      expect(await readFromServer(itemId)).toMatchObject({ theirs: 'only in the snapshot', mine: 'from B' })
    })

    it('is refused at most once for each newer version while that can\'t be fetched', async () => {
      const { a, b, itemId } = await sharedItem()
      await a.editInSnapshotOnly(itemId, { theirs: 'only in the snapshot' })
      const version = versionOf(itemId)
      const restoreFetches = failFetches(itemId)
      const put = vi.spyOn(server, 'putSnapshots')
      for (let i = 0; i < 8; i += 1) {
        await b.edit(itemId, { mine: i })
        await b.uploadSnapshots()
      }
      await b.manifestSync()
      await b.uploadSnapshots()

      expect(put).toHaveBeenCalledTimes(1)
      expect(versionOf(itemId)).toBe(version)
      expect(await b.pending()).toEqual([])
      expect(await b.quarantined()).toEqual([])

      restoreFetches()
      await b.manifestSync()
      await b.uploadSnapshots()
      expect(await readFromServer(itemId)).toMatchObject({ theirs: 'only in the snapshot', mine: 7 })
    })

    it('is refused again after a crash, rather than replace what the device forgot about', async () => {
      const { a, b, itemId } = await sharedItem()
      await a.editInSnapshotOnly(itemId, { theirs: 'only in the snapshot' })
      const restoreFetches = failFetches(itemId)
      await b.edit(itemId, { mine: 'from B' })
      await b.uploadSnapshots()
      await b.uploadSnapshots()
      await b.crash()
      await b.start()
      restoreFetches()

      await b.uploadSnapshots()
      expect((await readFromServer(itemId)).theirs).toBe('only in the snapshot')
      await b.poll()
      expect(await readFromServer(itemId)).toMatchObject({ theirs: 'only in the snapshot', mine: 'from B' })
    })

    it('goes up again without a fetch when the newer snapshot is its own, whose response was lost', async () => {
      const { b, itemId } = await sharedItem()
      const version = versionOf(itemId)
      const putSnapshots = server.putSnapshots.bind(server)
      const put = vi.spyOn(server, 'putSnapshots').mockImplementationOnce(input => {
        putSnapshots(input)
        throw new TypeError('Failed to fetch')
      })
      const fetch = vi.spyOn(server, 'fetchSnapshotsByIds')
      await b.edit(itemId, { mine: 'from B' })
      await b.uploadSnapshots()
      expect(versionOf(itemId)).toBe(version + 1)
      expect(b.services.itemSyncState.getBaseVersion(itemId)).toBe(version)

      await b.uploadSnapshots()

      expect(sentBaseVersions(put, itemId)).toEqual([version, version, version + 1])
      expect(fetch).not.toHaveBeenCalled()
      expect(b.services.itemSyncState.isDirty(itemId)).toBe(false)
      expect(b.services.itemSyncState.getBaseVersion(itemId)).toBe(versionOf(itemId))
    })
  })

  it('costs one more request at most for each upload while two devices edit an item in turn, and settles', async () => {
    const { a, b, itemId } = await sharedItem()
    const put = vi.spyOn(server, 'putSnapshots')
    const fetch = vi.spyOn(server, 'fetchSnapshotsByIds')
    const start = versionOf(itemId)
    const rounds = 6
    for (let i = 0; i < rounds; i += 1) {
      const device = i % 2 === 0 ? a : b
      await device.poll()
      await device.edit(itemId, { [`e${i}`]: i })
      await device.uploadSnapshots()
      expect(versionOf(itemId)).toBe(start + i + 1)
    }

    expect(put.mock.calls.length).toBeLessThanOrEqual(rounds * 2)
    expect(fetch).not.toHaveBeenCalled()

    put.mockClear()
    for (const device of [a, b, a, b]) {
      await device.sync()
      await device.manifestSync()
    }
    expect(put).not.toHaveBeenCalled()
    expect(await readFromServer(itemId)).toMatchObject({ e0: 0, e1: 1, e2: 2, e3: 3, e4: 4, e5: 5 })
  })

  describe('deletes', () => {
    it('go up whatever version the server has', async () => {
      const { a, b, itemId } = await sharedItem()
      await a.editInSnapshotOnly(itemId, { theirs: 'only in the snapshot' })
      failFetches(itemId)
      await b.edit(itemId, { mine: 'refused' })
      await b.uploadSnapshots()
      const put = vi.spyOn(server, 'putSnapshots')

      await b.edit(itemId, { deleted: true })
      await b.uploadSnapshots()

      expect(server.items.get(itemId)!.deleted).toBe(true)
      expect(sentBaseVersions(put, itemId)).toEqual([undefined])
    })

    it('stay in place under a late snapshot, which isn\'t refused', async () => {
      const { a, b, itemId } = await sharedItem()
      await a.edit(itemId, { deleted: true })
      await a.sync()
      server.hiddenSeqs.add(server.head)
      const put = vi.spyOn(server, 'putSnapshots')
      await b.edit(itemId, { mine: 'late' })
      await b.uploadSnapshots()

      expect(put).toHaveBeenCalledTimes(1)
      expect(server.items.get(itemId)!.deleted).toBe(true)
      expect(b.services.itemSyncState.isDirty(itemId)).toBe(false)
    })
  })

  it('uploads as before to an older server, which checks nothing and returns no conflicts', async () => {
    const { a, b, itemId } = await sharedItem()
    server.ignoresBaseVersions = true
    await a.edit(itemId, { theirs: 'from A' })
    await a.sync()
    const version = versionOf(itemId)
    await b.edit(itemId, { mine: 'from B' })
    await b.uploadSnapshots()

    expect(versionOf(itemId)).toBe(version + 1)
    expect(await b.quarantined()).toEqual([])
    expect(b.services.itemSyncState.isDirty(itemId)).toBe(false)
  })

  describe('rewrites', () => {
    async function refusedRewrite() {
      const { a, b, itemId } = await sharedItem()
      const other = await b.create('item-2', { title: 'other' })
      await b.sync()
      await a.editInSnapshotOnly(itemId, { theirs: 'only in the snapshot' })
      const rewrite = async () => {
        const result = await b.services.snapshotRewriter.request({ belowKeyVersion: await rotateKey(keys) })
        await b.services.orchestrator.shutdown()
        return result
      }
      return { b, itemId, other, rewrite }
    }

    it('fetches, merges and rewrites a refused item within the request', async () => {
      const { itemId, other, rewrite } = await refusedRewrite()

      const result = await rewrite()

      expect(result.failed).toEqual([])
      expect(new Set(result.succeeded)).toEqual(new Set([itemId, other]))
      expect(server.items.get(itemId)!.snapshot!.kver).toBe(keys.activeVersion)
      expect((await readFromServer(itemId)).theirs).toBe('only in the snapshot')
    })

    it('reports a refused item it can\'t merge as failed, and rewrites it later', async () => {
      const { b, itemId, other, rewrite } = await refusedRewrite()
      const restoreFetches = failFetches(itemId)

      expect(await rewrite()).toEqual({ succeeded: [other], failed: [{ itemId, error: expect.any(String) }] })
      expect(b.services.itemSyncState.isDirty(itemId)).toBe(true)

      restoreFetches()
      await b.manifestSync()
      await b.uploadSnapshots()
      expect(server.items.get(itemId)!.snapshot!.kver).toBe(keys.activeVersion)
      expect((await readFromServer(itemId)).theirs).toBe('only in the snapshot')
    })
  })

  describe('a snapshot that won\'t decrypt', () => {
    /** The server's snapshot of the item is damaged, and newer than the one B has merged */
    async function itemWithDamagedSnapshot() {
      const { a, b, itemId } = await sharedItem()
      await a.editInSnapshotOnly(itemId, { theirs: 'lost' })
      const stored = server.items.get(itemId)!
      stored.snapshot = damaged(stored.snapshot!)
      return { a, b, itemId, version: stored.version }
    }

    it('is replaced once it has been fetched and quarantined', async () => {
      const { b, itemId, version } = await itemWithDamagedSnapshot()
      await b.edit(itemId, { mine: 'from B' })
      await b.uploadSnapshots()
      expect(versionOf(itemId)).toBe(version)
      await b.poll()

      expect(versionOf(itemId)).toBe(version + 1)
      expect(await readFromServer(itemId)).toMatchObject({ mine: 'from B' })
      expect(await b.quarantined()).toEqual([])
    })

    it('is still replaced after a restart, without being fetched again', async () => {
      const { b, itemId, version } = await itemWithDamagedSnapshot()
      await b.manifestSync()
      expect(await b.quarantined()).toEqual([itemId])
      await b.crash()
      await b.start()
      failFetches(itemId)

      await b.edit(itemId, { mine: 'from B' })
      await b.uploadSnapshots()

      expect(versionOf(itemId)).toBe(version + 1)
      expect(await b.quarantined()).toEqual([])
    })

    it('is replaced by an edit whose snapshot hadn\'t gone up before a restart', async () => {
      const { b, itemId, version } = await itemWithDamagedSnapshot()
      await b.manifestSync()
      await b.edit(itemId, { mine: 'from B' })
      await b.poll()
      expect(await b.pending()).toEqual([])
      await b.restart()
      expect(await b.quarantined()).toEqual([itemId])
      expect(versionOf(itemId)).toBe(version)

      await b.uploadSnapshots()

      expect(versionOf(itemId)).toBe(version + 1)
      expect(await b.quarantined()).toEqual([])
      expect(await readFromNewDevice(itemId)).toMatchObject({ title: 'first', mine: 'from B' })
    })

    it('doesn\'t let an upload replace a newer one', async () => {
      const { a, b, itemId, version } = await itemWithDamagedSnapshot()
      await b.manifestSync()
      expect(await b.quarantined()).toEqual([itemId])
      // A replaces it with a good one, which holds a change B lacks
      await a.editInSnapshotOnly(itemId, { theirs: 'saved' })
      expect(versionOf(itemId)).toBe(version + 1)

      await b.edit(itemId, { mine: 'from B' })
      await b.uploadSnapshots()
      expect((await readFromServer(itemId)).theirs).toBe('saved')
      await b.poll()

      expect(await readFromServer(itemId)).toMatchObject({ theirs: 'saved', mine: 'from B' })
      expect(await b.quarantined()).toEqual([])
    })
  })

  describe('"Overwrite with local cache"', () => {
    /** B's copy is held after a failed "Replace from server", which left it without what only the server has */
    async function heldItem() {
      const { a, b, itemId } = await sharedItem()
      await a.editInSnapshotOnly(itemId, { theirs: 'only in the snapshot' })
      const version = versionOf(itemId)
      failFetches(itemId)
      await b.services.recoveryManager.quarantine(itemId, 'localDecryption', { code: 'decryptionFailed' })
      await expect(b.replaceFromServer(itemId)).rejects.toThrow(/could not be downloaded/)
      expect(b.services.itemSyncState.isHeld(itemId)).toBe(true)
      return { a, b, itemId, version }
    }

    it.each([
      ['', async () => {}],
      [', after a crash straight after it', async (b: Device) => {
        await b.crash()
        await b.start()
      }],
    ])('replaces a snapshot that was never fetched%s', async (_, afterwards) => {
      const { b, itemId, version } = await heldItem()

      await b.services.itemOperations.forceOverwriteRecoveryItem(itemId)
      await afterwards(b)
      await b.uploadSnapshots()

      expect(versionOf(itemId)).toBe(version + 1)
      expect(await readFromServer(itemId)).not.toHaveProperty('theirs')
      expect(await b.quarantined()).toEqual([])
    })

    it.each([
      ['won\'t decrypt', async () => {
        const { a, b, itemId } = await sharedItem()
        await a.editInSnapshotOnly(itemId, { theirs: 'lost' })
        const stored = server.items.get(itemId)!
        stored.snapshot = damaged(stored.snapshot!)
        await b.manifestSync()
        return { b, itemId, version: stored.version }
      }],
      ['couldn\'t be fetched to replace this device\'s copy', heldItem],
    ])('replaces a snapshot that %s, after a crash before the quarantine clears', async (_, quarantinedItem) => {
      const { b, itemId, version } = await quarantinedItem()
      expect(await b.quarantined()).toEqual([itemId])
      vi.spyOn(b.services.recoveryManager, 'unquarantine').mockRejectedValue(new Error('crashed'))
      await expect(b.services.itemOperations.forceOverwriteRecoveryItem(itemId)).rejects.toThrow('crashed')
      await b.crash()
      await b.start()
      expect(await b.quarantined()).toEqual([itemId])
      expect(versionOf(itemId)).toBe(version)

      await b.uploadSnapshots()

      expect(versionOf(itemId)).toBe(version + 1)
      expect(await readFromServer(itemId)).not.toHaveProperty('theirs')
      expect(await b.quarantined()).toEqual([])
    })

    it('merges a readable snapshot this device didn\'t know of, when only the log row was damaged', async () => {
      const { b, itemId } = await damagedRow()
      await b.edit(itemId, { mine: 'from B' })
      await dropDamagedRow(b, itemId)
      const version = versionOf(itemId)

      await b.services.itemOperations.forceOverwriteRecoveryItem(itemId)
      await b.uploadSnapshots()
      expect(versionOf(itemId)).toBe(version)
      await b.poll()

      expect(versionOf(itemId)).toBe(version + 1)
      expect(await readFromServer(itemId)).toMatchObject({ theirs: 'from A', mine: 'from B' })
      expect(await b.quarantined()).toEqual([])
      expect(await readFromNewDevice(itemId)).toMatchObject({ theirs: 'from A', mine: 'from B' })
    })

    it('holds the item instead when this session hasn\'t learnt the version, until that has merged', async () => {
      const { b, itemId, version } = await heldItem()
      await b.restart()

      await b.services.itemOperations.forceOverwriteRecoveryItem(itemId)
      await b.uploadSnapshots()

      expect(versionOf(itemId)).toBe(version)
      expect(b.services.itemSyncState.isHeld(itemId)).toBe(true)
      expect(b.services.itemSyncState.isDirty(itemId)).toBe(true)

      server.unfetchable = null
      await b.edit(itemId, { mine: 'from B' })
      await b.manifestSync()
      await b.uploadSnapshots()
      expect(await readFromServer(itemId)).toMatchObject({ theirs: 'only in the snapshot', mine: 'from B' })
    })

    /** Damages the server's snapshot of the item, so that no device can read it */
    function damageSnapshot(itemId: ItemId): void {
      const stored = server.items.get(itemId)!
      stored.snapshot = damaged(stored.snapshot!)
    }

    it('replaces a snapshot this device didn\'t know of once it turns out not to decrypt', async () => {
      const { a, b, itemId } = await sharedItem()
      await b.services.recoveryManager.quarantine(itemId, 'pullDecryption', { code: 'decryptionFailed' })
      await a.editInSnapshotOnly(itemId, { theirs: 'only in the snapshot' })
      damageSnapshot(itemId)
      const version = versionOf(itemId)

      await b.services.itemOperations.forceOverwriteRecoveryItem(itemId)
      await b.uploadSnapshots()
      expect(versionOf(itemId)).toBe(version)
      await b.poll()

      expect(versionOf(itemId)).toBe(version + 1)
      expect(await readFromServer(itemId)).toMatchObject({ title: 'first' })
      await vi.waitFor(async () => expect(await b.quarantined()).toEqual([]))
    })

    it('asks again before replacing one that won\'t decrypt, if this device gave up its own copy', async () => {
      const { b, itemId, version } = await heldItem()
      await b.restart()
      server.unfetchable = null
      damageSnapshot(itemId)

      await b.services.itemOperations.forceOverwriteRecoveryItem(itemId)
      await b.uploadSnapshots()
      await b.poll()
      expect(versionOf(itemId)).toBe(version)
      expect(await b.services.recoveryManager.listRecoveryItems())
        .toMatchObject([{ itemId, kind: 'snapshotDecryption', serverVersion: version }])

      await b.services.itemOperations.forceOverwriteRecoveryItem(itemId)
      await b.uploadSnapshots()
      expect(versionOf(itemId)).toBe(version + 1)
      expect(await b.quarantined()).toEqual([])
    })

    it('keeps a newer snapshot than the one the user gave up on', async () => {
      const { a, b, itemId, version } = await heldItem()
      await b.services.itemOperations.forceOverwriteRecoveryItem(itemId)
      server.unfetchable = null
      await a.editInSnapshotOnly(itemId, { newer: true })
      expect(versionOf(itemId)).toBe(version + 1)

      await b.edit(itemId, { mine: 'from B' })
      await b.uploadSnapshots()
      await b.poll()

      expect(await readFromServer(itemId)).toMatchObject({ newer: true, mine: 'from B' })
    })
  })

  it('logs how many uploads were refused and how they were settled, and no item content', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const { a, b, itemId } = await sharedItem()
    await a.edit(itemId, { theirs: 'secret' })
    await a.sync()
    info.mockClear()
    await b.edit(itemId, { mine: 'secret' })
    await b.uploadSnapshots()
    await a.editInSnapshotOnly(itemId, { theirs: 'more' })
    await b.edit(itemId, { mine: 'more' })
    await b.uploadSnapshots()

    const lines = info.mock.calls.filter(([message]) => String(message).includes('Snapshot uploads this session'))
      .filter(([, counts]) => (counts as { refused: number }).refused > 0)
    expect(lines.at(-1)![1]).toEqual({ sent: 3, refused: 2, settledByHeads: 1, neededFetch: 1 })
    expect(JSON.stringify(lines)).not.toMatch(/item-1|device-b|secret/)
  })
})
