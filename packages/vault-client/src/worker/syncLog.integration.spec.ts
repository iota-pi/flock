import * as Automerge from '@automerge/automerge/slim'
import type { MockInstance } from 'vitest'
import { FRESH_LOG_GAP_MS, MAX_INCREMENTAL_MESSAGE_BYTES, MAX_ITEM_SIZE_BYTES, type ItemId } from '@vault/shared'
import type { Keyring } from '../keys/Keyring'
import * as manualRecoveryStoreModule from '../shared/manualRecoveryStore'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'
import { getAutomergeDBName } from '../shared/localDatabaseNames'
import { clearSyncLogStorage, getSyncLogDatabaseName, SYNC_LOG_STORES } from '../shared/syncLogStorage'
import { clearSyncMetadataStorage } from '../shared/syncMetadataStorage'
import { deleteDatabase } from '../utils/deleteDatabase'
import { MAX_CONSECUTIVE_SNAPSHOT_FAILURES } from './SnapshotPusher'
import { SyncOrchestrator } from './SyncOrchestrator'
import { SyncLogDatabase } from './stores/SyncLogDatabase'
import { FakeVaultServer } from './__test__/FakeVaultServer'
import { toDocumentIdFromItemId } from './utils/automerge'
import { fence } from './__test__/crashFence'
import { createLinkedClient, gatewayResponse } from '../../test/vaultResponses'
import { createAccountKeys, Device, installLocalStorage, rotateKey } from './__test__/syncLogHarness'
import { seededRandom } from './__test__/testUtils'

const DAY = 24 * 60 * 60 * 1000
/** Past the puller's debounce on saving the log cursor */
const LOG_CURSOR_SAVE_DELAY_MS = 1500

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  for (let offset = 0; offset < length; offset += 65536) {
    crypto.getRandomValues(bytes.subarray(offset, Math.min(offset + 65536, length)))
  }
  return bytes
}

