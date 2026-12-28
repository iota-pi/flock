import * as Automerge from '@automerge/automerge/slim'
import { TRPCClientError } from '@trpc/client'
import type { ItemId } from '@vault/shared'
import type { Keyring } from '../keys/Keyring'
import { SYNC_METADATA_KEYS } from '../shared/syncMetadataStorage'
import { FakeVaultServer } from './__test__/FakeVaultServer'
import { createAccountKeys, Device, installLocalStorage } from './__test__/syncLogHarness'

const DAY_MS = 24 * 60 * 60 * 1000

/** Whether each change reaches the log as well as a snapshot, whatever comes between the two */
describe('changes that reach a snapshot before the log', () => {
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

  /** The item as the log's rows alone give it */
  async function readFromLog(itemId: ItemId): Promise<Record<string, unknown>> {
    let doc = Automerge.init<Record<string, unknown>>()
    for (const row of server.rows.filter(entry => entry.itemId === itemId)) {
      doc = Automerge.loadIncremental(doc, await keys.decryptBytes(row.encryptedMessage, itemId))
    }
    return doc
  }

  async function readFromSnapshot(itemId: ItemId): Promise<Record<string, unknown>> {
    return Automerge.load(await keys.decryptBytes(server.items.get(itemId)!.snapshot!, itemId))
  }

  /** Runs `act` once, after the next poll's push and before its snapshot phase */
  function beforeNextUpload(device: Device, act: () => Promise<unknown>): void {
    const pusher = device.services.snapshotPusher
    const pushDue = pusher.pushDue.bind(pusher)
    vi.spyOn(pusher, 'pushDue').mockImplementationOnce(async signal => {
      await act()
      await pushDue(signal)
    })
  }

  /** The server stores the next upload, but the device sees a network error */
  function loseNextUploadResponse(): void {
    const put = server.putSnapshots.bind(server)
    vi.spyOn(server, 'putSnapshots').mockImplementationOnce(input => {
      put(input)
      throw TRPCClientError.from(new TypeError('Failed to fetch'))
    })
  }

  async function itemWithLateEdit() {
    const a = await startDevice('device-a')
    const itemId = await a.create('item-1', { title: 'first' })
    await a.sync()
    await a.edit(itemId, { title: 'second' })
    beforeNextUpload(a, () => a.edit(itemId, { late: 'edit' }))
    return { a, itemId }
  }

  it('logs an edit made between the push and the upload at the next poll', async () => {
    const { a, itemId } = await itemWithLateEdit()
    await a.uploadSnapshots()
    expect(await readFromSnapshot(itemId)).toMatchObject({ late: 'edit' })
    await a.poll()
    expect(await readFromLog(itemId)).toMatchObject({ late: 'edit' })
    expect(await a.pending()).toEqual([])
  })

  it('logs it though the upload\'s response is lost and a quota holds the push past a manifest sync', async () => {
    const { a, itemId } = await itemWithLateEdit()
    loseNextUploadResponse()
    await a.uploadSnapshots()
    expect(server.items.get(itemId)!.version).toBe(2)

    server.isOverLogQuota = true
    await a.manifestSync()
    server.isOverLogQuota = false
    a.context.session.outboundQuota.lift()
    expect(await a.poll()).toBe('success')

    expect({ log: (await readFromLog(itemId)).late, pending: await a.pending() }).toEqual({ log: 'edit', pending: [] })
  })

  it('logs it though another device builds on the snapshot while its author is away past the TTL', async () => {
    const { a, itemId } = await itemWithLateEdit()
    await a.uploadSnapshots()
    await a.stop()

    const b = await startDevice('device-b')
    await b.sync()
    await b.edit(itemId, { theirs: 'from B' })
    await b.sync()

    await a.withSyncMetadata(store => store.write({
      put: { [SYNC_METADATA_KEYS.LOG_LAST_PULL_AT]: Date.now() - 26 * DAY_MS },
    }))
    await a.start()
    expect(await a.poll()).toBe('success')

    expect({ log: (await readFromLog(itemId)).late, pending: await a.pending() }).toEqual({ log: 'edit', pending: [] })
  })

  it('keeps it when its author is lost after that, and the snapshot turns out not to decrypt', async () => {
    const b = await startDevice('device-b')
    const { a, itemId } = await itemWithLateEdit()
    await b.sync()
    await b.manifestSync()
    loseNextUploadResponse()
    await a.uploadSnapshots()
    server.isOverLogQuota = true
    await a.manifestSync()
    server.isOverLogQuota = false
    a.context.session.outboundQuota.lift()
    // The author syncs cleanly more than once, and shows nothing waiting, before it's lost
    expect([await a.poll(), await a.poll(), await a.pending()]).toEqual(['success', 'success', []])
    await a.stop()

    const { snapshot } = server.items.get(itemId)!
    snapshot!.cipher = `${snapshot!.cipher[0] === 'A' ? 'B' : 'A'}${snapshot!.cipher.slice(1)}`
    await b.manifestSync()
    await b.edit(itemId, { theirs: 'from B' })
    await b.sync()
    await b.manifestSync()

    expect(await b.read(itemId)).toMatchObject({ theirs: 'from B', late: 'edit' })
  })

  it('logs a stored change whose pending mark was lost, once the item is dirty', async () => {
    const a = await startDevice('device-a')
    const itemId = await a.create('item-1', { title: 'first' })
    await a.sync()
    await a.services.docStore.changeDocument(itemId, draft => { Object.assign(draft, { late: 'edit' }) })
    await a.flushDocs([itemId])
    a.services.snapshotSchedule.markItemDirty(itemId, 0)
    await a.sync()
    expect(await readFromSnapshot(itemId)).toMatchObject({ late: 'edit' })
    expect(await readFromLog(itemId)).toMatchObject({ late: 'edit' })
  })
})
