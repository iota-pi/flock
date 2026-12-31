import type { ItemId } from '@vault/shared'
import type { Keyring } from '../keys/Keyring'
import { getVaultStorageNames } from '../shared/storageNames'
import { exportAllBinaries } from './docStore'
import { DEFAULT_SYNC_DOMAIN } from './domain'
import { SyncWorker } from './sync.worker'
import { fence } from './__test__/crashFence'
import { FakeVaultServer } from './__test__/FakeVaultServer'
import { createAccountKeys, Device, installLocalStorage } from './__test__/syncLogHarness'
import { ACCOUNT_INDEX_DOCUMENT_ID, toDocumentIdFromItemId } from './utils/automerge'

type Backup = Partial<Record<string, string>>

const ITEM_IDS = ['item-1', 'item-2', 'item-3'] as ItemId[]
/** A mark and a doc for each item, two index writes, then the marks set again */
const RESTORE_WRITES = ITEM_IDS.length * 2 + 3

/** The worker's own restore, running on the device's engine */
async function restore(device: Device, backup: Backup): Promise<string[]> {
  const worker = new SyncWorker({ endpoint: '', storageNames: getVaultStorageNames() })
  const { ready } = worker as unknown as { ready: PromiseWithResolvers<Device['context']> }
  ready.resolve(device.context)
  return worker.restoreFromBinaries(backup)
}

/**
 * Calls `onWrite` before and after each write a restore makes, in order: of a doc, pending marks or the
 * index. Returns a function that gives how many there have been.
 */
function watchWrites(device: Device, onWrite: (index: number, stage: 'before' | 'after') => void): () => number {
  let count = 0
  const watch = (target: object, method: string) => {
    const methods = target as Record<string, (...args: unknown[]) => Promise<unknown>>
    const original = methods[method].bind(target)
    vi.spyOn(methods, method).mockImplementation(async (...args: unknown[]) => {
      const index = count
      count += 1
      onWrite(index, 'before')
      const result = await original(...args)
      onWrite(index, 'after')
      return result
    })
  }
  watch(device.services.docStorage, 'save')
  watch(device.services.itemSyncState, 'markPending')
  watch(device.services.indexManager.indexStore, 'saveIndex')
  return () => count
}

