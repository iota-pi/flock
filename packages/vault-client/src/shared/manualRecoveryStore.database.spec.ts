import { IDBFactory, IDBKeyRange as FakeIDBKeyRange, IDBObjectStore as FakeIDBObjectStore } from 'fake-indexeddb'
import type { ItemId } from '@vault/shared'
import type { KeyValueStore } from '../utils/KeyValueStore'
import { deleteDatabase } from '../utils/deleteDatabase'
import { closeUnexpectedly, collectConnections, listDatabaseNames } from '../worker/__test__/closedDatabase'
import { loadLocalForage } from '../worker/__test__/realLocalForage'
import {
  clearManualRecoveryEntries,
  createManualRecoveryStore,
  readManualRecoveryCount,
  readManualRecoveryEntries,
  removeManualRecoveryEntryIfMatches,
  upsertManualRecoveryEntry,
} from './manualRecoveryStore'

const accountId = 'account-1'
// Never change these: devices have entries stored under them
const NAME = 'test-vault-manual-recovery-account-1'
const STORE = 'manual-recovery-items'
const itemId = 'item-1' as ItemId

const oversized = { itemId, kind: 'oversized', detail: { code: 'oversized', sizeKb: 400 } } as const
const undecryptable = {
  itemId, kind: 'snapshotDecryption', detail: { code: 'decryptionFailed' }, serverVersion: 4,
} as const

