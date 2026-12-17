import { installLocalStorage } from '../__test__/syncLogHarness'
import { LogCursorStore } from './LogCursorStore'

describe('LogCursorStore', () => {
  beforeEach(() => {
    installLocalStorage()
  })

  it('forgets the last finished pull when the cursor is rewound', async () => {
    const store = new LogCursorStore('account-1')
    await store.save({ cursor: 5, lastPullAt: 1000 })
    expect(await store.load()).toEqual({ cursor: 5, lastPullAt: 1000 })

    await store.save({ cursor: 0, lastPullAt: null })

    expect(await new LogCursorStore('account-1').load()).toEqual({ cursor: 0, lastPullAt: null })
  })
})
