import type { ItemId } from '@vault/shared'
import { useAppStore } from 'src/state/store'

const ORDER = ['a', 'b', 'c'] as ItemId[]
const [A, B] = ORDER

const flow = () => {
  const { current, lastOverlay } = useAppStore.getState()
  return { current, lastOverlay }
}

describe('prayerFlowSlice', () => {
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState(), true)
  })

  it('starts on the overview with nothing to slide away', () => {
    expect(flow()).toEqual({ current: { type: 'overview' }, lastOverlay: null })
  })

  it('showItem shows an item, with the order of the session', () => {
    useAppStore.getState().showItem(B, ORDER)

    expect(flow()).toEqual({
      current: { type: 'active', itemId: B, order: ORDER },
      lastOverlay: { type: 'active', itemId: B, order: ORDER },
    })
  })

  it('finish records how many items were prayed for', () => {
    useAppStore.getState().showItem(A, ORDER)
    useAppStore.getState().finish(4)

    expect(flow()).toEqual({
      current: { type: 'finished', prayedCount: 4 },
      lastOverlay: { type: 'finished', prayedCount: 4 },
    })
  })

  // The page keeps drawing the last overlay while it slides out of view
  it('showOverview keeps the last overlay', () => {
    useAppStore.getState().showItem(B, ORDER)
    useAppStore.getState().showOverview()

    expect(flow()).toEqual({
      current: { type: 'overview' },
      lastOverlay: { type: 'active', itemId: B, order: ORDER },
    })
  })

  it('returns to an item after the overview, even the one that was last shown', () => {
    useAppStore.getState().showItem(B, ORDER)
    useAppStore.getState().showOverview()
    useAppStore.getState().showItem(B, ORDER)

    expect(flow().current).toEqual({ type: 'active', itemId: B, order: ORDER })
  })

  it('leaves the state alone when nothing would change', () => {
    const { finish, showItem, showOverview } = useAppStore.getState()

    const overview = flow()
    showOverview()
    expect(flow().current).toBe(overview.current)

    showItem(B, ORDER)
    const active = flow()
    showItem(B, [...ORDER])
    expect(flow().current).toBe(active.current)
    expect(flow().lastOverlay).toBe(active.lastOverlay)

    showItem(B, [...ORDER].reverse())
    expect(flow().current).toEqual({ type: 'active', itemId: B, order: [...ORDER].reverse() })

    finish(2)
    const finished = flow()
    finish(2)
    expect(flow().current).toBe(finished.current)
  })
})
