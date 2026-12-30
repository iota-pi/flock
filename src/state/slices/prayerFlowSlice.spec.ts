import { useAppStore } from 'src/state/store'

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

  it.each(['startAt', 'setActiveIndex'] as const)('%s shows the item at an index', action => {
    useAppStore.getState()[action](2)

    expect(flow()).toEqual({
      current: { type: 'active', index: 2 },
      lastOverlay: { type: 'active', index: 2 },
    })
  })

  it('finish records how many items were prayed for', () => {
    useAppStore.getState().startAt(0)
    useAppStore.getState().finish(4)

    expect(flow()).toEqual({
      current: { type: 'finished', prayedCount: 4 },
      lastOverlay: { type: 'finished', prayedCount: 4 },
    })
  })

  // The page keeps drawing the last overlay while it slides out of view
  it('showOverview keeps the last overlay', () => {
    useAppStore.getState().startAt(1)
    useAppStore.getState().showOverview()

    expect(flow()).toEqual({
      current: { type: 'overview' },
      lastOverlay: { type: 'active', index: 1 },
    })
  })

  it('returns to an item after the overview, even the one that was last shown', () => {
    useAppStore.getState().startAt(1)
    useAppStore.getState().showOverview()
    useAppStore.getState().startAt(1)

    expect(flow().current).toEqual({ type: 'active', index: 1 })
  })

  it('leaves the state alone when nothing would change', () => {
    const { finish, setActiveIndex, showOverview, startAt } = useAppStore.getState()

    const overview = flow()
    showOverview()
    expect(flow().current).toBe(overview.current)

    startAt(1)
    const active = flow()
    startAt(1)
    setActiveIndex(1)
    expect(flow().current).toBe(active.current)
    expect(flow().lastOverlay).toBe(active.lastOverlay)

    finish(2)
    const finished = flow()
    finish(2)
    expect(flow().current).toBe(finished.current)
  })
})