describe('sync log', () => {
  let server: FakeVaultServer
  let keys: Keyring
  const devices: Device[] = []

  async function startDevice(name: string, options?: ConstructorParameters<typeof Device>[3]): Promise<Device> {
    const device = new Device(name, server, keys, options)
    devices.push(device)
    return device.start()
  }

  /** What a device that starts once the log has expired reads, which has only snapshots to go on */
  async function readFromSnapshots(itemId: ItemId) {
    server.expireLog()
    const later = await startDevice('device-later')
    await later.poll()
    return later.read(itemId)
  }

  beforeEach(async () => {
    installLocalStorage()
    server = new FakeVaultServer()
    keys = await createAccountKeys()
  })

  afterEach(async () => {
    await Promise.all(devices.splice(0).map(device => device.context.session.isShutdown ? null : device.stop()))
  })

  it('delivers an edit from one device to another through the log', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    await a.poll()
    await b.poll()

    const itemId = await a.create('item-1', { title: 'first' })
    await a.poll()
    await b.poll()

    expect((await b.read(itemId))?.title).toBe('first')

    await b.edit(itemId, { title: 'second' })
    await b.poll()
    await a.poll()

    expect((await a.read(itemId))?.title).toBe('second')
    expect(server.head).toBe(2)
    expect(await a.pending()).toEqual([])
    expect(await b.pending()).toEqual([])
  })

  it('indexes an item pulled from the log, and tombstones it once deleted, with no app subscribed', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    await a.poll()
    await b.poll()

    const itemId = await a.create('item-1', { title: 'first' })
    await a.poll()
    await b.poll()

    expect(await b.liveIds()).toContain(itemId)

    await a.edit(itemId, { deleted: true })
    await a.poll()
    await b.poll()

    expect(await b.liveIds()).not.toContain(itemId)
    expect(await b.tombstoneIds()).toContain(itemId)
  })

  it('clears an item\'s quarantine once the log brings its delete, whatever its kind', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    const itemId = await a.create('item-1')
    await a.poll()
    await b.poll()
    await b.services.recoveryManager.quarantine(itemId, 'pushRefused', { code: 'pushRefused' })

    await a.edit(itemId, { deleted: true })
    await a.poll()
    await b.poll()

    expect(await b.quarantined()).toEqual([])
  })

  it('keeps an item pulled from the log indexed across a crash after the pull', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    await a.poll()
    await b.poll()

    const itemId = await a.create('item-1', { title: 'first' })
    await a.poll()
    await b.poll()
    await b.crash()
    await b.start()

    expect(await b.liveIds()).toContain(itemId)
    expect((await b.read(itemId))?.title).toBe('first')
  })

  // The debounced save used to store the docs itself, and forgot a row applied while it did
  it('keeps the stored cursor before a row whose doc failed to store, though a save overlapped its page', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    const itemId = await a.create('item-1', { title: 'first' })
    await a.sync()
    await b.sync()
    await new Promise(resolve => setTimeout(resolve, LOG_CURSOR_SAVE_DELAY_MS))
    await a.edit(itemId, { title: 'second' })
    await a.poll()
    expect(await b.poll()).toBe('success')

    // Any doc write by B's debounced save is held until the next page is done
    const docStore = b.services.docStore
    const flushToStorage = docStore.flushToStorage.bind(docStore)
    const held = Promise.withResolvers<void>()
    const flush = vi.spyOn(docStore, 'flushToStorage').mockImplementation(async ids => {
      await flushToStorage(ids)
      await held.promise
    })
    await new Promise(resolve => setTimeout(resolve, LOG_CURSOR_SAVE_DELAY_MS))
    flush.mockRestore()

    await a.edit(itemId, { title: 'third' })
    await a.poll()
    const allowDocWrites = b.failDocWrites()
    expect(await b.poll()).toBe('failure')
    expect(b.services.puller.hasImmediatePendingPulls()).toBe(false)
    allowDocWrites()
    held.resolve()
    await new Promise(resolve => setTimeout(resolve, LOG_CURSOR_SAVE_DELAY_MS))
    await b.crash()
    await b.start()

    expect((await b.read(itemId))?.title).toBe('second')
    expect(await b.storedLogCursor()).toBe(server.head - 1)
    expect(await b.poll()).toBe('success')
    expect((await b.read(itemId))?.title).toBe('third')
  })

  it('keeps pulled changes from being marked pending or pushed back', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    await a.poll()
    await b.poll()

    const itemId = await a.create('item-1', { title: 'first' })
    await a.poll()
    await b.poll()
    await b.poll()

    expect(await b.pending()).toEqual([])
    expect(server.rows.map(row => row.itemId)).toEqual([itemId])
  })

  it('neither resends nor pulls as another device\'s a push whose poll aborted after the server stored it', async () => {
    const a = await startDevice('device-a')
    await a.poll()
    await a.create('item-1', { title: 'first' })
    // As another tab taking over does, with the request already answered
    const controller = new AbortController()
    const pollLog = server.pollLog.bind(server)
    vi.spyOn(server, 'pollLog').mockImplementationOnce(input => {
      const output = pollLog(input)
      controller.abort()
      return output
    })
    const resolveQuarantines = vi.spyOn(a.services.recoveryManager, 'resolveQuarantines')

    expect(await a.services.poller.executePoll(controller.signal)).toBe('no-poll')
    expect(server.head).toBe(1)
    expect(await a.pending()).toEqual([])

    expect(await a.poll()).toBe('success')
    expect(server.head).toBe(1)
    expect(resolveQuarantines).not.toHaveBeenCalled()
  })

  it('resends pulled changes at most once from a device that was also editing', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    await a.poll()
    await b.poll()
    const itemId = await a.create('item-1', { title: 'first' })
    await a.sync()
    await b.sync()

    await a.edit(itemId, { title: 'from a' })
    await b.edit(itemId, { body: 'from b' })
    await a.poll()
    await b.poll()
    await a.poll()
    const rows = server.head
    await a.poll()
    await b.poll()

    expect(server.head).toBe(rows)
    expect(await a.read(itemId)).toMatchObject({ title: 'from a', body: 'from b' })
    expect(await b.read(itemId)).toMatchObject({ title: 'from a', body: 'from b' })
  })

  it('stops at a row that is not visible yet, then applies both in order', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    await a.poll()
    await b.poll()

    const first = await a.create('item-1', { title: 'one' })
    await a.poll()
    const second = await a.create('item-2', { title: 'two' })
    await a.poll()

    server.hiddenSeqs.add(1)
    expect(await b.poll()).toBe('success')

    expect(b.services.puller.cursor).toBe(0)
    expect(b.services.puller.hasImmediatePendingPulls()).toBe(false)
    expect(await b.read(second)).toBeNull()

    server.hiddenSeqs.clear()
    await b.poll()

    expect(b.services.puller.cursor).toBe(2)
    expect((await b.read(first))?.title).toBe('one')
    expect((await b.read(second))?.title).toBe('two')
    expect(b.services.manifestSyncManager.getDueAt(0)).not.toBe(0)
  })

  it('takes its own row for an echo, though another device\'s hidden row kept it off the page it was pushed with', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    await a.poll()
    await b.poll()
    const fromA = await a.create('item-1', { title: 'from a' })
    await a.poll()
    const fromB = await b.create('item-2', { title: 'from b' })
    const apply = vi.spyOn(b.services.docStore, 'applyIncomingChanges')

    server.hiddenSeqs.add(1)
    await b.poll()
    expect(await b.pending()).toEqual([])
    expect(b.services.puller.cursor).toBe(0)
    // Its snapshot doesn't wait for the gap
    await b.uploadSnapshots()
    expect(server.items.has(fromB)).toBe(true)

    server.hiddenSeqs.clear()
    await b.poll()

    expect(b.services.puller.cursor).toBe(2)
    expect(apply.mock.calls.map(([itemId]) => itemId)).toEqual([fromA])
    expect(server.head).toBe(2)
  })

  it('moves past a lost row, and heals the item from its snapshot in the same poll', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    const itemId = await a.create('item-1', { title: 'one' })
    await a.sync()
    await b.sync()

    await a.edit(itemId, { title: 'two' })
    await a.sync()
    await a.edit(itemId, { title: 'three' })
    await a.poll()
    const lost = server.head - 1
    server.loseRow(lost)
    // The row after the gap is old enough that the missing one can't still be in flight
    const later = server.clock() + FRESH_LOG_GAP_MS
    server.clock = () => later

    await b.poll()

    expect(b.services.puller.cursor).toBe(server.head)
    expect((await b.read(itemId))?.title).toBe('three')
  })

  it('reports its first status once its state has loaded, degraded if a row is parked', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    expect(b.context.statusManager['status']).toBe('idle')
    const itemId = await a.create('item-1', { title: 'one' })
    await a.poll()
    await a.edit(itemId, { title: 'two' })
    await a.poll()
    // B parks the edit's row, since its parent is in a row B never sees
    server.loseRow(1)
    server.items.clear()
    const later = server.clock() + FRESH_LOG_GAP_MS
    server.clock = () => later
    await b.poll()
    expect(await b.services.syncLogDatabase.getAll(SYNC_LOG_STORES.parked)).toHaveLength(1)

    await b.restart()

    expect(b.context.statusManager['status']).toBe('degraded')
  })

  it('counts every quarantined item', async () => {
    const a = await startDevice('device-a')
    for (let i = 0; i < 150; i += 1) {
      await manualRecoveryStoreModule.upsertManualRecoveryEntry(a.services.manualRecoveryStore, {
        itemId: `item-${i}` as ItemId, kind: 'snapshotFailure', detail: { code: 'unspecified' },
      })
    }

    expect(await a.context.countUnpushedChanges()).toEqual({ pendingItems: 0, quarantinedItems: 150 })
  })

  it('stores a quarantine made while the session stops, then closes the store for good', async () => {
    const a = await startDevice('device-a')
    const { recoveryManager, docs } = a.services
    const report = (id: string) => recoveryManager.quarantine(id as ItemId, 'localDecryption', { code: 'decryptionFailed' })
    const shutdownDocs = docs.shutdown.bind(docs)
    vi.spyOn(docs, 'shutdown').mockImplementation(async () => {
      await report('item-1')
      await shutdownDocs()
    })

    await a.stop()

    await expect(report('item-2')).rejects.toThrow('The manual recovery database is closed')
    await a.start()
    expect(await a.quarantined()).toEqual(['item-1'])
  })

  it('keeps the quarantines stored before a crash, and none reported after it', async () => {
    const a = await startDevice('device-a')
    const report = (id: string) => (
      a.services.recoveryManager.quarantine(id as ItemId, 'pushRefused', { code: 'pushRefused' })
    )
    await report('item-1')

    const crashing = a.crash()
    await expect(report('item-2')).rejects.toThrow('manual recovery database')
    await crashing
    await a.start()

    expect(await a.quarantined()).toEqual(['item-1'])
  })

  it('keeps a parked row across a reload and applies it once the snapshot arrives', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    const itemId = await a.create('item-1', { title: 'one' })
    await a.poll()
    await a.edit(itemId, { title: 'two' })
    await a.poll()
    // A row B can't apply: its parent is in a row B never sees
    server.loseRow(1)
    server.items.clear()
    const later = server.clock() + FRESH_LOG_GAP_MS
    server.clock = () => later
    await b.poll()
    expect(await b.read(itemId)).toBeNull()

    await b.restart()
    await a.edit(itemId, { title: 'three' })
    await a.uploadSnapshots()
    await b.poll()

    expect((await b.read(itemId))?.title).toBe('three')
  })

  it.each([
    ['after reading the log', (device: Device) => device.manifestSync()],
    // Catching up syncs the manifest before it reads the log
    ['before reading the log', async (device: Device) => {
      await device.services.puller.rewind()
      await device.poll()
    }],
  ])('applies a parked row in the poll that syncs the manifest %s, without asking for another', async (_when, sync) => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    const itemId = await a.create('item-1', { title: 'one' })
    await a.sync()
    const snapshot = server.items.get(itemId)!
    await a.edit(itemId, { title: 'two' })
    await a.poll()
    // B parks the edit's row, since its parent is in a row B never sees, and tries it again a minute later
    server.loseRow(1)
    server.items.clear()
    const later = server.clock() + FRESH_LOG_GAP_MS
    server.clock = () => later
    await b.poll()
    await b.poll()
    expect(await b.services.syncLogDatabase.getAll(SYNC_LOG_STORES.parked)).toHaveLength(1)

    server.items.set(itemId, snapshot)
    const flush = vi.mocked(b.services.orchestrator.flush)
    flush.mockClear()
    await sync(b)

    expect((await b.read(itemId))?.title).toBe('two')
    expect(await b.services.syncLogDatabase.getAll(SYNC_LOG_STORES.parked)).toEqual([])
    expect(flush).not.toHaveBeenCalled()
  })

  it('stores the doc a parked row heals before deleting the row, so a crash keeps its change', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    const itemId = await a.create('item-1', { title: 'one' })
    await a.sync()
    const snapshot = server.items.get(itemId)!
    await a.edit(itemId, { title: 'two' })
    await a.poll()
    // B parks the edit's row, since its parent is in a row B never sees, and stores its cursor past it
    server.loseRow(1)
    server.items.clear()
    const later = server.clock() + FRESH_LOG_GAP_MS
    server.clock = () => later
    await b.poll()
    expect(await b.read(itemId)).toBeNull()
    expect(b.services.puller.cursor).toBe(server.head)
    expect(await b.services.syncLogDatabase.getAll(SYNC_LOG_STORES.parked)).toHaveLength(1)
    await new Promise(resolve => setTimeout(resolve, LOG_CURSOR_SAVE_DELAY_MS))

    // The snapshot from before the edit arrives, and the parked row applies over it
    server.items.set(itemId, snapshot)
    await b.manifestSync()
    await b.poll()
    expect((await b.read(itemId))?.title).toBe('two')
    expect(await b.services.syncLogDatabase.getAll(SYNC_LOG_STORES.parked)).toEqual([])

    await b.crash()
    await b.start()
    await b.poll()
    expect((await b.read(itemId))?.title).toBe('two')
  })

  describe('snapshot coverage', () => {
    /**
     * Two devices with one item, where A's new change is hidden from B while B, on a build that doesn't
     * send base versions, uploads its own
     */
    async function raceSnapshots() {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'base' })
      await a.sync()
      await b.sync()

      await a.edit(itemId, { title: 'from a' })
      await b.edit(itemId, { body: 'from b' })
      await a.uploadSnapshots()
      server.hiddenSeqs.add(server.head)
      await server.withoutBaseVersions(() => b.uploadSnapshots())
      server.hiddenSeqs.clear()
      return { a, b, itemId }
    }

    it('uploads a dirty item in the poll of a manifest sync that finds nothing newer to merge', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'base' })
      await a.sync()
      const version = server.items.get(itemId)!.version
      await a.edit(itemId, { title: 'edited' })
      await a.poll()
      expect(server.items.get(itemId)!.version).toBe(version)

      await a.manifestSync()

      expect(server.items.get(itemId)!.version).toBe(version + 1)
      expect(a.services.itemSyncState.isDirty(itemId)).toBe(false)
    })

    it('heals a snapshot that replaced another device\'s at the replaced author\'s manifest sync (S2)', async () => {
      const { a, itemId } = await raceSnapshots()
      await a.poll()

      await a.manifestSync()
      await a.uploadSnapshots()

      server.expireLog()
      const c = await startDevice('device-c')
      await c.poll()
      expect(await c.read(itemId)).toMatchObject({ title: 'from a', body: 'from b' })
    })

    it('still heals it after a crash straight after the base version is saved (S2)', async () => {
      const { a, itemId } = await raceSnapshots()
      await a.poll()
      const version = server.items.get(itemId)!.version
      const state = a.services.itemSyncState
      const recordMerged = state.recordMerged.bind(state)
      const spy = vi.spyOn(state, 'recordMerged').mockImplementation(async merged => {
        await recordMerged(merged)
        fence(a.name)
      })

      await a.manifestSync()
      expect(spy).toHaveBeenCalledWith([expect.objectContaining({ itemId, version })])
      await a.crash()
      await a.start()

      // The stored version says A is up to date, so only the dirty flag says it owes a snapshot
      expect(a.services.itemSyncState.getBaseVersion(itemId)).toBe(version)
      expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)
      await a.uploadSnapshots()

      server.expireLog()
      const c = await startDevice('device-c')
      await c.poll()
      expect(await c.read(itemId)).toMatchObject({ title: 'from a', body: 'from b' })
    })

    it('never builds a snapshot holding what the log lacks (S1)', async () => {
      const a = await startDevice('device-a')
      await a.poll()
      const itemId = await a.create('item-1', { title: 'base' })

      await a.uploadSnapshots()

      expect(server.rows.map(row => row.itemId)).toEqual([itemId])
      expect(server.items.get(itemId)?.version).toBe(1)
    })

    it('uploads for an author that never comes back, once it has had a day', async () => {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'base' })
      await a.sync()
      await b.sync()
      await a.edit(itemId, { title: 'author gone' })
      await a.poll()
      await a.stop()
      await b.poll()

      await b.manifestSync()
      await b.uploadSnapshots()
      expect(server.items.get(itemId)?.version).toBe(1)

      const later = Date.now() + SYNC_TIMEOUTS.pulledChangesGrace + 1000
      vi.spyOn(Date, 'now').mockReturnValue(later)
      await b.manifestSync()
      await b.uploadSnapshots()
      expect(server.items.get(itemId)?.version).toBe(2)

      server.expireLog()
      const c = await startDevice('device-c')
      await c.poll()
      expect((await c.read(itemId))?.title).toBe('author gone')

      // Confirmed now, so it's forgotten
      await b.manifestSync()
      expect(b.services.itemSyncState.listUnconfirmedPulls().size).toBe(0)
    })

    it('forgets pulled changes to an item that was deleted before any snapshot confirmed them', async () => {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'base' })
      await a.sync()
      await b.sync()
      await a.edit(itemId, { title: 'unconfirmed' })
      await a.poll()
      await b.poll()
      expect(b.services.itemSyncState.listUnconfirmedPulls().has(itemId)).toBe(true)

      await a.edit(itemId, { deleted: true })
      await a.sync()
      await b.manifestSync()

      expect(server.items.get(itemId)?.deleted).toBe(true)
      expect(b.services.itemSyncState.listUnconfirmedPulls().size).toBe(0)
    })
  })

  describe('switching tabs', () => {
    it.each([
      { clean: true, label: 'stops' },
      { clean: false, label: 'was frozen' },
    ])('pushes an edit made just before the switch from the new tab, when the old one $label', async ({ clean }) => {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await b.sync()

      await a.edit(itemId, { title: 'just before the switch' })
      // A frozen tab is closed with only what it had stored, which includes the edit and its mark
      expect(await a.pending()).toEqual([itemId])

      await a.takeOver({ clean })
      await a.poll()
      await b.poll()

      expect((await b.read(itemId))?.title).toBe('just before the switch')
      expect(await a.pending()).toEqual([])
    })

    it.each([
      { clean: true, label: 'stops' },
      { clean: false, label: 'was frozen' },
    ])('uploads the snapshots the old tab owed, when it $label', async ({ clean }) => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await a.edit(itemId, { title: 'second' })
      await a.poll()
      expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)
      expect(server.items.get(itemId)?.version).toBe(1)

      await a.takeOver({ clean })

      // The new tab's startup audit finds the dirty flag the acknowledgement saved
      expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)
      await a.uploadSnapshots()
      expect(server.items.get(itemId)?.version).toBe(2)
      expect(a.services.itemSyncState.isDirty(itemId)).toBe(false)
    })

    // The displaced tab's UI stays live until its engine has stopped, which waits for the poll in flight
    it('marks an edit made while the displaced tab waits for its poll, and the new tab pushes it', async () => {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await b.sync()
      expect(await a.pending()).toEqual([])

      // A's poll is held at the server, so the takeover's shutdown waits on it
      const pollLog = server.pollLog.bind(server)
      let reachServer!: () => void
      const reached = new Promise<void>(resolve => { reachServer = resolve })
      let release!: () => void
      const held = new Promise<void>(resolve => { release = resolve })
      vi.spyOn(server, 'pollLog').mockImplementationOnce(input => {
        reachServer()
        return held.then(() => pollLog(input)) as unknown as ReturnType<typeof pollLog>
      })
      const polling = a.services.orchestrator.pollNow()
      await reached

      const stopping = a.stop()
      await a.edit(itemId, { title: 'during the takeover' })
      release()
      await polling
      await stopping

      await a.start()
      expect((await a.read(itemId))?.title).toBe('during the takeover')
      expect(await a.pending()).toEqual([itemId])
      await a.sync()
      await b.poll()
      expect((await b.read(itemId))?.title).toBe('during the takeover')
      expect(await a.pending()).toEqual([])
    })

    it(`keeps the new tab's cursor and base versions through a late write from the displaced one`, async () => {
      const displaced = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await displaced.create('item-1', { title: 'first' })
      await displaced.sync()
      await b.sync()
      await new Promise(resolve => setTimeout(resolve, LOG_CURSOR_SAVE_DELAY_MS))

      // The old tab pulls a row, and is frozen before its debounced save of the cursor runs
      await b.edit(itemId, { title: 'second' })
      await b.poll()
      await displaced.poll()
      const staleCursor = displaced.services.puller.cursor

      // The new tab takes over on the same storage and moves on past the old one
      const active = await startDevice('device-a')
      await b.edit(itemId, { title: 'third' })
      await b.sync()
      await active.poll()
      await active.manifestSync()
      await new Promise(resolve => setTimeout(resolve, LOG_CURSOR_SAVE_DELAY_MS))
      const cursor = active.services.puller.cursor
      const baseVersion = active.services.itemSyncState.getBaseVersion(itemId)
      expect(cursor).toBeGreaterThan(staleCursor)
      expect(baseVersion).toBe(server.items.get(itemId)?.version)

      // The old tab thaws, handles the takeover, and saves what it had as it stops
      await displaced.stop()

      expect(active.services.puller.cursor).toBe(cursor)
      expect(active.services.itemSyncState.getBaseVersion(itemId)).toBe(baseVersion)
      await active.services.itemSyncState.save()
      // The next row moves the stored cursor past the stale one again
      await b.edit(itemId, { title: 'fourth' })
      await b.poll()
      await active.poll()
      await active.stop()

      const reopened = await startDevice('device-a')
      expect(reopened.services.puller.cursor).toBe(server.head)
      expect(reopened.services.itemSyncState.getBaseVersion(itemId)).toBe(baseVersion)
      expect((await reopened.read(itemId))?.title).toBe('fourth')
      expect(await reopened.pending()).toEqual([])
      expect(await reopened.quarantined()).toEqual([])
    })
  })

  describe('dirty on acknowledgement', () => {
    it(`pushes and uploads an unpushed edit before counting unsynced changes`, async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      const version = server.items.get(itemId)!.version
      await a.edit(itemId, { title: 'second' })
      expect(a.services.itemSyncState.isDirty(itemId)).toBe(false)

      expect(await a.context.getUnsyncedChanges()).toEqual({ pendingItems: 0, quarantinedItems: 0 })
      expect(server.items.get(itemId)?.version).toBe(version + 1)
    })

    it('keeps an acknowledged item pending when its records fail to save, and snapshots it after a crash', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      const version = server.items.get(itemId)!.version
      await a.edit(itemId, { title: 'second' })
      const rows = server.rows.length

      a.failNextStateSave()
      await a.poll()
      expect(server.rows).toHaveLength(rows + 1)
      expect(await a.pending()).toEqual([itemId])

      await a.crash()
      await a.start()
      expect(await a.pending()).toEqual([itemId])

      await a.sync()
      expect(await a.pending()).toEqual([])
      expect(server.items.get(itemId)?.version).toBe(version + 1)
      server.expireLog()
      const b = await startDevice('device-b')
      await b.poll()
      expect((await b.read(itemId))?.title).toBe('second')
    })

    it('keeps an acknowledged edit pending until its doc is stored', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      const rows = server.rows.length

      // The doc can't be stored (a full disk, say) while the edit is pushed and the cursor's save comes due
      a.failDocWrites()
      await a.edit(itemId, { title: 'second' })
      await a.poll()
      expect(server.rows).toHaveLength(rows + 1)
      expect(await a.pending()).toEqual([itemId])
      await new Promise(resolve => setTimeout(resolve, LOG_CURSOR_SAVE_DELAY_MS))
      await a.crash()
      await a.start()

      // The mark stayed, and the cursor stayed before the device's own row, so it reads the row back
      expect((await a.read(itemId))?.title).toBe('first')
      expect(await a.pending()).toEqual([itemId])
      expect(a.services.puller.cursor).toBeLessThan(server.head)
      await a.sync()
      expect((await a.read(itemId))?.title).toBe('second')
      expect(await a.pending()).toEqual([])

      // The snapshot it uploads holds the edit
      server.expireLog()
      const b = await startDevice('device-b')
      await b.poll()
      expect((await b.read(itemId))?.title).toBe('second')
    })
  })

  describe('uploading snapshots at the manifest sync', () => {
    const HOUR = SYNC_TIMEOUTS.manifestSyncInterval

    /** A has pushed an edit whose snapshot it still owes. `advance` moves the clock on from its last manifest sync. */
    async function editOwingSnapshot() {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.manifestSync()
      expect(a.services.itemSyncState.isDirty(itemId)).toBe(false)
      const syncedAt = Date.now()
      const now = vi.spyOn(Date, 'now')
      const advance = (ms: number) => { now.mockReturnValue(syncedAt + ms) }
      await a.edit(itemId, { title: 'second' })
      expect(await a.poll()).toBe('success')
      expect(await a.pending()).toEqual([])
      const { version } = server.items.get(itemId)!
      const fetchManifest = vi.spyOn(server, 'fetchManifest')
      const expectOwed = () => {
        expect(server.items.get(itemId)!.version).toBe(version)
        expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)
      }
      const expectUploaded = async () => {
        expect(server.items.get(itemId)!.version).toBe(version + 1)
        expect(a.services.itemSyncState.isDirty(itemId)).toBe(false)
        expect((await readFromSnapshots(itemId))?.title).toBe('second')
      }
      return { a, advance, fetchManifest, expectOwed, expectUploaded }
    }

    it.each([
      ['in the same session', async () => {}],
      ['after a restart', (a: Device) => a.restart()],
      ['after a restart and a crash', async (a: Device) => {
        await a.restart()
        await a.crash()
        await a.start()
      }],
    ])('leaves an edit\'s snapshot to the next manifest sync, %s', async (_, meanwhile) => {
      const { a, advance, fetchManifest, expectOwed, expectUploaded } = await editOwingSnapshot()
      expectOwed()

      await meanwhile(a)
      for (const elapsed of [0, HOUR / 2, HOUR - 60_000]) {
        advance(elapsed)
        expect(await a.poll()).toBe('success')
        expectOwed()
      }
      expect(fetchManifest).not.toHaveBeenCalled()

      advance(HOUR)
      expect(await a.poll()).toBe('success')
      expect(fetchManifest).toHaveBeenCalledTimes(1)
      await expectUploaded()
    })

    it('uploads at the first poll after a quota deferral that began before the manifest sync', async () => {
      const { a, advance, fetchManifest, expectOwed, expectUploaded } = await editOwingSnapshot()
      advance(HOUR - 60_000)
      a.context.session.outboundQuota.defer()

      advance(HOUR)
      expect(await a.poll()).toBe('success')
      expect(fetchManifest).toHaveBeenCalledTimes(1)
      expectOwed()

      advance(HOUR - 60_000 + SYNC_TIMEOUTS.outboundQuotaRetry)
      expect(await a.poll()).toBe('success')
      expect(fetchManifest).toHaveBeenCalledTimes(1)
      await expectUploaded()
    })

    it('uploads again after the deferral when the server refuses the upload for the storage quota', async () => {
      const { a, advance, fetchManifest, expectOwed, expectUploaded } = await editOwingSnapshot()
      server.isOverStorageQuota = true
      advance(HOUR)
      expect(await a.poll()).toBe('success')
      expectOwed()

      server.isOverStorageQuota = false
      advance(HOUR + SYNC_TIMEOUTS.outboundQuotaRetry - 1)
      expect(await a.poll()).toBe('success')
      expectOwed()

      advance(HOUR + SYNC_TIMEOUTS.outboundQuotaRetry)
      expect(await a.poll()).toBe('success')
      expect(fetchManifest).toHaveBeenCalledTimes(1)
      await expectUploaded()
    })

    it('uploads at the next poll after an upload failed, without another manifest sync', async () => {
      const { a, advance, fetchManifest, expectOwed, expectUploaded } = await editOwingSnapshot()
      vi.spyOn(server, 'putSnapshots').mockImplementationOnce(() => { throw new TypeError('Failed to fetch') })
      advance(HOUR)
      expect(await a.poll()).toBe('failure')
      expectOwed()

      expect(await a.poll()).toBe('success')
      expect(fetchManifest).toHaveBeenCalledTimes(1)
      await expectUploaded()
    })
  })

  describe('both outbound loops', () => {
    /** Device A with an edit that the log and a snapshot both still have to carry, and device B */
    async function editToSend() {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await b.sync()
      await a.edit(itemId, { title: 'second' })
      return { a, b, itemId, rows: server.rows.length, version: server.items.get(itemId)!.version }
    }

    async function expectHeld(a: Device, itemId: ItemId, rows: number, version: number) {
      expect(await a.pending()).toEqual([itemId])
      // Only the push's acknowledgement makes the item owe a snapshot
      expect(a.services.itemSyncState.isDirty(itemId)).toBe(false)
      expect(server.rows).toHaveLength(rows)
      expect(server.items.get(itemId)?.version).toBe(version)
      expect(await a.services.recoveryManager.listRecoveryItems()).toEqual([])
    }

    async function expectDelivered(a: Device, b: Device, itemId: ItemId, rows: number, version: number) {
      expect(await a.poll()).toBe('success')
      await a.uploadSnapshots()
      expect(await a.pending()).toEqual([])
      expect(a.services.itemSyncState.isDirty(itemId)).toBe(false)
      expect(server.rows).toHaveLength(rows + 1)
      expect(server.items.get(itemId)?.version).toBe(version + 1)
      await b.poll()
      expect((await b.read(itemId))?.title).toBe('second')
    }

    it('holds an edit on both while the session is rejected, quarantining nothing, and sends it once it is back', async () => {
      const { a, b, itemId, rows, version } = await editToSend()
      server.rejectsSessions = true

      expect(await a.poll()).toBe('auth-failure')
      expect(await a.uploadSnapshots()).toBeUndefined()
      await expectHeld(a, itemId, rows, version)

      server.rejectsSessions = false
      await expectDelivered(a, b, itemId, rows, version)
    })

    it('holds a push over the log quota, and the snapshot behind it, without failing the poll', async () => {
      const { a, b, itemId, rows, version } = await editToSend()
      server.isOverLogQuota = true

      expect(await a.poll()).toBe('success')
      expect(a.context.session.outboundQuota.isDeferred()).toBe(true)
      await a.uploadSnapshots()
      await expectHeld(a, itemId, rows, version)

      server.isOverLogQuota = false
      await expectDelivered(a, b, itemId, rows, version)
    })

    // The quota is the account's, so every device with an edit to push would otherwise stop syncing.
    // One deferral holds every outbound write, so the snapshot it owes waits too.
    it('keeps pulling, holding its pushes and the snapshots it owes, while a push is over the log quota', async () => {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await b.sync()
      // An item A has pushed whose snapshot it still owes, and one B has pushed that A hasn't read
      const owedId = await a.create('item-2', { title: 'owed' })
      await a.poll()
      expect(a.services.itemSyncState.isDirty(owedId)).toBe(true)
      expect(server.items.has(owedId)).toBe(false)
      const newId = await b.create('item-3', { title: 'from b' })
      await b.poll()
      await a.edit(itemId, { title: 'second' })
      const rows = server.rows.length
      const version = server.items.get(itemId)!.version

      server.isOverLogQuota = true
      expect(await a.poll()).toBe('success')
      // As a manifest sync asks, which waits a deferral out
      a.services.snapshotSchedule.requestNow()
      expect(await a.poll()).toBe('success')

      expect((await a.read(newId))?.title).toBe('from b')
      expect(server.items.has(owedId)).toBe(false)
      expect(a.services.itemSyncState.isDirty(owedId)).toBe(true)
      expect(await a.pending()).toEqual([itemId])
      expect(server.rows).toHaveLength(rows)
      expect(await a.quarantined()).toEqual([])

      server.isOverLogQuota = false
      // A flush, as for the page closing, lifts the deferral
      await a.uploadSnapshots()
      await a.sync()
      expect(await a.pending()).toEqual([])
      expect(server.items.get(itemId)?.version).toBe(version + 1)
      await b.poll()
      expect((await b.read(itemId))?.title).toBe('second')
      expect((await b.read(owedId))?.title).toBe('owed')
    })

    it('pushes to the log over the storage quota, holding only the snapshot, unquarantined', async () => {
      const { a, b, itemId, rows, version } = await editToSend()
      server.isOverStorageQuota = true

      expect(await a.poll()).toBe('success')
      await a.uploadSnapshots()

      expect(await a.pending()).toEqual([])
      expect(server.rows).toHaveLength(rows + 1)
      expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)
      expect(server.items.get(itemId)?.version).toBe(version)
      expect(await a.services.recoveryManager.listRecoveryItems()).toEqual([])
      await b.poll()
      expect((await b.read(itemId))?.title).toBe('second')

      // One deferral holds every outbound write: a later edit isn't pushed either, but pulls go on
      await a.edit(itemId, { title: 'third' })
      await b.edit(itemId, { title: 'from b' })
      await b.poll()
      expect(await a.poll()).toBe('success')
      expect(await a.pending()).toEqual([itemId])
      expect(server.rows).toHaveLength(rows + 2)
      expect(await a.services.recoveryManager.listRecoveryItems()).toEqual([])

      server.isOverStorageQuota = false
      await a.uploadSnapshots()
      expect(await a.pending()).toEqual([])
      expect(a.services.itemSyncState.isDirty(itemId)).toBe(false)
      expect(server.items.get(itemId)?.version).toBe(version + 1)
    })

    it('holds an edit on both while offline, sending nothing, and sends it once back online', async () => {
      const { a, b, itemId, rows, version } = await editToSend()
      // First the server can't be reached, then the device knows it is offline
      server.isDown = true
      expect(await a.poll()).toBe('failure')
      await a.uploadSnapshots()
      await expectHeld(a, itemId, rows, version)
      a.context.setOnlineState(false)
      const pollLog = vi.spyOn(server, 'pollLog')
      const putSnapshots = vi.spyOn(server, 'putSnapshots')

      expect(await a.poll()).toBe('no-poll')
      await a.uploadSnapshots()
      expect(pollLog).not.toHaveBeenCalled()
      expect(putSnapshots).not.toHaveBeenCalled()
      await expectHeld(a, itemId, rows, version)

      server.isDown = false
      a.context.setOnlineState(true)
      await expectDelivered(a, b, itemId, rows, version)
    })
  })

  describe('an edit flushed while the tab can\'t poll', () => {
    /** Device A on the orchestrator's own schedule, which the harness otherwise leaves out */
    async function startPollingDevice() {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      vi.mocked(SyncOrchestrator.prototype.flush).mockRestore()
      vi.mocked(SyncOrchestrator.prototype.onOnlineStateChange).mockRestore()
      return { a, itemId, rows: server.rows.length, executePoll: vi.spyOn(a.services.poller, 'executePoll') }
    }

    /** Waits for the first poll back to finish, which leaves the next one to the cadence */
    async function expectOnePollPushed(a: Device, rows: number, executePoll: MockInstance) {
      await vi.waitFor(() => {
        expect(a.services.orchestrator['pollState'].phase).toMatchObject({ kind: 'waiting', reason: 'cadence' })
      })
      expect(executePoll).toHaveBeenCalledTimes(1)
      expect(await a.pending()).toEqual([])
      expect(server.rows).toHaveLength(rows + 1)
    }

    it('is pushed by the first poll back online', async () => {
      const { a, itemId, rows, executePoll } = await startPollingDevice()
      a.setOnline(false)
      await a.edit(itemId, { title: 'second' })
      // The batched flush fires, and can't poll
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(executePoll).not.toHaveBeenCalled()
      expect(await a.pending()).toEqual([itemId])

      a.setOnline(true)
      await expectOnePollPushed(a, rows, executePoll)
    })

    it('is pushed by the first poll after an auth pause', async () => {
      const { a, itemId, rows, executePoll } = await startPollingDevice()
      server.rejectsSessions = true
      await a.services.orchestrator.pollNow()
      expect(a.services.orchestrator.isAuthPaused).toBe(true)
      executePoll.mockClear()

      server.rejectsSessions = false
      await a.edit(itemId, { title: 'second' })
      await expectOnePollPushed(a, rows, executePoll)
    })
  })

  describe('requests a gateway answers itself', () => {
    const MORE_POLLS_THAN_QUARANTINE_AN_ITEM = 6

    /** Answers a procedure's requests with a gateway's error. Returns a function that lets them through again. */
    function answerWith(procedure: 'pollLog' | 'putSnapshots', respond: () => Response): () => void {
      const client = createLinkedClient(async () => respond())
      // The fake's methods answer at once, but its tRPC client awaits them, so they can return a promise
      const spy = procedure === 'pollLog'
        ? vi.spyOn(server, 'pollLog').mockImplementation(input => client.sync.pollLog.mutate(input) as never)
        : vi.spyOn(server, 'putSnapshots').mockImplementation(input => client.items.putSnapshots.mutate(input) as never)
      return () => spy.mockRestore()
    }

    it.each([
      ['JSON', () => gatewayResponse(503, 'Service Unavailable')],
      ['an HTML page', () => new Response('<html><head><title>Service Unavailable</title></head></html>', { status: 503 })],
    ])('fails the poll on a 503 with %s for snapshot uploads, quarantining nothing, and uploads once it has passed', async (_, respond) => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      const letThrough = answerWith('putSnapshots', respond)

      for (let i = 0; i < MORE_POLLS_THAN_QUARANTINE_AN_ITEM; i += 1) {
        a.services.snapshotSchedule.requestNow()
        expect(await a.poll()).toBe('failure')
      }
      expect(await a.quarantined()).toEqual([])
      expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)

      letThrough()
      a.services.snapshotSchedule.requestNow()
      expect(await a.poll()).toBe('success')
      expect(server.items.has(itemId)).toBe(true)
    })

    it('reports a rejected session on a 401 for snapshot uploads, quarantining nothing', async () => {
      const a = await startDevice('device-a')
      await a.create('item-1', { title: 'first' })
      answerWith('putSnapshots', () => gatewayResponse(401, 'Unauthorized'))

      for (let i = 0; i < MORE_POLLS_THAN_QUARANTINE_AN_ITEM; i += 1) {
        a.services.snapshotSchedule.requestNow()
        expect(await a.poll()).toBe('auth-failure')
      }
      expect(await a.quarantined()).toEqual([])
    })

    it.each(['pollLog', 'putSnapshots'] as const)('defers outbound writes on a 429 for %s, quarantining nothing', async procedure => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      answerWith(procedure, () => gatewayResponse(429, 'Too Many Requests'))

      a.services.snapshotSchedule.requestNow()
      await a.poll()

      expect(a.context.session.outboundQuota.isDeferred()).toBe(true)
      expect(await a.quarantined()).toEqual([])
      expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)
    })

    it('quarantines an item whose push gets a 413, and syncs it when retried', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      const letThrough = answerWith('pollLog', () => gatewayResponse(413, 'Request Entity Too Large'))

      await a.poll()
      expect((await a.services.recoveryManager.listRecoveryItems()).map(entry => entry.kind)).toEqual(['pushRefused'])

      letThrough()
      await a.sync()
      expect(server.items.has(itemId)).toBe(false)
      expect(a.services.snapshotSchedule.isDue()).toBe(false)

      await a.services.itemRecoveryService.retryRecoveryItem(itemId)
      await a.sync()
      expect(server.items.has(itemId)).toBe(true)
      expect(await a.pending()).toEqual([])
      expect(await a.quarantined()).toEqual([])
    })

    it('syncs a refused item in the next session if the server then takes it', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      const letThrough = answerWith('pollLog', () => gatewayResponse(413, 'Request Entity Too Large'))
      await a.poll()
      letThrough()

      await a.restart()
      await a.sync()

      expect(server.items.has(itemId)).toBe(true)
      expect(await a.pending()).toEqual([])
      await vi.waitFor(async () => expect(await a.quarantined()).toEqual([]))
    })

    // Its pending mark is all this build goes by
    it('pushes an item that an older build left for its snapshot to deliver', async () => {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.stop()
      const db = new SyncLogDatabase('device-a')
      await db.update<Record<string, unknown>>(SYNC_LOG_STORES.items, [itemId], record => ({ ...record, dirty: true, snapshotOnly: true }))
      await db.close()

      await a.start()
      await a.sync()
      await b.poll()

      expect((await b.read(itemId))?.title).toBe('first')
      expect(await a.pending()).toEqual([])
      expect(server.items.has(itemId)).toBe(true)
    })
  })

  it('pushes and uploads everything in the one poll of a full resync, quarantined items too', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    /** Leaves the item as repeated snapshot failures do: in the log, and out of the queue */
    const quarantine = async (itemId: ItemId) => {
      a.services.snapshotSchedule.deleteDirtyItem(itemId)
      await a.services.recoveryManager.quarantine(itemId, 'snapshotFailure', { code: 'snapshotFailed', stage: 'upload' })
    }
    const edited = await a.create('item-1', { title: 'first' })
    const stale = await a.create('item-2', { title: 'first' })
    await a.sync()
    await a.edit(stale, { title: 'latest' })
    const neverUploaded = await a.create('item-3', { title: 'latest' })
    await a.poll()
    await quarantine(stale)
    await quarantine(neverUploaded)
    await a.edit(edited, { title: 'latest' })
    const executePoll = vi.spyOn(a.services.poller, 'executePoll')

    try {
      expect(await a.context.fullResync()).toBe(true)
    } finally {
      // It would go on polling on its own schedule
      await a.services.orchestrator.shutdown()
    }

    expect(executePoll).toHaveBeenCalledTimes(1)
    expect(a.services.itemSyncState.listDirty()).toEqual([])
    await vi.waitFor(async () => expect(await a.quarantined()).toEqual([]))
    await b.poll()
    for (const itemId of [edited, stale, neverUploaded]) {
      const snapshot = Automerge.load(await keys.decryptBytes(server.items.get(itemId)!.snapshot!, itemId))
      expect(snapshot).toMatchObject({ title: 'latest' })
      expect((await b.read(itemId))?.title).toBe('latest')
    }
    // Merging the stale snapshot marks its item pending, which asks for a poll itself, but nothing is left to send
    const { head } = server
    await a.poll()
    expect(server.head).toBe(head)
    expect(await a.pending()).toEqual([])
  })

  describe('rule 4: a poll that threw reports failure', () => {
    // A failed snapshot request is logged and retried later, so these fail reading local storage

    it('when healing throws, and heals on the next poll', async () => {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'one' })
      await a.sync()
      await b.sync()
      await a.edit(itemId, { title: 'two' })
      await a.sync()
      await a.edit(itemId, { title: 'three' })
      await a.poll()
      server.loseRow(server.head - 1)
      const later = server.clock() + FRESH_LOG_GAP_MS
      server.clock = () => later
      const heal = vi.spyOn(b.services.itemReconciler, 'runDue')
      vi.spyOn(b.services.docStore, 'getMissingDeps').mockRejectedValueOnce(new Error('IndexedDB read failed'))

      expect(await b.poll()).toBe('failure')
      expect(heal).toHaveBeenCalled()
      expect(b.services.puller.cursor).toBe(server.head)

      expect(await b.poll()).toBe('success')
      expect((await b.read(itemId))?.title).toBe('three')
    })

    it('when applying a page throws, and leaves the cursor for the next poll to read it again', async () => {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      await b.poll()
      const itemId = await a.create('item-1', { title: 'first' })
      await a.poll()
      vi.spyOn(b.services.itemReconciler, 'onLogEntry').mockImplementationOnce(() => { throw new Error('Applying the page failed') })

      expect(await b.poll()).toBe('failure')

      expect(await b.poll()).toBe('success')
      expect((await b.read(itemId))?.title).toBe('first')
      expect(b.services.puller.cursor).toBe(server.head)
    })

    // Its name is the one a cancelled poll's error has. The sync stays requested, so without a backoff
    // the next poll would start at once.
    it('when the browser aborts a requested manifest sync\'s storage write, and backs off', async () => {
      const a = await startDevice('device-a')
      const { indexManager, manifestSyncManager, orchestrator, poller } = a.services
      const executePoll = vi.spyOn(poller, 'executePoll')
      vi.spyOn(indexManager, 'updateLastManifestSyncTime')
        .mockRejectedValueOnce(new DOMException('The transaction was aborted', 'AbortError'))
      manifestSyncManager.request()

      expect(await orchestrator.pollNow()).toBe(false)

      expect(await executePoll.mock.results[0].value).toBe('failure')
      expect(orchestrator['pollState']).toMatchObject({ attempt: 1, phase: { kind: 'waiting', reason: 'backoff' } })
      expect(manifestSyncManager.lastResult).toBeUndefined()

      expect(await orchestrator.pollNow()).toBe(true)
      expect(manifestSyncManager.lastResult).toEqual({ success: true })
    })
  })

  describe('replacing an item from the server', () => {
    /** B holds two items A created, and the server's copy of `broken` no longer decrypts */
    async function startWithBrokenItem() {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'from the server' })
      const broken = await a.create('item-2', { title: 'broken' })
      await a.sync()
      await b.sync()
      await b.manifestSync()
      const stored = server.items.get(broken)!
      const cipher = stored.snapshot!.cipher
      stored.snapshot = { ...stored.snapshot!, cipher: `${cipher[0] === 'A' ? 'B' : 'A'}${cipher.slice(1)}` }
      await b.services.recoveryManager.quarantine(
        broken,
        'snapshotDecryption',
        { code: 'decryptionFailed' },
        { serverVersion: stored.version },
      )
      await b.restart({ unreadable: [itemId, broken] })
      return { b, itemId, broken }
    }

    it('restores the item though another quarantined item fails to download', async () => {
      const { b, itemId, broken } = await startWithBrokenItem()
      await b.services.recoveryManager.quarantine(itemId, 'localDecryption', { code: 'decryptionFailed' })

      await b.services.itemRecoveryService.replaceFromServer(itemId)

      expect((await b.read(itemId))?.title).toBe('from the server')
      expect(await b.quarantined()).toEqual([broken])
    })

    it('keeps the item quarantined when its own copy fails to download', async () => {
      const { b, broken } = await startWithBrokenItem()

      await expect(b.services.itemRecoveryService.replaceFromServer(broken)).rejects.toThrow(/could not be downloaded/)

      expect(await b.quarantined()).toEqual([broken])
    })

    /** A's item is "first" in its snapshot and "second" in the log, whose cursor A has saved past both rows. A can't read its copy. */
    async function editedSinceSnapshot() {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await a.edit(itemId, { title: 'second' })
      await a.poll()
      await a.restart({ unreadable: [itemId] })
      expect(await a.storedLogCursor()).toBe(server.head)
      expect(await a.pending()).toEqual([])
      return { a, itemId }
    }

    it('keeps an edit that is in the log but in no snapshot yet', async () => {
      const { a, itemId } = await editedSinceSnapshot()

      await a.replaceFromServer(itemId)

      expect((await a.read(itemId))?.title).toBe('second')
      await a.uploadSnapshots()
      expect((await readFromSnapshots(itemId))?.title).toBe('second')
    })

    /** Damages every stored sealed chunk of the item, so that none opens. Doing it again undoes it. */
    async function damageSealedChunks(itemId: ItemId): Promise<void> {
      const documentId = toDocumentIdFromItemId(itemId)
      let damaged = 0
      for (const { name } of await indexedDB.databases()) {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(name!)
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        })
        for (const storeName of Array.from(db.objectStoreNames)) {
          await new Promise<void>((resolve, reject) => {
            const transaction = db.transaction(storeName, 'readwrite')
            transaction.oncomplete = () => resolve()
            transaction.onerror = () => reject(transaction.error)
            transaction.objectStore(storeName).openCursor().onsuccess = event => {
              const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result
              if (!cursor) return
              const { key, value } = cursor
              if (Array.isArray(key) && key[0] === documentId && value.ct) {
                cursor.update({ ...value, ct: new Uint8Array(value.ct).map(byte => byte ^ 0xff) })
                damaged += 1
              }
              cursor.continue()
            }
          })
        }
        db.close()
      }
      expect(damaged).toBeGreaterThan(0)
    }

    it('restores a copy that can\'t be decrypted, however often it was read first', async () => {
      const a = await startDevice('device-a', { config: { localKeys: keys } })
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await a.edit(itemId, { title: 'second' })
      await a.poll()
      await a.stop()
      await damageSealedChunks(itemId)
      await a.start()
      expect(await a.readDoc(itemId)).toBeUndefined()
      expect(await a.readDoc(itemId)).toBeUndefined()
      await vi.waitFor(async () => expect(await a.quarantined()).toEqual([itemId]))

      await a.replaceFromServer(itemId)

      expect(await a.quarantined()).toEqual([])
      expect((await a.read(itemId))?.title).toBe('second')
      await a.restart()
      expect((await a.read(itemId))?.title).toBe('second')
    })

    it('gives up on uploading a copy that can\'t be decrypted, without holding up other items, until it\'s restored', async () => {
      const a = await startDevice('device-a', { config: { localKeys: keys } })
      const itemId = await a.create('item-1', { title: 'first' })
      const other = await a.create('item-2', { title: 'other' })
      await a.sync()
      await a.edit(itemId, { title: 'second' })
      await a.poll()
      await a.stop()
      await damageSealedChunks(itemId)
      await a.start()
      expect(await a.readDoc(itemId)).toBeUndefined()
      const entries = async () => (await a.services.recoveryManager.listRecoveryItems())
        .map(entry => [entry.itemId, entry.kind, entry.detail.code])
      const unreadable = [[itemId, 'localDecryption', 'decryptionFailed']]
      await vi.waitFor(async () => expect(await entries()).toEqual(unreadable))
      await a.restart()
      const { itemSyncState, snapshotSchedule } = a.services
      expect(itemSyncState.isDirty(itemId)).toBe(true)

      await a.edit(other, { title: 'edited' })
      snapshotSchedule.requestNow()
      for (let i = 1; i <= MAX_CONSECUTIVE_SNAPSHOT_FAILURES; i += 1) {
        expect(itemSyncState.isDirty(itemId)).toBe(true)
        expect(await a.poll()).toBe('success')
        expect(server.items.get(other)!.version).toBe(2)
      }
      expect(itemSyncState.isDirty(itemId)).toBe(false)
      expect(await entries()).toEqual(unreadable)
      // The last failure asked for one more upload. After that nothing makes every poll upload whatever is dirty.
      await a.poll()
      expect(snapshotSchedule.isDue()).toBe(false)
      await a.edit(other, { title: 'edited again' })
      await a.poll()
      expect(itemSyncState.isDirty(other)).toBe(true)
      expect(server.items.get(other)!.version).toBe(2)

      // Leaving the queue loses nothing: replacing the copy finds the edit the server's snapshot lacks (S2)
      await a.replaceFromServer(itemId)
      expect(await a.quarantined()).toEqual([])
      expect((await readFromSnapshots(itemId))?.title).toBe('second')
    })

    describe('that another device deletes', () => {
      /**
       * A can't read its copy, which also holds an edit it never pushed, and B has deleted the item.
       * With the log expired, A learns of that from the manifest alone.
       */
      async function deletedWhileUnreadable({ isLogExpired, beforeDelete }: {
        isLogExpired: boolean
        beforeDelete?: (itemId: ItemId) => Promise<void>
      }) {
        const a = await startDevice('device-a', { config: { localKeys: keys } })
        const b = await startDevice('device-b')
        const itemId = await a.create('item-1', { title: 'first' })
        await a.sync()
        await b.sync()
        await beforeDelete?.(itemId)
        await a.edit(itemId, { title: 'unpushed' })
        await a.stop()
        await damageSealedChunks(itemId)
        await b.edit(itemId, { deleted: true })
        await b.sync()
        await b.stop()
        if (isLogExpired) server.expireLog()
        await a.start()
        expect(await a.readDoc(itemId)).toBeUndefined()
        await vi.waitFor(async () => expect(await a.quarantined()).toEqual([itemId]))
        return { a, itemId, version: server.items.get(itemId)!.version }
      }

      async function readState(a: Device, itemId: ItemId) {
        const { itemSyncState } = a.services
        return {
          live: await a.liveIds(),
          tombstones: await a.tombstoneIds(),
          quarantined: await a.quarantined(),
          pending: await a.pending(),
          isDirty: itemSyncState.isDirty(itemId),
          version: itemSyncState.getBaseVersion(itemId),
        }
      }

      /** The item is gone from A, with nothing left to push or recover */
      const deleted = (itemId: ItemId, version: number) => (
        { live: [], tombstones: [itemId], quarantined: [], pending: [], isDirty: false, version }
      )

      it.each([
        { source: 'log row', isLogExpired: false },
        { source: 'manifest entry', isLogExpired: true },
      ])('is deleted by its $source, and stays deleted', async ({ isLogExpired }) => {
        const { a, itemId, version } = await deletedWhileUnreadable({ isLogExpired })

        await a.manifestSync()

        expect(a.services.manifestSyncManager.lastResult?.success).toBe(true)
        expect(await readState(a, itemId)).toEqual(deleted(itemId, version))
        await a.restart()
        await a.manifestSync()
        expect(await readState(a, itemId)).toEqual(deleted(itemId, version))
      })

      it('is deleted though an older build recorded the delete\'s version without applying it', async () => {
        const { a, itemId, version } = await deletedWhileUnreadable({ isLogExpired: true })
        a.services.itemSyncState.raiseBaseVersion(itemId, version)

        await a.manifestSync()

        expect(await readState(a, itemId)).toEqual(deleted(itemId, version))
      })

      it('never pushes its live doc over the tombstone if the copy becomes readable again', async () => {
        const { a, itemId, version } = await deletedWhileUnreadable({ isLogExpired: true })
        await a.manifestSync()
        await a.stop()
        await damageSealedChunks(itemId)
        await a.start()
        const doc = await a.read(itemId)
        expect(doc?.title).toBe('unpushed')
        expect(doc?.deleted).toBeUndefined()
        const { head } = server

        await a.manifestSync()
        await a.sync()

        expect(server.head).toBe(head)
        expect(server.items.get(itemId)).toEqual({ version, deleted: true })
        expect(await readState(a, itemId)).toEqual(deleted(itemId, version))
      })

      it('is deleted again, doc and all, if a late log row reaches the copy once it\'s readable', async () => {
        const c = await startDevice('device-c')
        const { a, itemId } = await deletedWhileUnreadable({
          isLogExpired: false,
          beforeDelete: async id => {
            await c.sync()
            await c.edit(id, { late: true })
          },
        })
        await a.manifestSync()
        await a.stop()
        await damageSealedChunks(itemId)
        await a.start()
        // C made the edit before the delete, but was offline until now
        await c.poll()

        await a.poll()
        await a.manifestSync()

        expect(await a.liveIds()).toEqual([])
        expect(await a.quarantined()).toEqual([])
        expect(server.items.get(itemId)?.deleted).toBe(true)
        expect(await a.read(itemId)).toMatchObject({ deleted: true, late: true })
      })

      it('clears a quarantine reported again after the delete, such as for a late log row', async () => {
        const { a, itemId, version } = await deletedWhileUnreadable({ isLogExpired: true })
        await a.manifestSync()
        await a.services.recoveryManager.reportDecryptionFailure(itemId, 'localDecryption', new Error('unreadable'))

        await a.manifestSync()

        expect(await readState(a, itemId)).toEqual(deleted(itemId, version))
      })
    })

    it('stops reporting a restored copy as readable once it can\'t be decrypted either', async () => {
      const a = await startDevice('device-a', { config: { localKeys: keys } })
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await a.stop()
      await damageSealedChunks(itemId)
      await a.start()
      expect(await a.readDoc(itemId)).toBeUndefined()
      const detail = async () => (await a.services.recoveryManager.listRecoveryItems())[0]?.detail
      await vi.waitFor(async () => expect(await detail()).toEqual({ code: 'decryptionFailed' }))
      vi.spyOn(server, 'fetchSnapshotsByIds').mockImplementation(() => {
        throw Object.assign(new Error('BAD_REQUEST'), { data: { code: 'BAD_REQUEST', httpStatus: 400 } })
      })
      await expect(a.replaceFromServer(itemId)).rejects.toThrow(/could not be downloaded/)
      expect(await detail()).toEqual({ code: 'serverCopyUnavailable' })

      await a.stop()
      await damageSealedChunks(itemId)
      await a.start()
      expect(await a.readDoc(itemId)).toBeUndefined()

      await vi.waitFor(async () => expect(await detail()).toEqual({ code: 'decryptionFailed' }))
    })

    it('keeps the edit when the rows before it have expired', async () => {
      const { a, itemId } = await editedSinceSnapshot()
      server.expireLog(server.head - 1)
      const later = Date.now() + FRESH_LOG_GAP_MS
      server.clock = () => later

      await a.replaceFromServer(itemId)

      expect((await a.read(itemId))?.title).toBe('second')
    })

    it('brings back the edit with a later poll when a row before it isn\'t visible yet', async () => {
      const { a, itemId } = await editedSinceSnapshot()
      server.hiddenSeqs.add(server.head - 1)

      await a.replaceFromServer(itemId)
      expect(a.services.puller.cursor).toBeLessThan(server.head)
      expect((await a.read(itemId))?.title).toBe('first')

      server.hiddenSeqs.clear()
      await a.poll()
      expect((await a.read(itemId))?.title).toBe('second')
    })

    it('keeps the edit when the copy is removed offline and the app restarts before syncing', async () => {
      const { a, itemId } = await editedSinceSnapshot()
      a.setOnline(false)
      await expect(a.replaceFromServer(itemId)).rejects.toThrow(/could not be downloaded/)
      expect(await a.read(itemId)).toBeNull()
      expect(await a.services.recoveryManager.listRecoveryItems()).toEqual([])
      await a.crash()
      await a.start()

      await a.replaceFromServer(itemId)

      expect((await a.read(itemId))?.title).toBe('second')
    })

    it('restores an item from the log when the server has no snapshot of it, and again on another try', async () => {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'only in the log' })
      // So that no device can upload one
      server.isOverStorageQuota = true
      await a.poll()
      await b.poll()
      await b.restart({ unreadable: [itemId] })
      await b.services.recoveryManager.quarantine(itemId, 'localDecryption', { code: 'decryptionFailed' })

      // The log's rows are all the server has, so restoring them is all there is to do
      await b.replaceFromServer(itemId)
      expect(await b.quarantined()).toEqual([])
      expect((await b.read(itemId))?.title).toBe('only in the log')
      await b.replaceFromServer(itemId)
      expect(server.items.has(itemId)).toBe(false)
      await b.crash()
      await b.start()

      expect((await b.read(itemId))?.title).toBe('only in the log')
    })

    it('reads past the first page of the log for an item the server has no snapshot of', async () => {
      const a = await startDevice('device-a')
      const other = await a.create('item-0', { title: 'other' })
      await a.sync()
      // A page holds 200 rows
      const [row] = server.rows
      for (let i = 0; i < 200; i += 1) {
        server.head += 1
        server.rows.push({ ...row, seq: server.head, itemId: other })
      }
      const itemId = await a.create('item-1', { title: 'on the second page' })
      await a.poll()
      await a.poll()
      await a.restart({ unreadable: [itemId] })

      await a.replaceFromServer(itemId)

      expect((await a.read(itemId))?.title).toBe('on the second page')
    })

    it('fetches the snapshot after a restart when the log restored the item but the fetch failed', async () => {
      const { a, itemId } = await editedSinceSnapshot()
      await a.restart()
      await a.uploadSnapshots()
      // Only a snapshot holds this change, so the log restores the item without it and nothing shows it's missing
      const b = await startDevice('device-b')
      await b.poll()
      const blob = randomBytes(1024)
      await b.editInSnapshotOnly(itemId, { blob })
      await a.manifestSync()
      expect((await a.read(itemId))?.blob).toEqual(blob)
      await a.restart({ unreadable: [itemId] })
      await a.services.recoveryManager.quarantine(itemId, 'localDecryption', { code: 'decryptionFailed' })

      // Refused on its own, which fails neither the manifest sync nor the poll
      const fetchSnapshots = vi.spyOn(server, 'fetchSnapshotsByIds').mockImplementation(() => {
        throw Object.assign(new Error('BAD_REQUEST'), { data: { code: 'BAD_REQUEST', httpStatus: 400 } })
      })
      await expect(a.replaceFromServer(itemId)).rejects.toThrow(/could not be downloaded/)
      // The restored copy is loaded now, and trying again doesn't take it for the server's
      await expect(a.replaceFromServer(itemId)).rejects.toThrow(/could not be downloaded/)

      expect(fetchSnapshots).toHaveBeenCalled()
      expect(await a.read(itemId)).toMatchObject({ title: 'second' })
      expect((await a.read(itemId))?.blob).toBeUndefined()
      expect(await a.quarantined()).toEqual([itemId])
      expect((await a.services.recoveryManager.listRecoveryItems())[0])
        .toMatchObject({ kind: 'localDecryption', detail: { code: 'serverCopyUnavailable' } })

      await a.crash()
      fetchSnapshots.mockRestore()
      await a.start()
      await a.manifestSync()

      expect(await a.read(itemId)).toMatchObject({ title: 'second', blob })
      await a.replaceFromServer(itemId)
      expect(await a.quarantined()).toEqual([])
    })

    it('keeps the item quarantined when the server goes down after the log restored it', async () => {
      const { a, itemId } = await editedSinceSnapshot()
      await a.services.recoveryManager.quarantine(itemId, 'localDecryption', { code: 'decryptionFailed' })
      vi.spyOn(a.services.itemReconciler, 'runDue').mockRejectedValueOnce(new TypeError('Failed to fetch'))

      await expect(a.replaceFromServer(itemId)).rejects.toThrow(/could not be downloaded/)

      expect((await a.read(itemId))?.title).toBe('second')
      expect(await a.quarantined()).toEqual([itemId])
    })

    it('keeps the edit when it\'s replaced while a page is being stored', async () => {
      const { a, itemId } = await editedSinceSnapshot()
      const b = await startDevice('device-b')
      await b.poll()
      const other = await b.create('item-2')
      await b.poll()

      // A's poll is storing B's item, so the rewind has to wait for it to move past that page
      const { docStore, orchestrator, itemRecoveryService } = a.services
      const flushToStorage = docStore.flushToStorage.bind(docStore)
      const held = Promise.withResolvers<void>()
      const flush = vi.spyOn(docStore, 'flushToStorage').mockImplementationOnce(async ids => {
        await held.promise
        await flushToStorage(ids)
      })
      const polling = orchestrator.pollNow()
      await vi.waitFor(() => expect(flush).toHaveBeenCalledWith([other]))
      const rewind = vi.spyOn(a.services.puller, 'rewind')
      const replacing = itemRecoveryService.replaceFromServer(itemId)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(rewind).not.toHaveBeenCalled()
      held.resolve()
      await Promise.all([polling, replacing])

      expect(rewind).toHaveBeenCalledTimes(1)
      expect((await a.read(itemId))?.title).toBe('second')
      expect(await a.liveIds()).toEqual(expect.arrayContaining([itemId, other]))
    })

    it('keeps the local copy when the log position can\'t be saved', async () => {
      const { a, itemId } = await editedSinceSnapshot()
      vi.spyOn(a.services.puller, 'rewind').mockRejectedValueOnce(new Error('disk full'))

      await expect(a.replaceFromServer(itemId)).rejects.toThrow('disk full')

      await a.restart()
      expect((await a.read(itemId))?.title).toBe('second')
    })

    it('restores the edit to an indexed item found with no local data, rewinding once', async () => {
      const { a, itemId } = await editedSinceSnapshot()
      await a.services.docStorage.removeRange([toDocumentIdFromItemId(itemId)])
      const rewind = vi.spyOn(a.services.puller, 'rewind')

      await a.services.itemRecoveryService.restoreMissing(itemId)
      await a.services.itemRecoveryService.restoreMissing(itemId)
      await a.poll()

      expect((await a.read(itemId))?.title).toBe('second')
      expect(rewind).toHaveBeenCalledTimes(1)
    })
  })

  it('fails the poll when a quarantine can\'t be recorded, and records it at the next sync', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    const itemId = await a.create('item-1', { title: 'broken' })
    await a.sync()
    const stored = server.items.get(itemId)!
    const cipher = stored.snapshot!.cipher
    stored.snapshot = { ...stored.snapshot!, cipher: `${cipher[0] === 'A' ? 'B' : 'A'}${cipher.slice(1)}` }
    vi.spyOn(manualRecoveryStoreModule, 'upsertManualRecoveryEntry').mockRejectedValueOnce(new Error('store failed'))
    b.services.itemReconciler.reconcile(itemId, { fetch: true })

    expect(await b.poll()).toBe('failure')
    expect(await b.quarantined()).toEqual([])

    expect(await b.poll()).toBe('success')
    expect(await b.quarantined()).toEqual([itemId])
  })

  describe('when another tab takes a database this session still has open', () => {
    /** Reports that an edit couldn't be stored. It stays in the doc in memory, marked pending. */
    const failedEdit = { type: 'mutationFailed', mutationType: 'edit', error: expect.stringContaining('another tab') }

    const databaseNames = async () => (await indexedDB.databases()).map(({ name }) => name)

    /** A session with an item in sync, whose app hears its events */
    async function syncedSession() {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      const emit = vi.spyOn(a.context.clientEventHub, 'emit')
      return { a, itemId, emit }
    }

    it('leaves the account\'s data deleted, and fails its polls', async () => {
      const { a, itemId, emit } = await syncedSession()

      await Promise.all([
        deleteDatabase(getAutomergeDBName('device-a')),
        clearSyncLogStorage('device-a'),
        clearSyncMetadataStorage('device-a'),
        manualRecoveryStoreModule.clearManualRecoveryEntries('device-a'),
      ])

      await a.edit(itemId, { title: 'second' })
      expect(emit).toHaveBeenCalledWith(failedEdit)
      expect(await a.poll()).toBe('failure')
      const { head } = server
      expect(await a.poll()).toBe('failure')
      expect(server.head).toBe(head)
      expect(await a.quarantined()).toEqual([])
      expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'localDataUnavailable' }))

      await a.stop()
      // Clearing leaves these two, empty
      expect((await databaseNames()).sort()).toEqual([
        'test-vault-manual-recovery-device-a',
        'test-vault-sync-metadata-device-a',
      ])

      // The same tab can sign in again, as on a new device. The edit had reached the server.
      await a.start()
      await a.sync()
      expect((await a.read(itemId))?.title).toBe('second')
    })

    it('still pushes edits once a newer build upgrades the sync log, without resending them', async () => {
      const { a, itemId, emit } = await syncedSession()
      await a.edit(itemId, { title: 'second' })

      const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(getSyncLogDatabaseName('device-a'), 1000)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })

      await a.edit(itemId, { title: 'third' })
      expect(emit).toHaveBeenCalledWith(failedEdit)
      const { head } = server
      await a.poll()
      expect(server.head).toBe(head + 1)
      expect(await a.pending()).toEqual([itemId])
      await a.poll()
      expect(server.head).toBe(head + 1)
      expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'localDataUnavailable' }))
      await a.stop()

      const b = await startDevice('device-b')
      await b.sync()
      expect((await b.read(itemId))?.title).toBe('third')

      // The stored mark is left for the newer build
      const records = upgraded.transaction(SYNC_LOG_STORES.items).objectStore(SYNC_LOG_STORES.items).getAll()
      await new Promise(resolve => { records.onsuccess = resolve })
      expect(records.result).toEqual([expect.objectContaining({ itemId, pending: expect.anything() })])
      upgraded.close()
    })
  })

  it('splits a change set over the row limit, and another device applies the rows in order', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    await a.poll()
    await b.poll()
    const itemId = await a.create('item-1', { title: 'first' })
    await a.poll()

    const blocks = Array.from({ length: 3 }, () => randomBytes(150 * 1024))
    for (const [index, block] of blocks.entries()) {
      await a.services.docStore.changeDocument(itemId, draft => {
        draft[`block${index}`] = block
      })
    }
    await a.services.changeOutbox.mark(itemId)
    await a.poll()
    await b.poll()

    expect(server.rows.length).toBeGreaterThan(2)
    expect((await b.read(itemId))?.block2).toEqual(blocks[2])
    expect(await b.services.docStore.getMissingDeps(itemId)).toEqual([])
    expect(await a.pending()).toEqual([])
  })

  describe('large changes', () => {
    /** Text that deflates to about 60% of its length, as prose does */
    function text(length: number): string {
      return Array.from(randomBytes(length), byte => ' abcdefghijklmnopqrstuvwxyz,.-\n'[byte % 31]).join('')
    }

    /** Two devices in sync with one item, which A then gives a large change */
    async function largeChange(changes: Record<string, unknown>) {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await b.sync()
      await a.services.docStore.changeDocument(itemId, draft => { Object.assign(draft, changes) })
      await a.services.changeOutbox.mark(itemId)
      return { a, b, itemId }
    }

    it.each([
      ['text over the limit until it\'s compressed', () => text(380_000)],
      ['binary just under the limit', () => randomBytes(MAX_INCREMENTAL_MESSAGE_BYTES - 512)],
    ])('delivers %s in a log row', async (_, value) => {
      const large = value()
      const { a, b, itemId } = await largeChange({ large })
      const rows = server.rows.length

      expect(await a.poll()).toBe('success')
      expect(server.rows).toHaveLength(rows + 1)
      expect(await a.pending()).toEqual([])
      expect(await a.quarantined()).toEqual([])

      expect(await b.poll()).toBe('success')
      expect((await b.read(itemId))?.large).toEqual(large)
      expect(await b.heads(itemId)).toEqual(await a.heads(itemId))
    })

    // Uploads were unconditional, so A's replaced the only copy when just B's snapshot held the change
    it('keeps a large edit when its author never returns and another device uploads before a manifest sync', async () => {
      const large = text(380_000)
      const { a: author, b: other, itemId } = await largeChange({ large })
      await author.sync()
      await author.stop()

      await other.edit(itemId, { title: 'second' })
      await other.sync()

      expect(await other.read(itemId)).toMatchObject({ title: 'second', large })
      server.expireLog()
      const later = Date.now() + FRESH_LOG_GAP_MS
      server.clock = () => later
      const newcomer = await startDevice('device-c')
      await newcomer.sync()
      expect(await newcomer.read(itemId)).toMatchObject({ title: 'second', large })
    })

    describe.each([
      ['text', () => text(500_000)],
      ['binary', () => randomBytes(MAX_INCREMENTAL_MESSAGE_BYTES + 1)],
    ])('%s too large for a row even compressed', (_, value) => {
      it('quarantines the item as oversized, uploading nothing and not retrying it', async () => {
        const { a, itemId } = await largeChange({ large: value() })
        const rows = server.rows.length
        const { version } = server.items.get(itemId)!
        // As when an earlier edit still owes its snapshot
        a.services.snapshotSchedule.markItemDirty(itemId)

        expect(await a.poll()).toBe('success')
        await a.poll()

        expect(server.rows).toHaveLength(rows)
        expect(server.items.get(itemId)!.version).toBe(version)
        expect((await a.services.recoveryManager.listRecoveryItems()).map(entry => entry.kind)).toEqual(['oversized'])
        expect(a.services.itemSyncState.isDirty(itemId)).toBe(false)
        expect(a.services.snapshotSchedule.isDue()).toBe(false)
        // Its snapshot would have been too large too
        const { cipher } = await keys.encryptBytes(Automerge.save((await a.readDoc(itemId))!), itemId)
        expect(cipher.length).toBeGreaterThan(MAX_ITEM_SIZE_BYTES)
      })
    })

    it('quarantines the item again when the user retries it', async () => {
      const { a, itemId } = await largeChange({ large: text(500_000) })
      await a.poll()

      await a.services.itemRecoveryService.retryRecoveryItem(itemId)
      await a.poll()

      expect(await a.quarantined()).toEqual([itemId])
      expect(a.services.snapshotSchedule.isDue()).toBe(false)
    })

    it('syncs again once the user shortens and recreates the item', async () => {
      const { a, b, itemId } = await largeChange({ large: text(500_000) })
      await a.poll()
      await a.edit(itemId, { large: 'short' })

      const newId = await a.services.itemRecoveryService.recreateOversizedItem(itemId)
      await a.sync()

      expect(await a.pending()).toEqual([])
      expect(await a.quarantined()).toEqual([])
      expect(server.items.get(itemId)!.deleted).toBe(true)
      const { version } = server.items.get(itemId)!
      await a.sync()
      expect(server.items.get(itemId)!.version).toBe(version)
      await b.manifestSync()
      expect(await b.liveIds()).toEqual([newId])
      expect(await b.read(newId)).toMatchObject({ title: 'first', large: 'short' })
    })

    describe('recreating an item with a lot of non-Latin text', { timeout: 20_000 }, () => {
      /** Text from 3,000 Chinese characters, a few of them common and most of them rare */
      function chineseText(length: number): string {
        const random = seededRandom(length)
        return Array.from({ length }, () => String.fromCodePoint(0x4e00 + Math.floor(3000 * random() ** 3))).join('')
      }

      /** An item on both devices that A has edited until its history is too large, so A quarantined it */
      async function oversizedItem(large: string) {
        const setup = await largeChange({ large: chineseText(300_000) })
        await setup.a.edit(setup.itemId, { large })
        await setup.a.poll()
        expect((await setup.a.services.recoveryManager.listRecoveryItems()).map(entry => entry.kind)).toEqual(['oversized'])
        return setup
      }

      it('refuses content its copy couldn\'t sync, leaving the item alone on both devices', async () => {
        const large = chineseText(200_000)
        // Under the limit in characters, but not in what would be uploaded
        expect(large.length).toBeLessThan(MAX_ITEM_SIZE_BYTES)
        const { a, b, itemId } = await oversizedItem(large)
        const { version } = server.items.get(itemId)!

        await expect(a.services.itemRecoveryService.recreateOversizedItem(itemId)).rejects.toThrow(/too large to sync/)
        await a.sync()
        await b.manifestSync()

        expect(await a.liveIds()).toEqual([itemId])
        expect(await a.quarantined()).toEqual([itemId])
        expect(await a.read(itemId)).toMatchObject({ title: 'first', large })
        expect(await b.liveIds()).toEqual([itemId])
        expect(await b.read(itemId)).toMatchObject({ title: 'first' })
        expect(server.items.get(itemId)).toMatchObject({ version })
        expect(Array.from(server.items.keys())).toEqual([itemId])
      })

      it('recreates content that fits, which reaches the log and a snapshot', async () => {
        const large = chineseText(150_000)
        const { a, b, itemId } = await oversizedItem(large)

        const newId = await a.services.itemRecoveryService.recreateOversizedItem(itemId)
        await a.sync()

        expect(await a.pending()).toEqual([])
        expect(await a.quarantined()).toEqual([])
        expect(server.items.get(newId)?.snapshot).toBeDefined()
        await b.manifestSync()
        expect(await b.liveIds()).toEqual([newId])
        expect(await b.read(newId)).toMatchObject({ title: 'first', large })
      })
    })
  })

  // Its base version would otherwise say the device has what a crash would leave its doc without
  it('uploads a snapshot only once its doc is stored', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    const itemId = await a.create('item-1', { title: 'first' })
    await a.sync()
    await b.sync()
    const version = server.items.get(itemId)!.version

    const allowDocWrites = a.failDocWrites()
    await a.edit(itemId, { title: 'second' })
    await a.poll()
    await a.uploadSnapshots()
    expect(server.items.get(itemId)?.version).toBe(version)
    expect(a.services.itemSyncState.getBaseVersion(itemId)).toBe(version)
    expect(await a.pending()).toEqual([itemId])

    allowDocWrites()
    await a.uploadSnapshots()
    expect(server.items.get(itemId)?.version).toBe(version + 1)
    await b.manifestSync()
    expect((await b.read(itemId))?.title).toBe('second')
  })

  describe('catching up', () => {
    it('runs a manifest sync before reading for a device that was away past the TTL', async () => {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await b.sync()
      await a.edit(itemId, { title: 'while b was away' })
      await a.sync()

      const start = Date.now()
      server.clock = () => start + 28 * DAY
      await a.edit(itemId, { title: 'after the TTL' })
      await a.sync()
      server.expireLog(server.head - 1)
      server.clock = () => start + 28 * DAY + FRESH_LOG_GAP_MS
      const fetchManifest = vi.spyOn(server, 'fetchManifest')

      // The server's clock shows B is behind, so it drops the page, catches up and reads again at once
      expect(await b.poll()).toBe('success')
      expect(b.services.puller.hasImmediatePendingPulls()).toBe(true)
      expect(await b.poll()).toBe('success')

      expect(fetchManifest).toHaveBeenCalledTimes(1)
      expect((await b.read(itemId))?.title).toBe('after the TTL')
      expect(b.services.puller.cursor).toBe(server.head)
    })

    // The log's times are the server's, so a device clock far off them mustn't keep it from catching up
    it.each([
      ['fast', -30],
      ['slow', 30],
    ])('catches up once and uploads snapshots with a device clock 30 days %s', async (_name, serverAheadDays) => {
      const offset = serverAheadDays * DAY
      server.clock = () => Date.now() + offset
      const a = await startDevice('device-a')
      const fetchManifest = vi.spyOn(server, 'fetchManifest')

      const itemId = await a.create('item-1', { title: 'first' })
      for (let poll = 0; poll < 3; poll += 1) {
        expect(await a.poll()).toBe('success')
      }
      await a.uploadSnapshots()

      expect(a.services.puller.isCaughtUp).toBe(true)
      expect(fetchManifest).toHaveBeenCalledTimes(1)
      expect(server.items.has(itemId)).toBe(true)
      expect(await a.pending()).toEqual([])
      expect(a.services.snapshotSchedule.isDue()).toBe(false)
    })

    it('moves a new device past rows the TTL removed, with no second manifest sync', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await a.edit(itemId, { title: 'second' })
      await a.sync()
      const start = Date.now()
      server.expireLog(1)
      server.clock = () => start + FRESH_LOG_GAP_MS

      const b = await startDevice('device-b')
      const fetchManifest = vi.spyOn(server, 'fetchManifest')
      expect(await b.poll()).toBe('success')

      expect(fetchManifest).toHaveBeenCalledTimes(1)
      expect(b.services.puller.cursor).toBe(server.head)
      expect(b.services.manifestSyncManager.getDueAt()).not.toBe(Date.now())
    })

    it('passes rows the TTL removed as expired, though the next was too fresh to read at first', async () => {
      const a = await startDevice('device-a')
      const first = await a.create('item-1', { title: 'first' })
      await a.sync()
      server.expireLog()
      const second = await a.create('item-2', { title: 'second' })
      await a.poll()

      const b = await startDevice('device-b')
      const fetchManifest = vi.spyOn(server, 'fetchManifest')
      expect(await b.poll()).toBe('success')
      expect(b.services.puller.cursor).toBe(0)
      expect(b.services.puller.hasImmediatePendingPulls()).toBe(false)
      expect((await b.read(first))?.title).toBe('first')

      const later = server.clock() + FRESH_LOG_GAP_MS
      server.clock = () => later
      expect(await b.poll()).toBe('success')

      expect(b.services.puller.cursor).toBe(server.head)
      expect((await b.read(second))?.title).toBe('second')
      // Catch-up's, and none to recover the expired rows
      expect(fetchManifest).toHaveBeenCalledTimes(1)
    })

    it('reads nothing past rows the TTL removed while the next is fresh, then passes them after a restart', async () => {
      const a = await startDevice('device-a')
      const first = await a.create('item-1', { title: 'first' })
      await a.sync()
      server.expireLog()
      const second = await a.create('item-2', { title: 'second' })
      await a.poll()

      const b = await startDevice('device-b')
      expect(await b.poll()).toBe('success')
      expect(b.services.puller.cursor).toBe(0)
      expect(b.services.puller.hasImmediatePendingPulls()).toBe(false)
      expect((await b.read(first))?.title).toBe('first')
      expect(await b.read(second)).toBeNull()

      await b.restart()
      const later = server.clock() + FRESH_LOG_GAP_MS
      server.clock = () => later
      expect(await b.poll()).toBe('success')

      expect(b.services.puller.cursor).toBe(server.head)
      expect((await b.read(second))?.title).toBe('second')
    })
  })

  it('strands nothing when a plaintext session seals later', async () => {
    const a = await startDevice('device-a')
    const itemId = await a.create('item-1', { title: 'one' })
    await a.poll()
    await a.edit(itemId, { title: 'two' })
    await a.poll()
    const plaintext = await startDevice('device-b')
    expect(plaintext.context.localStorageState?.mode).toBe('plaintext')
    // A row it can't apply: its parent is in a row it never sees
    server.loseRow(1)
    server.items.clear()
    await plaintext.poll()
    await plaintext.stop()

    const sealed = await startDevice('device-b', {
      config: { localKeys: keys },
    })
    expect(sealed.context.localStorageState?.mode).toBe('sealed')
    await a.edit(itemId, { title: 'three' })
    await a.uploadSnapshots()
    await sealed.poll()

    expect((await sealed.read(itemId))?.title).toBe('three')
  })

  describe('sync reset', () => {
    /** Restarts a device as the migration app does, which resets its sync state, against a log that starts empty */
    async function crossTheCut(device: Device, oldHeads?: [ItemId, string[]][]): Promise<void> {
      await device.rewindToOldBuild(oldHeads)
      await device.start()
    }

    function resetLog(): void {
      server.rows = []
      server.head = 0
    }

    function rowItems(): ItemId[] {
      return Array.from(new Set(server.rows.map(row => row.itemId)))
    }

    it('pushes an unpushed edit, even one old server heads claim is synced', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await a.edit(itemId, { title: 'edited on the old build' })
      const heads = await a.heads(itemId)
      resetLog()

      await crossTheCut(a, [[itemId, heads!]])
      expect(await a.poll()).toBe('success')

      expect(rowItems()).toEqual([itemId])
      const b = await startDevice('device-b')
      await b.poll()
      expect((await b.read(itemId))?.title).toBe('edited on the old build')
    })

    it('pushes the whole history of an item matching its snapshot, and clears its mark', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      resetLog()

      await crossTheCut(a)
      expect(await a.pending()).toEqual([itemId])
      expect(a.services.itemSyncState.hasServerHeads(itemId)).toBe(false)
      await a.poll()

      expect(rowItems()).toEqual([itemId])
      expect(await a.pending()).toEqual([])
      expect(a.services.itemSyncState.getServerHeads(itemId)).toEqual(await a.heads(itemId))
      server.items.clear()
      const b = await startDevice('device-b')
      await b.poll()
      expect((await b.read(itemId))?.title).toBe('first')
    })

    it('merges the server\'s snapshot before it pushes, so it pushes only what the snapshot lacks', async () => {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await b.sync()
      await a.edit(itemId, { title: 'only in the snapshot' })
      await a.sync()
      await b.edit(itemId, { body: 'from b' })
      resetLog()
      const fetchManifest = vi.spyOn(server, 'fetchManifest')
      const pollLog = vi.spyOn(server, 'pollLog')

      await crossTheCut(b)
      expect(await b.poll()).toBe('success')

      const firstPush = pollLog.mock.calls.findIndex(([input]) => (input.push?.length ?? 0) > 0)
      expect(firstPush).toBeGreaterThanOrEqual(0)
      expect(fetchManifest.mock.invocationCallOrder[0]).toBeLessThan(pollLog.mock.invocationCallOrder[firstPush])
      expect(server.rows).toHaveLength(1)
      expect(await b.pending()).toEqual([])
      expect(await b.read(itemId)).toMatchObject({ title: 'only in the snapshot', body: 'from b' })

      await b.sync()
      server.expireLog()
      const c = await startDevice('device-c')
      await c.poll()
      expect(await c.read(itemId)).toMatchObject({ title: 'only in the snapshot', body: 'from b' })
    })

    it('uploads a snapshot for an item the server has none of, once its push has landed', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      resetLog()
      server.items.clear()

      await crossTheCut(a)
      await a.sync()

      expect(server.items.get(itemId)?.version).toBe(1)
      expect(rowItems()).toEqual([itemId])
      expect(a.services.itemSyncState.getServerHeads(itemId)).toEqual(await a.heads(itemId))
    })

    it('heals a snapshot uploaded over one whose fetch failed during catch-up', async () => {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await b.sync()
      await a.edit(itemId, { title: 'only in the snapshot' })
      await a.sync()
      resetLog()
      delete server.items.get(itemId)!.heads
      const fetchSnapshots = vi.spyOn(server, 'fetchSnapshotsByIds').mockImplementationOnce(() => {
        throw new TypeError('Failed to fetch')
      })

      await crossTheCut(b)
      await b.edit(itemId, { body: 'from b' })
      await b.sync()
      expect(fetchSnapshots).toHaveBeenCalled()

      // Whichever device uploads next, the server ends up with both changes
      await a.manifestSync()
      await a.uploadSnapshots()
      await b.manifestSync()
      server.expireLog()
      const c = await startDevice('device-c')
      await c.poll()
      for (const device of [a, b, c]) {
        expect(await device.read(itemId)).toMatchObject({ title: 'only in the snapshot', body: 'from b' })
      }
    })

    it('needs no network for the reset, and pushes once online', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      resetLog()
      server.isDown = true

      await crossTheCut(a)
      await a.edit(itemId, { title: 'edited offline' })
      expect(await a.poll()).toBe('failure')
      expect(await a.pending()).toEqual([itemId])

      server.isDown = false
      expect(await a.poll()).toBe('success')
      expect(rowItems()).toEqual([itemId])
    })

    it('leaves a later start alone once the reset has run', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await crossTheCut(a)
      await a.sync()
      const heads = a.services.itemSyncState.getServerHeads(itemId)
      expect(heads).toBeDefined()
      await a.services.itemSyncState.save()

      await a.restart()

      expect(a.services.itemSyncState.getServerHeads(itemId)).toEqual(heads)
      expect(await a.pending()).toEqual([])
    })

    it('carries both sides across when two devices hold changes the other lacks, without snapshot heads', async () => {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await b.sync()
      await a.edit(itemId, { title: 'from a' })
      await b.edit(itemId, { body: 'from b' })
      resetLog()
      delete server.items.get(itemId)!.heads

      await crossTheCut(a)
      await crossTheCut(b)
      await a.sync()
      await b.sync()
      await a.sync()
      await a.manifestSync()
      await b.manifestSync()
      await a.sync()
      await b.sync()

      const c = await startDevice('device-c')
      await c.poll()
      for (const device of [a, b, c]) {
        expect(await device.read(itemId)).toMatchObject({ title: 'from a', body: 'from b' })
      }
    })

    it('carries both sides across when the snapshot has heads', async () => {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await b.sync()
      await a.edit(itemId, { title: 'from a' })
      await b.edit(itemId, { body: 'from b' })
      resetLog()

      await crossTheCut(a)
      await crossTheCut(b)
      await a.sync()
      await b.sync()
      await a.sync()

      server.expireLog()
      const c = await startDevice('device-c')
      await c.poll()
      for (const device of [a, b, c]) {
        expect(await device.read(itemId)).toMatchObject({ title: 'from a', body: 'from b' })
      }
    })

    it('uploads again a live snapshot written before snapshots had heads', async () => {
      const a = await startDevice('device-a', {
        config: { legacy: { syncResetDataVersion: 1, uploadHeadlessSnapshots: true } },
      })
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      // As an older build wrote it
      server.items.get(itemId)!.heads = undefined

      const version = server.items.get(itemId)!.version

      await a.manifestSync()
      await a.uploadSnapshots()

      expect(server.items.get(itemId)?.version).toBeGreaterThan(version)
      expect(server.items.get(itemId)?.heads).toBeDefined()
      expect(a.services.level4Migration?.hasUploadedHeadlessSnapshots()).toBe(true)
    })

    it('leaves a snapshot without heads alone in the main app', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      server.items.get(itemId)!.heads = undefined
      const version = server.items.get(itemId)?.version

      await a.manifestSync()
      await a.uploadSnapshots()

      expect(server.items.get(itemId)).toMatchObject({ version, heads: undefined })
    })

    it('deletes a doc left live under an index tombstone in the migration app', async () => {
      const a = await startDevice('device-a', { config: { legacy: { reapplyLostDeletes: true } } })
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      // An older build tombstoned the index, then crashed before the doc's delete was stored
      await a.services.indexManager.removeItemIds([itemId])

      await a.manifestSync()
      await a.uploadSnapshots()

      expect(await a.read(itemId)).toMatchObject({ deleted: true })
      expect(server.items.get(itemId)?.deleted).toBe(true)
    })
  })

  describe('rewrites', () => {
    it('pushes an unpushed change first, then rewrites, failing and quarantining nothing', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await a.edit(itemId, { title: 'unpushed' })
      const rows = server.rows.length

      const result = await a.services.snapshotRewriter.request({ belowKeyVersion: await rotateKey(keys) })

      expect(result).toEqual({ succeeded: [itemId], failed: [] })
      expect(server.rows.length).toBe(rows + 1)
      expect(await a.services.recoveryManager.listRecoveryItems()).toEqual([])
    })

    it('uploads an item edited during a rewrite at most once more afterwards', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      const version = server.items.get(itemId)!.version
      const { changeOutbox } = a.services
      const pushItems = changeOutbox.pushItems.bind(changeOutbox)
      vi.spyOn(changeOutbox, 'pushItems').mockImplementationOnce(async (itemIds, signal) => {
        await a.edit(itemId, { title: 'during the rewrite' })
        return pushItems(itemIds, signal)
      })

      expect(await a.services.snapshotRewriter.request({ belowKeyVersion: await rotateKey(keys) })).toEqual({ succeeded: [itemId], failed: [] })
      expect(server.items.get(itemId)?.version).toBe(version + 1)

      await a.sync()
      await a.sync()

      expect(server.items.get(itemId)?.version).toBeLessThanOrEqual(version + 2)
      expect(await a.pending()).toEqual([])
      expect(a.services.itemSyncState.isDirty(itemId)).toBe(false)
    })

    it('catches up first after the sync reset', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await a.rewindToOldBuild()
      // Meanwhile another device adds an item, which A can only rewrite once it has caught up
      const b = await startDevice('device-b')
      const theirs = await b.create('item-2', { title: 'from b' })
      await b.sync()
      await a.start()
      const { puller, snapshotRewriter } = a.services
      expect(puller.isCaughtUp).toBe(false)
      const putSnapshots = server.putSnapshots.bind(server)
      const wasCaughtUp: boolean[] = []
      vi.spyOn(server, 'putSnapshots').mockImplementation((...args) => {
        wasCaughtUp.push(puller.isCaughtUp)
        return putSnapshots(...args)
      })

      const newKey = await rotateKey(keys)
      const result = await snapshotRewriter.request({ belowKeyVersion: newKey })

      // The reset had A push its own item again, so the poll that caught up uploaded it, under the new key already
      expect(result).toEqual({ succeeded: [theirs], failed: [] })
      expect(wasCaughtUp).toEqual([true, true])
      expect([itemId, theirs].map(id => server.items.get(id)?.snapshot?.kver)).toEqual([newKey, newKey])
    })

    it('stops before a rotation while catch-up cannot reach the server, and can be tried again', async () => {
      const a = await startDevice('device-a')
      await a.create('item-1', { title: 'first' })
      await a.sync()
      await a.rewindToOldBuild()
      await a.start()
      const fetchManifest = vi.spyOn(server, 'fetchManifest').mockRejectedValueOnce(new TypeError('Failed to fetch'))

      await expect(a.services.snapshotRewriter.prepare()).rejects.toThrow('sync could not finish')
      expect(fetchManifest).toHaveBeenCalledTimes(1)
      expect(a.services.itemSyncState.dirtyCount).toBe(0)

      await a.services.snapshotRewriter.prepare()
      expect(a.services.puller.isCaughtUp).toBe(true)
    })

    it('finishes a rewrite after a reload mid-pass, with every snapshot under the new key', async () => {
      const a = await startDevice('device-a')
      const itemIds: ItemId[] = []
      for (let i = 0; i < 3; i += 1) {
        itemIds.push(await a.create(`item-${i}`, { title: `item ${i}` }))
      }
      await a.sync()
      expect(itemIds.map(id => server.items.get(id)?.snapshot?.kver)).toEqual(['2', '2', '2'])

      // Rotate the key, as `reencryptAllItems` does before asking for the rewrite
      const belowKeyVersion = await rotateKey(keys)

      // The rewrite's upload is lost with the connection, and the page reloads before it's retried
      const putSnapshots = server.putSnapshots.bind(server)
      vi.spyOn(server, 'putSnapshots').mockImplementationOnce(input => {
        server.isDown = true
        return putSnapshots(input)
      })
      await expect(a.services.snapshotRewriter.request({ belowKeyVersion })).rejects.toThrow()
      server.isDown = false
      await a.restart()

      // Syncing uploads what's dirty without waiting out the restored items' delay
      await a.sync()

      expect(itemIds.map(id => server.items.get(id)?.snapshot?.kver)).toEqual(['3', '3', '3'])
      const c = await startDevice('device-c')
      await c.sync()
      for (const [i, itemId] of itemIds.entries()) {
        expect((await c.read(itemId))?.title).toBe(`item ${i}`)
      }
    })

    it('resumes an interrupted re-encryption, uploading only what is still under the old key', async () => {
      const a = await startDevice('device-a')
      const itemIds: ItemId[] = []
      for (let i = 0; i < 3; i += 1) {
        itemIds.push(await a.create(`item-${i}`, { title: `item ${i}` }))
      }
      await a.sync()
      const kvers = () => itemIds.map(id => [server.items.get(id)?.snapshot?.kver, server.items.get(id)?.heads?.kver])
      const belowKeyVersion = await rotateKey(keys)

      // One item reaches the server under the new key before the run stops
      await a.edit(itemIds[0], { title: 'rewritten' })
      await a.sync()
      expect(kvers()).toEqual([['3', '3'], ['2', '2'], ['2', '2']])
      await a.restart()
      await a.sync()
      const versions = itemIds.map(id => server.items.get(id)!.version)

      const result = await a.services.snapshotRewriter.request({ belowKeyVersion })

      expect(new Set(result.succeeded)).toEqual(new Set(itemIds.slice(1)))
      expect(result.failed).toEqual([])
      expect(kvers()).toEqual([['3', '3'], ['3', '3'], ['3', '3']])
      expect(itemIds.map(id => server.items.get(id)!.version))
        .toEqual([versions[0], versions[1] + 1, versions[2] + 1])
    })

    // What the migration app relies on to clear the `unboundSnapshots` blocker
    it('replaces an unbound snapshot that was under the active key, once the key has rotated', async () => {
      const a = await startDevice('device-a')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      const stored = server.items.get(itemId)!
      expect(stored.snapshot?.kver).toBe(keys.activeVersion)
      stored.snapshot = { ...stored.snapshot!, format: undefined }

      const belowKeyVersion = await rotateKey(keys)
      const result = await a.services.snapshotRewriter.request({ belowKeyVersion })

      expect(result).toEqual({ succeeded: [itemId], failed: [] })
      expect(server.items.get(itemId)?.snapshot).toMatchObject({ kver: belowKeyVersion, format: expect.anything() })
    })

    it('heals a rewrite that replaced another device\'s snapshot', async () => {
      const a = await startDevice('device-a')
      const b = await startDevice('device-b')
      const itemId = await a.create('item-1', { title: 'first' })
      await a.sync()
      await b.sync()
      await a.edit(itemId, { title: 'from a' })
      await a.uploadSnapshots()
      server.hiddenSeqs.add(server.head)

      // B's build doesn't send base versions
      const belowKeyVersion = await rotateKey(keys)
      await server.withoutBaseVersions(() => b.services.snapshotRewriter.request({ belowKeyVersion }))
      server.hiddenSeqs.clear()
      expect(Automerge.load<{ title: string }>(
        await keys.decryptBytes(server.items.get(itemId)!.snapshot!, itemId),
      ).title).toBe('first')
      await a.poll()
      await a.manifestSync()
      await a.uploadSnapshots()

      server.expireLog()
      const c = await startDevice('device-c')
      await c.poll()
      expect((await c.read(itemId))?.title).toBe('from a')
    })
  })

  it('marks restored items pending and dirty, whatever an old backup says', async () => {
    const a = await startDevice('device-a')
    const itemId = await a.create('item-1', { title: 'first' })
    await a.sync()

    await a.context.markRestored([itemId])

    expect(await a.pending()).toEqual([itemId])
    expect(a.services.itemSyncState.isDirty(itemId)).toBe(true)
  })
})