describe('the manual recovery database', () => {
  const created: KeyValueStore[] = []

  /** A session's store, as in a tab of its own */
  function openSession(): KeyValueStore {
    const store = createManualRecoveryStore(accountId)
    created.push(store)
    return store
  }

  /** An older build's store, in a worker of its own */
  function openOldBuild(storeName = STORE): LocalForage {
    return loadLocalForage().createInstance({ name: NAME, storeName })
  }

  async function readVersion(): Promise<number | undefined> {
    return (await indexedDB.databases()).find(({ name }) => name === NAME)?.version
  }

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('IDBKeyRange', FakeIDBKeyRange)
  })

  afterEach(async () => {
    await Promise.all(created.splice(0).map(store => store.close()))
  })

  describe('shared with builds that used localforage', () => {
    it('reads and changes what one wrote, which then reads the result, at the same version', async () => {
      const old = openOldBuild()
      const { entry } = await upsertManualRecoveryEntry(openSession(), oversized)
      const { reason: _reason, ...persisted } = entry
      await old.setItem('item-2', { ...persisted, id: 'item-2', itemId: 'item-2' })
      expect(old.driver()).toBe(old.INDEXEDDB)
      const version = await readVersion()

      const store = openSession()
      expect((await readManualRecoveryEntries(store)).map(each => each.itemId).sort()).toEqual(['item-1', 'item-2'])
      await upsertManualRecoveryEntry(store, { ...oversized, detail: { code: 'oversized', sizeKb: 500 } })
      await removeManualRecoveryEntryIfMatches(store, 'item-2' as ItemId, () => true)

      expect(await old.keys()).toEqual(['item-1'])
      expect(await old.getItem('item-1')).toMatchObject({ id: 'item-1', kind: 'oversized', detail: { sizeKb: 500 } })
      expect(await readVersion()).toBe(version)
    })

    it('opens a database that localforage created', async () => {
      const old = openOldBuild()
      await old.setItem('item-1', { id: 'item-1', itemId, kind: 'oversized', detail: oversized.detail, createdAt: 1 })
      const version = await readVersion()

      const store = openSession()
      expect(await readManualRecoveryEntries(store)).toEqual([expect.objectContaining({ ...oversized, createdAt: 1 })])
      await upsertManualRecoveryEntry(store, { ...undecryptable, itemId: 'item-2' as ItemId })

      expect(await old.length()).toBe(2)
      expect(await readVersion()).toBe(version)
    })

    it('creates one that localforage opens without changing its version', async () => {
      const store = openSession()
      await upsertManualRecoveryEntry(store, oversized)
      expect(await readVersion()).toBe(1)

      const old = openOldBuild()
      expect(await old.getItem('item-1')).toMatchObject({ id: 'item-1', itemId, kind: 'oversized' })
      await old.setItem('item-2', { id: 'item-2', itemId: 'item-2', kind: 'unknown', createdAt: 1 })

      expect(await readManualRecoveryCount(store)).toBe(2)
      expect(await readVersion()).toBe(1)
    })

    // The migration app keeps a legacy store in the same database
    it('adds its store to a database that has only the legacy one', async () => {
      const legacy = openOldBuild('manual-recovery-metadata')
      await legacy.setItem('migrated', true)

      await upsertManualRecoveryEntry(openSession(), oversized)

      expect(await openOldBuild().keys()).toEqual(['item-1'])
      expect(await legacy.getItem('migrated')).toBe(true)
    })

    it('carries on after the legacy store is added', async () => {
      const store = openSession()
      await upsertManualRecoveryEntry(store, oversized)

      await openOldBuild('manual-recovery-metadata').setItem('migrated', true)

      expect(await readManualRecoveryCount(store)).toBe(1)
    })
  })

  describe('when a session\'s connection closes', () => {
    let store: KeyValueStore
    let connections: IDBDatabase[]

    beforeEach(async () => {
      connections = await collectConnections(async () => {
        store = openSession()
        await upsertManualRecoveryEntry(store, oversized)
      })
    })

    it('reopens a database that is still there', async () => {
      closeUnexpectedly(connections)

      await upsertManualRecoveryEntry(store, { ...undecryptable, itemId: 'item-2' as ItemId })
      expect(await readManualRecoveryCount(store)).toBe(2)
    })

    it.each([
      ['closing unexpectedly', () => closeUnexpectedly(connections)],
      // The deletion's versionchange event closes the connection instead
      ['yielding to the deletion', () => {}],
    ])('rejects for good if the database is gone after %s, leaving no new one', async (_, closeConnections) => {
      closeConnections()
      await deleteDatabase(NAME)

      const results = await Promise.allSettled([
        upsertManualRecoveryEntry(store, undecryptable),
        readManualRecoveryEntries(store),
        readManualRecoveryCount(store),
      ])
      for (const result of results) {
        // An AbortError would look like a cancelled poll
        expect(result).toMatchObject({
          status: 'rejected',
          reason: { name: 'Error', message: expect.stringMatching(/delet/) },
        })
      }
      await expect(upsertManualRecoveryEntry(store, undecryptable)).rejects.toThrow(/delet/)
      expect(await listDatabaseNames()).not.toContain(NAME)
    })
  })

  describe('with two tabs', () => {
    it.each([
      ['first', [oversized, undecryptable]],
      ['last', [undecryptable, oversized]],
    ])('keeps the stronger kind when it is reported %s', async (_, reports) => {
      const tabs = [openSession(), openSession()]
      await Promise.all(tabs.map(readManualRecoveryCount))

      await Promise.all(reports.map((report, i) => upsertManualRecoveryEntry(tabs[i], report)))

      expect(await readManualRecoveryEntries(tabs[0])).toEqual([
        expect.objectContaining({ kind: 'oversized', detail: oversized.detail, serverVersion: 4 }),
      ])
    })

    it('keeps an entry that replaced the one being resolved', async () => {
      const [reporting, resolving] = [openSession(), openSession()]
      await upsertManualRecoveryEntry(reporting, undecryptable)

      await Promise.all([
        upsertManualRecoveryEntry(reporting, oversized),
        removeManualRecoveryEntryIfMatches(resolving, itemId, new Set(['snapshotDecryption'])),
      ])

      expect((await readManualRecoveryEntries(resolving)).map(({ kind }) => kind)).toEqual(['oversized'])
    })
  })

  describe('clearing from the page', () => {
    /** Clears, checking that the connection it opened was closed */
    async function clear(): Promise<void> {
      const connections = await collectConnections(() => clearManualRecoveryEntries(accountId))
      expect(connections).toHaveLength(1)
      expect(() => connections[0].transaction(STORE)).toThrow(expect.objectContaining({ name: 'InvalidStateError' }))
    }

    it('works without a database', async () => {
      await clear()
      expect(await readManualRecoveryCount(openSession())).toBe(0)
    })

    it('does nothing without an account', async () => {
      await clearManualRecoveryEntries('')
      expect(await listDatabaseNames()).toEqual([])
    })

    it('clears a closed session\'s entries, and those a later one saved after a deletion', async () => {
      const session = openSession()
      await upsertManualRecoveryEntry(session, oversized)
      await session.close()
      await clear()
      expect(await readManualRecoveryCount(openSession())).toBe(0)

      await deleteDatabase(NAME)
      await clear()
      const later = openSession()
      await upsertManualRecoveryEntry(later, oversized)
      await clear()
      expect(await readManualRecoveryCount(later)).toBe(0)
    })

    it('clears while a worker that never closed is still connected', async () => {
      const [connection] = await collectConnections(() => upsertManualRecoveryEntry(openSession(), oversized))
      // As when the worker hangs, so it would never yield to a deletion
      connection.onversionchange = null

      await clear()

      expect(await openOldBuild().length()).toBe(0)
      connection.close()
    })

    it('clears while the legacy store is added, which makes the worker reconnect', async () => {
      const session = openSession()
      await upsertManualRecoveryEntry(session, oversized)

      await Promise.all([clearManualRecoveryEntries(accountId), openOldBuild('manual-recovery-metadata').clear()])

      expect(await readManualRecoveryCount(session)).toBe(0)
    })

    it('closes its connection when it fails', async () => {
      vi.spyOn(FakeIDBObjectStore.prototype, 'clear').mockImplementationOnce(() => {
        throw new DOMException('Storage fault', 'UnknownError')
      })
      const [connection] = await collectConnections(async () => {
        await expect(clearManualRecoveryEntries(accountId)).rejects.toThrow('Storage fault')
      })
      expect(() => connection.transaction(STORE)).toThrow(expect.objectContaining({ name: 'InvalidStateError' }))
    })
  })
})
