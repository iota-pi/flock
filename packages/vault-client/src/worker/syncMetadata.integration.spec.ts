import { IDBObjectStore as FakeIDBObjectStore } from 'fake-indexeddb'
import type { ItemId } from '@vault/shared'
import type { Keyring } from '../keys/Keyring'
import { SYNC_METADATA_KEYS } from '../shared/syncMetadataStorage'
import { failingRequest } from './__test__/closedDatabase'
import { fence } from './__test__/crashFence'
import { FakeVaultServer } from './__test__/FakeVaultServer'
import { createAccountKeys, Device, installLocalStorage } from './__test__/syncLogHarness'

const { INDEX_DOC, LOG_CURSOR, LOG_LAST_PULL_AT } = SYNC_METADATA_KEYS

describe('a session\'s sync metadata', () => {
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
    await Promise.all(devices.splice(0).map(device => device.context.session.isShutdown ? null : device.stop()))
  })

  /** Fails the nth read of the index from now on, as a storage fault does */
  function failIndexRead(nth: number): void {
    const { get } = FakeIDBObjectStore.prototype
    let reads = 0
    vi.spyOn(FakeIDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key) {
      if (key === INDEX_DOC) {
        reads += 1
        if (reads === nth) return failingRequest(this, new DOMException('Storage fault', 'UnknownError'))
      }
      return get.call(this, key)
    })
  }

  // The first read only looks for an index, and the second loads it
  it.each([1, 2])('keeps a deleted item deleted when read %i of the index fails after a crash', async nth => {
    const a = await startDevice('device-a')
    const kept = await a.create('item-1', { title: 'kept' })
    const deleted = await a.create('item-2', { title: 'deleted' })
    await a.sync()
    await a.edit(deleted, { deleted: true })
    await a.crash()
    const readIndex = () => a.withSyncMetadata(store => store.get(INDEX_DOC))
    const stored = await readIndex()

    failIndexRead(nth)
    await expect(a.start()).rejects.toMatchObject({ name: 'UnknownError' })
    // The failed session has let go of the database, and never saved an index over the one it couldn't read
    await expect(a.context['syncMetadata'].count()).rejects.toThrow('The sync metadata database is closed')
    expect(await readIndex()).toEqual(stored)

    await a.start()
    await a.manifestSync()
    await a.sync()
    expect(await a.liveIds()).toEqual([kept])
    expect(await a.tombstoneIds()).toEqual([deleted])
    const b = await startDevice('device-b')
    await b.manifestSync()
    expect(await b.liveIds()).toEqual([kept])
  })

  it('stores neither or both of the cursor\'s values when it crashes between writing them', async () => {
    const a = await startDevice('device-a')
    await a.create('item-1', { title: 'one' })
    await a.sync()
    await a.restart()
    const readPosition = () => a.withSyncMetadata(store => store.getMany([LOG_CURSOR, LOG_LAST_PULL_AT]))
    const before = await readPosition()
    expect(before).toEqual([expect.any(Number), expect.any(Number)])

    await a.create('item-2', { title: 'two' })
    await a.sync()
    expect(a.services.puller.cursor).toBeGreaterThan(before[0] as number)
    const put = vi.mocked(FakeIDBObjectStore.prototype.put)
    const putFenced = put.getMockImplementation()!
    let wroteCursor = false
    put.mockImplementation(function (this: IDBObjectStore, value, key) {
      const request = putFenced.call(this as never, value, key as never)
      if (key === LOG_CURSOR) {
        wroteCursor = true
        fence('device-a')
      }
      return request
    })
    await a.stop()
    expect(wroteCursor).toBe(true)
    put.mockImplementation(putFenced)
    await a.crash()

    expect(await readPosition()).toEqual(before)
    await a.start()
    await a.sync()
    expect((await a.liveIds()).sort()).toEqual(['item-1', 'item-2'])
  })

  it('finishes an index change in progress as the session stops, then closes for good', async () => {
    const a = await startDevice('device-a')
    const { indexStore, indexManager } = a.services
    const saving = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const saveIndex = indexStore.saveIndex.bind(indexStore)
    vi.spyOn(indexStore, 'saveIndex').mockImplementationOnce(async doc => {
      saving.resolve()
      await release.promise
      await saveIndex(doc)
    })

    // The doc is stored by now, so an index without it would leave it where nothing finds it
    const creating = a.create('item-1', { title: 'one' }).catch(() => {})
    await saving.promise
    const closed = vi.spyOn(a.services.docStorage, 'close')
    const stopping = a.stop()
    await vi.waitFor(() => expect(closed).toHaveBeenCalled())
    release.resolve()
    await Promise.all([creating, stopping])

    await expect(indexManager.addItemIds(['item-2' as ItemId])).rejects.toThrow('The sync metadata database is closed')
    await a.start()
    expect(await a.liveIds()).toEqual(['item-1'])
    expect((await a.read('item-1' as ItemId))?.title).toBe('one')
  })
})
