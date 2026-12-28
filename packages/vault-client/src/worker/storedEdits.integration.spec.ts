import { IDBDatabase } from 'fake-indexeddb'
import type { Keyring } from '../keys/Keyring'
import { getSealedAutomergeDBName } from '../shared/localDatabaseNames'
import type { VaultDoc } from '../shared/types'
import { resetQuotaExceededStatus } from '../utils/storageManager'
import { FakeVaultServer } from './__test__/FakeVaultServer'
import { createAccountKeys, Device, installLocalStorage } from './__test__/syncLogHarness'
import type { SyncDomain } from './domain'
import { passthroughCodec } from './domain'
import type { ClientEvent } from './SyncEventHub'

const domain: SyncDomain = {
  codec: passthroughCodec,
  syncedMetadataKeys: ['theme'],
  hooks: {
    remapReferences: (doc, from, to) => (doc.member === from ? { member: to } as Partial<VaultDoc> : null),
  },
}

/** An edit is stored before its caller hears back, or the user is told (see "Doc storage" in docs/sync-design.md) */
describe('storing edits', () => {
  let server: FakeVaultServer
  let device: Device

  beforeEach(async () => {
    installLocalStorage()
    resetQuotaExceededStatus()
    server = new FakeVaultServer()
    const keys: Keyring = await createAccountKeys()
    device = await new Device('device-a', server, keys, { config: { domain, localKeys: keys } }).start()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    if (!device.context.session.isShutdown) await device.stop()
  })

  function listen(): ClientEvent[] {
    const events: ClientEvent[] = []
    device.context.clientEventHub.subscribe(event => { events.push(event) })
    return events
  }

  const typesOf = (events: ClientEvent[]) => events.map(({ type }) => type)

  /** Has every write to the docs' database fail as if the disk were full, until the spy is restored */
  function fillDisk() {
    const docsDatabase = getSealedAutomergeDBName(device.name)
    const { transaction } = IDBDatabase.prototype
    return vi.spyOn(IDBDatabase.prototype, 'transaction')
      .mockImplementation(function (this: IDBDatabase, stores, mode) {
        if (this.name === docsDatabase && mode === 'readwrite') {
          throw new DOMException('The disk is full', 'QuotaExceededError')
        }
        return transaction.call(this, stores, mode)
      })
  }

  async function restartAfterCrash(): Promise<void> {
    await device.crash()
    await device.start()
  }

  it('keeps an edit and its mark through a crash straight after it returns', async () => {
    const itemId = await device.create('item-1', { title: 'one' })
    await device.sync()
    device.setOnline(false)

    await device.edit(itemId, { title: 'two' })
    await restartAfterCrash()

    expect(await device.read(itemId)).toMatchObject({ title: 'two' })
    expect(await device.pending()).toEqual([itemId])
  })

  it('keeps a setting and its mark through a crash straight after it returns', async () => {
    await device.changeSettings({ theme: 'light' })
    await device.sync()

    await device.changeSettings({ theme: 'dark' })
    await restartAfterCrash()

    expect(await device.read(device.settingsId)).toMatchObject({ theme: 'dark' })
    expect(await device.pending()).toEqual([device.settingsId])
  })

  it('never stores a setting without its mark', async () => {
    await device.changeSettings({ theme: 'light' })
    await device.sync()
    vi.spyOn(device.services.changeOutbox, 'mark').mockRejectedValue(new Error('The disk failed'))

    await device.changeSettings({ theme: 'dark' })
    await restartAfterCrash()

    expect(await device.read(device.settingsId)).toMatchObject({ theme: 'light' })
  })

  it('tells the user when an edit can not be stored, and stores it with the next save', async () => {
    const itemId = await device.create('item-1', { title: 'one' })
    await device.sync()
    const events = listen()
    vi.spyOn(device.services.docs, 'flush').mockRejectedValueOnce(new Error('The disk failed'))

    await device.edit(itemId, { title: 'two' })

    expect(events).toContainEqual(expect.objectContaining({ type: 'mutationFailed', mutationType: 'edit' }))
    expect(await device.read(itemId)).toMatchObject({ title: 'two' })
    expect(await device.pending()).toEqual([itemId])

    await device.edit(itemId, { body: 'more' })
    await restartAfterCrash()
    expect(await device.read(itemId)).toMatchObject({ title: 'two', body: 'more' })
  })

  it('keeps an edit made while storage is full in memory, for `retrySave` to store', async () => {
    const itemId = await device.create('item-1', { title: 'one' })
    await device.sync()
    device.setOnline(false)
    const events = listen()
    const fullDisk = fillDisk()

    await device.edit(itemId, { title: 'two' })

    expect(typesOf(events)).toContain('quotaExceeded')
    expect(typesOf(events)).not.toContain('mutationFailed')
    expect(await device.read(itemId)).toMatchObject({ title: 'two' })
    expect(await device.pending()).toEqual([itemId])

    fullDisk.mockRestore()
    expect(await device.context.retrySave()).toEqual({ success: true })
    await restartAfterCrash()
    expect(await device.read(itemId)).toMatchObject({ title: 'two' })
  })

  it('never records a delete in the index that a full disk kept out of the doc', async () => {
    const itemId = await device.create('item-1', { title: 'one' })
    await device.sync()
    device.setOnline(false)
    const events = listen()
    const fullDisk = fillDisk()

    await device.edit(itemId, { deleted: true })

    expect(typesOf(events)).toContain('quotaExceeded')
    expect(typesOf(events)).toContain('mutationFailed')
    expect(await device.tombstoneIds()).toEqual([])
    expect(await device.pending()).toEqual([itemId])

    await device.crash()
    fullDisk.mockRestore()
    await device.start()
    expect(await device.liveIds()).toEqual([itemId])
    expect(await device.read(itemId)).toMatchObject({ title: 'one' })
  })

  it('refuses an edit made once the docs have shut down, and tells the user', async () => {
    const itemId = await device.create('item-1', { title: 'one' })
    await device.sync()
    const events = listen()
    // The rest of the engine is still running, as it is while a tab that was displaced stops
    await device.services.docs.shutdown()

    await device.edit(itemId, { title: 'two' })
    await device.changeSettings({ theme: 'dark' })

    expect(events).toContainEqual(expect.objectContaining({ type: 'mutationFailed', mutationType: 'edit' }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'mutationFailed', mutationType: 'metadata' }))
    await device.restart()
    expect(await device.read(itemId)).toMatchObject({ title: 'one' })
    expect(await device.pending()).toEqual([])
  })

  it('stores what a failed save left in memory when it shuts down', async () => {
    const itemId = await device.create('item-1', { title: 'one' })
    vi.spyOn(device.services.docs, 'flush').mockRejectedValueOnce(new Error('The disk failed'))
    await device.edit(itemId, { title: 'two' })

    await device.restart()

    expect(await device.read(itemId)).toMatchObject({ title: 'two' })
  })

  it.each([
    ['', undefined],
    [', even if a doc can\'t be stored', new Error('The disk failed')],
  ])('stores the docs, then closes their database, then the sync log\'s, clearing nothing%s', async (_, failure) => {
    const itemId = await device.create('item-1', { title: 'one' })
    const { docs, docStorage, syncLogDatabase } = device.services
    vi.spyOn(docs, 'flush').mockRejectedValueOnce(new Error('The disk failed'))
    await device.edit(itemId, { title: 'two' })
    const steps: string[] = []
    const save = docStorage.save.bind(docStorage)
    vi.spyOn(docStorage, 'save').mockImplementation(async (...args) => {
      steps.push('save')
      if (failure) throw failure
      await save(...args)
    })
    const closeDocs = docStorage.close.bind(docStorage)
    vi.spyOn(docStorage, 'close').mockImplementation(async () => {
      steps.push('close docs')
      await closeDocs()
    })
    const closeLog = syncLogDatabase.close.bind(syncLogDatabase)
    vi.spyOn(syncLogDatabase, 'close').mockImplementation(async () => {
      steps.push('close sync log')
      await closeLog()
    })
    const removeRange = vi.spyOn(docStorage, 'removeRange')

    await device.stop()
    await device.stop()

    expect(steps).toEqual(['save', 'close docs', 'close sync log'])
    expect(removeRange).not.toHaveBeenCalled()
    await device.start()
    expect(await device.read(itemId)).toMatchObject({ title: failure ? 'one' : 'two' })
  })

  it('keeps references repointed to a recreated item through a crash', async () => {
    const itemId = await device.create('item-1', { title: 'one' })
    const groupId = await device.create('group-1', { member: itemId })
    const otherId = await device.create('group-2', { member: itemId })
    await device.sync()
    const { docs, itemOperations } = device.services
    // The first of the two fails to store, which mustn't stop the second
    const flush = docs.flush.bind(docs)
    let hasFailed = false
    vi.spyOn(docs, 'flush').mockImplementation(async ids => {
      const isFirst = !hasFailed && ids?.length === 1 && docs.get(ids[0])?.doc().id === groupId
      if (isFirst) {
        hasFailed = true
        throw new Error('The disk failed')
      }
      await flush(ids)
    })

    const newId = await itemOperations.recreateOversizedItem(itemId)

    expect(hasFailed).toBe(true)
    expect(await device.read(groupId)).toMatchObject({ member: newId })
    await restartAfterCrash()
    expect(await device.read(otherId)).toMatchObject({ member: newId })
    expect(await device.pending()).toEqual(expect.arrayContaining([groupId, otherId]))
  })
})