describe('restoring a backup', () => {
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

  async function takeBackup(device: Device): Promise<Backup> {
    return (await exportAllBinaries(device.services.docStore, device.services.indexManager)).documents
  }

  /** A backup of items that never reached the server */
  async function backUpUnsyncedItems(): Promise<Backup> {
    const author = await startDevice('author')
    for (const id of ITEM_IDS) await author.create(id, { title: id })
    const backup = await takeBackup(author)
    await author.stop()
    return backup
  }

  async function syncFully(device: Device): Promise<void> {
    await device.sync()
    await device.manifestSync()
    await device.sync()
  }

  async function expectListedItemsReadable(device: Device): Promise<void> {
    for (const id of await device.liveIds()) {
      expect(await device.read(id), `${id} is listed`).toMatchObject({ title: id })
    }
  }

  async function expectFullyRestored(device: Device): Promise<void> {
    expect((await device.liveIds()).sort()).toEqual(ITEM_IDS)
    await expectListedItemsReadable(device)
    await syncFully(device)
    expect(await device.quarantined()).toEqual([])
    expect(await device.pending()).toEqual([])
    const other = await startDevice('other')
    await syncFully(other)
    expect((await other.liveIds()).sort()).toEqual(ITEM_IDS)
    await expectListedItemsReadable(other)
  }

  it('makes the writes that the crash tests stop at', async () => {
    const backup = await backUpUnsyncedItems()
    const device = await startDevice('restorer')
    const countWrites = watchWrites(device, () => {})
    await restore(device, backup)
    expect(countWrites()).toBe(RESTORE_WRITES)
  })

  describe.each(['before', 'after'] as const)('crashing %s a write', crashStage => {
    it.each(Array.from({ length: RESTORE_WRITES }, (_, n) => n))('write %i', async crashIndex => {
      const backup = await backUpUnsyncedItems()
      const device = await startDevice('restorer')
      const crashed = Promise.withResolvers<void>()
      watchWrites(device, (index, stage) => {
        if (index !== crashIndex || stage !== crashStage) return
        fence(device.name)
        crashed.resolve()
      })
      const inFlight = restore(device, backup)
      inFlight.catch(() => {})
      await crashed.promise
      await device.crash(inFlight)

      await device.start()
      await expectListedItemsReadable(device)
      const stored: ItemId[] = []
      for (const id of ITEM_IDS) {
        if (await device.services.docStore.hasDataInStorage(id)) stored.push(id)
      }
      // A stored item that isn't pending would never be pushed
      expect(await device.pending()).toEqual(expect.arrayContaining(stored))

      await syncFully(device)
      expect(await device.quarantined()).toEqual([])
      expect((await device.liveIds()).sort()).toEqual(stored)
      expect([...server.items.keys()].sort()).toEqual(stored)
      await expectListedItemsReadable(device)

      await restore(device, backup)
      await expectFullyRestored(device)
    })
  })

  it('keeps every item when the tab dies straight after the restore returns', async () => {
    const backup = await backUpUnsyncedItems()
    const device = await startDevice('restorer')
    await restore(device, backup)
    await device.crash()
    await device.start()

    expect((await device.pending()).sort()).toEqual(ITEM_IDS)
    await expectFullyRestored(device)
  })

  it('restores a backup of synced items into a new account, without the old account\'s settings', async () => {
    const config = { domain: { ...DEFAULT_SYNC_DOMAIN, syncedMetadataKeys: ['prayerGoal'] } }
    const author = new Device('author', server, keys, { config })
    devices.push(author)
    await author.start()
    for (const id of ITEM_IDS) await author.create(id, { title: id })
    await author.changeSettings({ prayerGoal: 7 })
    await syncFully(author)
    const backup = await takeBackup(author)
    expect(backup).toHaveProperty(author.settingsId)
    await author.stop()

    server = new FakeVaultServer()
    keys = await createAccountKeys()
    const device = await startDevice('restorer')
    await restore(device, backup)

    await expectFullyRestored(device)
    expect([...server.items.keys()].sort()).toEqual(ITEM_IDS)
  })

  it('restores the rest when one doc can\'t be stored, says so, and repairs it when run again', async () => {
    const backup = await backUpUnsyncedItems()
    const device = await startDevice('restorer')
    const { docStorage: storage } = device.services
    const save = storage.save.bind(storage)
    const failing = toDocumentIdFromItemId(ITEM_IDS[1])
    const spy = vi.spyOn(storage, 'save').mockImplementation(async (key, data) => {
      if (key[0] === failing) throw new DOMException('The disk is full', 'QuotaExceededError')
      return save(key, data)
    })

    await expect(restore(device, backup)).rejects.toThrow('Failed to restore 1 of 3 items')
    expect((await device.liveIds()).sort()).toEqual([ITEM_IDS[0], ITEM_IDS[2]])

    await device.crash()
    spy.mockRestore()
    await device.start()
    await expectListedItemsReadable(device)
    await syncFully(device)
    expect(await device.quarantined()).toEqual([])

    await restore(device, backup)
    await expectFullyRestored(device)
  })

  it('fetches an item whose copy in the backup is damaged from the server', async () => {
    const author = await startDevice('author')
    for (const id of ITEM_IDS) await author.create(id, { title: id })
    await syncFully(author)
    const backup = { ...await takeBackup(author), [ITEM_IDS[0]]: 'AAAA' }

    const device = await startDevice('restorer')
    await expect(restore(device, backup)).rejects.toThrow('Failed to restore 1 of 3 items')
    expect(await device.liveIds()).not.toContain(ITEM_IDS[0])

    // The restore asked for a manifest sync, so an ordinary poll is enough
    await device.poll()
    expect((await device.liveIds()).sort()).toEqual(ITEM_IDS)
    await expectListedItemsReadable(device)
    expect(await device.quarantined()).toEqual([])
  })

  it('doesn\'t list an item the backup lists without its content', async () => {
    const { [ITEM_IDS[2]]: _, ...backup } = await backUpUnsyncedItems()
    const device = await startDevice('restorer')

    expect((await restore(device, backup)).sort()).toEqual([ITEM_IDS[0], ITEM_IDS[1]])
    await syncFully(device)

    expect((await device.liveIds()).sort()).toEqual([ITEM_IDS[0], ITEM_IDS[1]])
    expect(await device.quarantined()).toEqual([])
  })

  it('leaves an item deleted since the backup deleted, here and on the server', async () => {
    const device = await startDevice('restorer')
    for (const id of ITEM_IDS) await device.create(id, { title: id })
    await syncFully(device)
    const backup = await takeBackup(device)
    await device.edit(ITEM_IDS[0], { deleted: true })
    await syncFully(device)

    await restore(device, backup)
    await device.crash()
    await device.start()
    await syncFully(device)

    expect((await device.liveIds()).sort()).toEqual([ITEM_IDS[1], ITEM_IDS[2]])
    expect(await device.tombstoneIds()).toEqual([ITEM_IDS[0]])
    expect(server.items.get(ITEM_IDS[0])?.deleted).toBe(true)
  })

  it('restores items when the backup\'s index can\'t be read', async () => {
    const backup = { ...await backUpUnsyncedItems(), [ACCOUNT_INDEX_DOCUMENT_ID]: 'AAAA' }
    const device = await startDevice('restorer')
    expect((await restore(device, backup)).sort()).toEqual(ITEM_IDS)
    await expectFullyRestored(device)
  })
})
