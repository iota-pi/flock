import { IDBFactory } from 'fake-indexeddb'
import { createSyncMetadataStore } from '../../shared/syncMetadataStorage'
import { watchCommits } from '../__test__/closedDatabase'
import { LogCursorStore } from './LogCursorStore'

describe('LogCursorStore', () => {
  let store: LogCursorStore

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    store = new LogCursorStore(createSyncMetadataStore('account-1'))
  })

  it('starts at the beginning of the log', async () => {
    expect(await store.load()).toEqual({ cursor: 0, lastPullAt: null })
  })

  it('forgets the last finished pull when the cursor is rewound', async () => {
    await store.save({ cursor: 5, lastPullAt: 1000 })
    expect(await store.load()).toEqual({ cursor: 5, lastPullAt: 1000 })

    await store.save({ cursor: 0, lastPullAt: null })

    expect(await new LogCursorStore(createSyncMetadataStore('account-1')).load()).toEqual({ cursor: 0, lastPullAt: null })
  })

  it('stores both values in one transaction, and reads them in one', async () => {
    const commits = watchCommits()
    await store.save({ cursor: 5, lastPullAt: 1000 })
    await store.save({ cursor: 0, lastPullAt: null })
    expect(commits.count).toBe(2)
    await store.load()
    expect(commits.count).toBe(3)
  })
})
