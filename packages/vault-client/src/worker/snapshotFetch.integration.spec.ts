import { TRPCClientError } from '@trpc/client'
import type { ItemId } from '@vault/shared'
import type { Keyring } from '../keys/Keyring'
import { SYNC_BATCH_SIZES, SYNC_TIMEOUTS } from '../shared/syncConfig'
import { FakeVaultServer } from './__test__/FakeVaultServer'
import { createAccountKeys, Device, installLocalStorage } from './__test__/syncLogHarness'

const ITEM_COUNT = 300
const BATCH = SYNC_BATCH_SIZES.hydrationFetch

describe('fetching snapshots while some requests fail', () => {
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
    vi.useRealTimers()
    vi.restoreAllMocks()
    await Promise.all(devices.splice(0).map(device => device.context.session.isShutdown ? null : device.stop()))
  })

  async function createItems(device: Device): Promise<ItemId[]> {
    const itemIds: ItemId[] = []
    for (let i = 0; i < ITEM_COUNT; i += 1) {
      itemIds.push(await device.create(`item-${i}`, { title: 'first' }))
    }
    await device.sync()
    expect(server.items.size).toBe(ITEM_COUNT)
    return itemIds
  }

  /** Makes every `nth` snapshot request fail, as a poor connection does. Returns the items the others sent. */
  function dropSnapshotRequests(nth: number): { sent: string[] } {
    const fetch = server.fetchSnapshotsByIds.bind(server)
    const sent: string[] = []
    let requests = 0
    vi.spyOn(server, 'fetchSnapshotsByIds').mockImplementation(input => {
      requests += 1
      if (requests % nth === 0) throw TRPCClientError.from(new TypeError('Failed to fetch'))
      const response = fetch(input)
      sent.push(...response.items.map(({ item }) => item))
      return response
    })
    return { sent }
  }

  async function countWithTitle(device: Device, itemIds: ItemId[], title: string): Promise<number> {
    const items = await Promise.all(itemIds.map(itemId => device.read(itemId)))
    return items.filter(item => item?.title === title).length
  }

  /** Starts the device's sync as the app does, without leaving the orchestrator polling on its own schedule */
  async function bootstrap(device: Device): Promise<void> {
    try {
      await device.context.bootstrapItems()
    } finally {
      await device.services.orchestrator.shutdown()
    }
  }

  it('keeps what a new device has downloaded, and never fetches it again', async () => {
    const a = await startDevice('device-a')
    const itemIds = await createItems(a)
    // So that only the snapshots can bring the items
    server.expireLog()
    const { sent } = dropSnapshotRequests(3)
    const b = await startDevice('device-b')
    const setDegradedPull = vi.spyOn(b.context.statusManager, 'setDegradedPull')

    await bootstrap(b)
    expect(await b.liveIds()).toHaveLength(2 * BATCH)
    expect(b.services.puller.isCaughtUp).toBe(false)

    // What it has is stored, so a crash loses none of it
    await b.crash()
    await b.start()
    expect(await b.poll()).toBe('failure')
    expect(await b.liveIds()).toHaveLength(4 * BATCH)
    expect(await b.poll()).toBe('success')

    expect(await countWithTitle(b, itemIds, 'first')).toBe(ITEM_COUNT)
    expect(sent.toSorted()).toEqual(itemIds.toSorted())
    expect(b.services.puller.isCaughtUp).toBe(true)
    expect(b.services.manifestSyncManager.lastResult).toEqual({ success: true })
    expect(setDegradedPull).not.toHaveBeenCalledWith(true)
  })

  it('still fails to start a new device that gets nothing', async () => {
    const a = await startDevice('device-a')
    await a.create('item-1', { title: 'first' })
    await a.sync()
    dropSnapshotRequests(1)
    const b = await startDevice('device-b')

    await expect(bootstrap(b)).rejects.toThrow('Could not load the account\'s items')
  })

  it('keeps the progress of a device catching up, which pushes and uploads only once it has merged everything', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    const itemIds = await createItems(a)
    await b.sync()
    await b.manifestSync()
    b.setOnline(false)
    await b.edit(itemIds[0], { body: 'from b' })
    for (const itemId of itemIds) await a.edit(itemId, { title: 'second' })
    await a.sync()
    server.expireLog()
    vi.advanceTimersByTime(SYNC_TIMEOUTS.logCatchUpAge + 1)

    const { sent } = dropSnapshotRequests(3)
    const writes: Array<{ merged: number }> = []
    const noteWrite = () => {
      const { itemSyncState } = b.services
      writes.push({ merged: itemIds.filter(itemId => itemSyncState.getBaseVersion(itemId) >= 2).length })
    }
    const pollLog = server.pollLog.bind(server)
    vi.spyOn(server, 'pollLog').mockImplementation(input => {
      if ((input.push?.length ?? 0) > 0) noteWrite()
      return pollLog(input)
    })
    const putSnapshots = server.putSnapshots.bind(server)
    vi.spyOn(server, 'putSnapshots').mockImplementation(input => {
      noteWrite()
      return putSnapshots(input)
    })
    b.setOnline(true)

    for (const merged of [2 * BATCH, 4 * BATCH]) {
      expect(await b.poll()).toBe('failure')
      expect(await countWithTitle(b, itemIds, 'second')).toBe(merged)
      expect(writes).toEqual([])
      expect(b.services.puller.isCaughtUp).toBe(false)
    }
    expect(await b.poll()).toBe('success')
    await b.uploadSnapshots()

    expect(await countWithTitle(b, itemIds, 'second')).toBe(ITEM_COUNT)
    expect(sent.toSorted()).toEqual(itemIds.toSorted())
    expect(writes.length).toBeGreaterThan(1)
    expect(new Set(writes.map(({ merged }) => merged))).toEqual(new Set([ITEM_COUNT]))
    vi.mocked(server.fetchSnapshotsByIds).mockRestore()
    await a.poll()
    expect(await a.read(itemIds[0])).toMatchObject({ title: 'second', body: 'from b' })
  })

  it('runs an hourly sync again at the next poll when its snapshot request failed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const a = await startDevice('device-a')
    const b = await startDevice('device-b')
    const itemId = await a.create('item-1', { title: 'first' })
    await a.sync()
    await b.sync()
    await b.manifestSync()
    await a.editInSnapshotOnly(itemId, { title: 'second' })
    vi.advanceTimersByTime(SYNC_TIMEOUTS.manifestSyncInterval)
    vi.spyOn(server, 'fetchSnapshotsByIds').mockImplementationOnce(() => {
      throw TRPCClientError.from(new TypeError('Failed to fetch'))
    })

    expect(await b.poll()).toBe('failure')
    expect((await b.read(itemId))?.title).toBe('first')
    expect(await b.poll()).toBe('success')

    expect((await b.read(itemId))?.title).toBe('second')
  })
})
