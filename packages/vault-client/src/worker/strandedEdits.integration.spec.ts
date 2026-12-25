import type { ItemId } from '@vault/shared'
import type { Keyring } from '../keys/Keyring'
import { FakeVaultServer } from './__test__/FakeVaultServer'
import { createAccountKeys, Device, installLocalStorage } from './__test__/syncLogHarness'

describe('edits that lost their pending mark', () => {
  let server: FakeVaultServer
  let keys: Keyring
  let devices: Device[]

  async function startDevice(name: string): Promise<Device> {
    const device = new Device(name, server, keys, { config: { localKeys: keys } })
    devices.push(device)
    return device.start()
  }

  beforeEach(async () => {
    installLocalStorage()
    server = new FakeVaultServer()
    keys = await createAccountKeys()
    devices = []
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.all(devices.map(device => device.context.session.isShutdown ? null : device.stop()))
  })

  /** Clears the item's mark without pushing, as a poll did while the doc was still loading */
  async function strand(device: Device, id: ItemId): Promise<void> {
    const { itemSyncState } = device.services
    await itemSyncState.clearPending(id, itemSyncState.getPendingTick(id)!)
  }

  async function createSynced(device: Device, id: string): Promise<ItemId> {
    const itemId = await device.create(id, { title: 'first' })
    await device.sync()
    return itemId
  }

  it('pushes them after the next manifest sync, in a later session', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    const id = await createSynced(a, 'item-1')
    await a.edit(id, { title: 'stranded' })
    await strand(a, id)
    await a.restart()

    await a.manifestSync()
    expect(await a.pending()).toEqual([id])
    await a.poll()

    expect(await a.pending()).toEqual([])
    await b.poll()
    expect(await b.read(id)).toMatchObject({ title: 'stranded' })
  })

  it('marks and pushes nothing when every change was sent', async () => {
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    const ids = [await createSynced(a, 'item-1'), await createSynced(a, 'item-2')]
    await b.sync()
    await b.edit(ids[0], { title: 'from b' })
    await b.sync()
    await a.poll()
    await a.restart()
    const rows = server.rows.length

    await a.manifestSync()
    expect(await a.pending()).toEqual([])
    await a.poll()

    expect(server.rows.length).toBe(rows)
  })

  it('leaves an item alone whose server heads are only behind the server\'s snapshot', async () => {
    const a = await startDevice('device-a')
    const id = await createSynced(a, 'item-1')
    const oldHeads = (await a.heads(id))!
    await a.edit(id, { title: 'second' })
    await a.sync()
    a.services.itemSyncState.setServerHeads(id, oldHeads)

    await a.manifestSync()

    expect(await a.pending()).toEqual([])
  })

  it('leaves quarantined, held, deleted and never synced items alone', async () => {
    const a = await startDevice('device-a')
    const quarantined = await createSynced(a, 'quarantined')
    const held = await createSynced(a, 'held')
    const deleted = await createSynced(a, 'deleted')
    const unsynced = await a.create('unsynced', { title: 'first' })
    await strand(a, unsynced)
    for (const id of [quarantined, held]) {
      await a.edit(id, { title: 'edited' })
      await strand(a, id)
    }
    await a.edit(deleted, { deleted: true })
    await strand(a, deleted)
    await a.services.recoveryManager.quarantine(quarantined, 'unknown', { code: 'hydrationFailed' })
    vi.spyOn(a.services.itemSyncState, 'isHeld').mockImplementation(id => id === held)
    const mark = vi.spyOn(a.services.changeOutbox, 'mark')

    await a.services.manifestSyncManager.sync('now', new AbortController().signal)

    expect(mark).not.toHaveBeenCalled()
  })
})
