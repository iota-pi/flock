import * as Automerge from '@automerge/automerge/slim'
import type { ItemId } from '@vault/shared'
import { spyOnExports } from '../../test/moduleMocks'
import type { Keyring } from '../keys/Keyring'
import { getVaultStorageNames } from '../shared/storageNames'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'
import type { VaultDoc } from '../shared/types'
import { FakeVaultServer } from './__test__/FakeVaultServer'
import { createAccountKeys, Device, installLocalStorage } from './__test__/syncLogHarness'
import { createSyncApiClient } from './__test__/vaultServers'
import * as syncApiClientModule from './SyncApiClient'
import { SyncOrchestrator } from './SyncOrchestrator'
import { SyncWorker } from './sync.worker'
import { toDocumentIdFromItemId } from './utils/automerge'
import { VaultIndexedDBStorageAdapter } from './VaultIndexedDBStorageAdapter'

/**
 * What happens to an item while its doc is loading from storage, as every doc is when a session starts
 * (sync rules 1 and 2)
 */
describe('docs that are still loading', () => {
  let server: FakeVaultServer
  let keys: Keyring
  const devices: Device[] = []

  async function startDevice(name: string): Promise<Device> {
    const device = new Device(name, server, keys, { config: { localKeys: keys } })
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

  /** Changes with no dependencies: more than one means the item's ID has a second history */
  function rootChanges(doc: Automerge.Doc<unknown>): number {
    return Automerge.getAllChanges(doc).filter(change => Automerge.decodeChange(change).deps.length === 0).length
  }

  /** Restarts the device, keeping the item's doc from loading, from the start on, until `release` is called */
  async function restartHoldingLoad(device: Device, itemId: ItemId) {
    const { prototype } = VaultIndexedDBStorageAdapter
    const { loadRange } = prototype
    const documentId = toDocumentIdFromItemId(itemId)
    const requested = vi.fn()
    const held = Promise.withResolvers<void>()
    vi.spyOn(prototype, 'loadRange')
      .mockImplementation(async function (this: VaultIndexedDBStorageAdapter, ...args) {
        if (args[0][0] === documentId) {
          requested()
          await held.promise
        }
        return loadRange.apply(this, args)
      })
    await device.restart()
    return { requested, release: held.resolve }
  }

  it('pushes a pending item once its doc loads, rather than clearing its mark', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    const id = await a.create('item-1', { title: 'first' })
    await a.sync()
    await b.poll()
    await a.edit(id, { title: 'offline edit' })
    await a.restart()

    expect(await a.poll()).toBe('success')

    expect(await a.pending()).toEqual([])
    await b.poll()
    expect(await b.read(id)).toMatchObject({ title: 'offline edit' })
  })

  it('applies an edit made while the doc loads to its own history', async () => {
    const a = await startDevice('device-a')
    const id = await a.create('item-1', { title: 'first', body: 'hello' })
    for (const title of ['second', 'third', 'fourth']) await a.edit(id, { title })
    await a.sync()
    await a.restart()

    await a.edit(id, { title: 'edited while loading' })

    const doc = (await a.readDoc(id))!
    expect(doc).toMatchObject({ title: 'edited while loading', body: 'hello' })
    expect(rootChanges(doc)).toBe(1)
    expect(Automerge.getConflicts(doc, 'title')).toBeUndefined()
  })

  it('counts a doc as not loaded until its data arrives', async () => {
    const a = await startDevice('device-a')
    const id = await a.create('item-1', { title: 'first' })
    const { requested, release } = await restartHoldingLoad(a, id)
    const { docStore } = a.services

    const lookup = docStore.findHandle(id)
    await vi.waitFor(() => expect(requested).toHaveBeenCalled())
    expect(docStore.readLoadedDoc(id)).toBeUndefined()

    release()
    expect((await lookup)?.doc()).toMatchObject({ title: 'first' })
    expect(docStore.readLoadedDoc(id)).toMatchObject({ title: 'first' })
  })

  it('refuses an edit after a failed read, telling the app, and keeps the stored doc', async () => {
    const a = await startDevice('device-a')
    const id = await a.create('item-1', { title: 'first' })
    await a.edit(id, { title: 'second' })
    await a.sync()
    await a.restart({ unreadable: [id] })
    expect(await a.read(id)).toBeNull()
    const emit = vi.spyOn(a.context.clientEventHub, 'emit')

    await a.edit(id, { title: 'after a failed read' })

    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'mutationFailed', mutationType: 'edit' }))
    await a.restart()
    const doc = (await a.readDoc(id))!
    expect(doc.title).toBe('second')
    expect(rootChanges(doc)).toBe(1)
    await a.edit(id, { title: 'after a restart' })
    expect(await a.read(id)).toMatchObject({ title: 'after a restart' })
  })

  it('gives up at once on a doc that is missing or can not be read, having looked once', async () => {
    const a = await startDevice('device-a')
    const id = await a.create('item-1', { title: 'first' })
    await a.sync()
    await a.restart({ unreadable: [id] })
    const { docStore, repoManager } = a.services
    const restore = vi.spyOn(a.services.itemRecoveryService, 'restoreMissing').mockResolvedValue(undefined)
    const find = vi.spyOn(repoManager.docs, 'find')

    // Waiting out the lookup timeout would take longer than this test may
    expect(await docStore.findHandle(id, { knownToExist: true })).toBeUndefined()
    expect(find).toHaveBeenCalledTimes(1)
    expect(restore).not.toHaveBeenCalled()

    expect(await docStore.findHandle('missing' as ItemId, { knownToExist: true })).toBeUndefined()
    expect(find).toHaveBeenCalledTimes(2)
    expect(restore).toHaveBeenCalledExactlyOnceWith('missing')
  })

  it('stops waiting for storage that never answers, and finds the doc if it loads later', async () => {
    const a = await startDevice('device-a')
    const id = await a.create('item-1', { title: 'first' })
    const { requested, release } = await restartHoldingLoad(a, id)
    const { docStore } = a.services
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const edit = docStore.changeDocument(id, draft => { draft.title = 'too soon' }, { createIfMissing: true })
      await vi.waitFor(() => expect(requested).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync(SYNC_TIMEOUTS.docStoreLookup)
      expect(await edit).toBe(false)
    } finally {
      vi.useRealTimers()
    }

    release()
    expect(await a.read(id)).toMatchObject({ title: 'first' })
  })

  it('keeps a copy that is still loading when the user replaces it from the server', async () => {
    const a = await startDevice('device-a')
    const id = await a.create('item-1', { title: 'first' })
    await a.sync()
    await a.edit(id, { title: 'never pushed' })
    await a.restart()

    await a.replaceFromServer(id)

    expect(await a.read(id)).toMatchObject({ title: 'never pushed' })
    await a.restart()
    expect(await a.read(id)).toMatchObject({ title: 'never pushed' })
  })

  describe('in the real worker', () => {
    const config = { endpoint: 'http://localhost:1', storageNames: getVaultStorageNames() }
    let vaultKey: string
    let workers: SyncWorker[]

    beforeEach(async () => {
      // The harness stops polls from starting by themselves, but here they should
      vi.mocked(SyncOrchestrator.prototype.start).mockRestore()
      vi.mocked(SyncOrchestrator.prototype.flush).mockRestore()
      vi.mocked(SyncOrchestrator.prototype.onOnlineStateChange).mockRestore()
      vi.spyOn(Automerge, 'initializeWasm').mockResolvedValue(undefined as never)
      const apiClient = createSyncApiClient(server)
      spyOnExports(syncApiClientModule, {
        SyncApiClient: class {
          constructor() {
            return apiClient
          }
        },
      })
      vaultKey = JSON.stringify(await keys.export())
      workers = []
    })

    afterEach(async () => {
      await Promise.all(workers.map(worker => worker.shutdown()))
    })

    function createWorker(): SyncWorker {
      const worker = new SyncWorker(config)
      workers.push(worker)
      return worker
    }

    it('delivers items edited offline when the next session polls as it starts', async () => {
      const first = createWorker()
      await first.initRepo('account', vaultKey)
      const ids = Array.from({ length: 30 }, (_, i) => `item-${i}` as ItemId)
      for (const id of ids) {
        await first.createItem({ id, type: 'note', title: 'first' } as unknown as VaultDoc)
      }
      await first.pushSnapshots()
      await first.setOnlineState(false)
      const edited = ids.slice(-10)
      for (const id of edited) {
        await first.mutateItem(id, { title: 'offline edit' } as Partial<VaultDoc>)
      }
      await first.shutdown()

      const second = createWorker()
      await second.initRepo('account', vaultKey)
      await second.bootstrapItems()
      await second.pushSnapshots()

      expect(await second.getUnsyncedChanges()).toEqual({ pendingItems: 0, quarantinedItems: 0 })
      const titles = await Promise.all(edited.map(async id => {
        let doc = Automerge.init<Record<string, unknown>>()
        for (const row of server.rows.filter(({ itemId }) => itemId === id)) {
          doc = Automerge.loadIncremental(doc, await keys.decryptBytes(row.encryptedMessage, id))
        }
        return doc.title
      }))
      expect(titles).toEqual(edited.map(() => 'offline edit'))
    })
  })
})
