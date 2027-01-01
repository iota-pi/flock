import type { ItemId } from '@vault/shared'
import { SyncBridge, storeSink } from 'src/app/vault/syncBridge'
import { getBlankPerson, type Item } from 'src/state/items'
import { useAppStore } from 'src/state/store'
import { archiveWithUndo } from './archive'

const ids = ['alice', 'bob', 'carol'] as ItemId[]
const isArchived = (id: ItemId) => useAppStore.getState().items[id].archived

describe('archiveWithUndo', () => {
  beforeEach(() => {
    vi.spyOn(SyncBridge, 'mutateItem').mockResolvedValue(undefined)
    useAppStore.setState({
      message: null,
      items: Object.fromEntries(ids.map(id => [id, { ...getBlankPerson(id, false), name: id }])) as Record<ItemId, Item>,
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    useAppStore.setState({ message: null })
  })

  it('brings back only the items it archived, and keeps later edits', () => {
    useAppStore.getState().optimisticUpdateItem('bob', { archived: true })

    archiveWithUndo(ids)
    expect(ids.map(isArchived)).toEqual([true, true, true])
    expect(useAppStore.getState().message?.message).toBe('2 items archived')

    useAppStore.getState().optimisticUpdateItem('alice', { name: 'Alicia' })
    useAppStore.getState().message?.action?.onClick()

    expect(ids.map(isArchived)).toEqual([false, true, false])
    expect(useAppStore.getState().items[ids[0]].name).toBe('Alicia')
    expect(vi.mocked(SyncBridge.mutateItem)).toHaveBeenLastCalledWith('carol', { archived: false })
  })

  it('names a single item, or its type if it has no name', () => {
    archiveWithUndo([ids[0]])
    expect(useAppStore.getState().message?.message).toBe('alice archived')

    useAppStore.getState().optimisticUpdateItem('bob', { name: '' })
    archiveWithUndo([ids[1]])
    expect(useAppStore.getState().message?.message).toBe('Person archived')
  })

  it('offers nothing when everything was already archived', () => {
    useAppStore.getState().optimisticUpdateItem('bob', { archived: true })
    archiveWithUndo([ids[1]])
    expect(useAppStore.getState().message).toBeNull()
  })

  it('withdraws the offer when the vault locks, but keeps plain messages', () => {
    archiveWithUndo([ids[0]])
    storeSink.reset()
    expect(useAppStore.getState().message).toBeNull()

    useAppStore.getState().setMessage({ message: 'Saved' })
    storeSink.reset()
    expect(useAppStore.getState().message?.message).toBe('Saved')
  })
})
