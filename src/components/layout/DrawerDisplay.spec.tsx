import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ThemeProvider } from '@mui/material/styles'
import { createMemoryRouter, RouterProvider } from 'react-router'
import type { ItemId } from '@vault/shared'
import { SyncBridge } from 'src/app/vault/syncBridge'
import * as itemMutations from 'src/features/items/mutations/itemMutations'
import { getBlankGroup, getBlankPerson, type Item } from 'src/state/items'
import { useAppStore } from 'src/state/store'
import getTheme from 'src/theme'
import { ArchiveIcon } from '../Icons'
import DrawerDisplay from './DrawerDisplay'

const ALICE = 'alice' as ItemId
const BOB = 'bob' as ItemId

function show(initialEntries: string[]) {
  const router = createMemoryRouter([
    { path: '/people', handle: { id: 'people', name: 'People', icon: ArchiveIcon } },
    { path: '/groups', handle: { id: 'groups', name: 'Groups', icon: ArchiveIcon } },
    {
      path: '/prayer',
      handle: { id: 'prayer', name: 'Prayer', icon: ArchiveIcon, noPlaceholderDrawer: true },
    },
  ].map(route => ({ ...route, element: <DrawerDisplay /> })), { initialEntries })
  render(
    <ThemeProvider theme={getTheme(false)}>
      <RouterProvider router={router} />
    </ThemeProvider>,
  )
  return router
}

describe('DrawerDisplay', () => {
  beforeEach(() => {
    useAppStore.setState({
      loggedIn: true,
      drawer: null,
      items: { [ALICE]: { ...getBlankPerson(ALICE, false), name: 'Alice' } } as Record<ItemId, Item>,
    })
  })

  // The drawer loads lazily, so an item can be opened before it mounts
  it('adds one history entry for an item that was open when it mounted', async () => {
    useAppStore.getState().setDrawer({ item: ALICE })
    const router = show(['/people', '/groups'])
    await waitFor(() => expect(router.state.location.hash).toBe(`#${ALICE}`))

    await act(() => router.navigate(-1))
    await waitFor(() => expect(router.state.location.hash).toBe(''))
    expect(router.state.location.pathname).toBe('/groups')
  })

  it('opens the item in the URL when it mounts', async () => {
    const router = show([`/people#${ALICE}`])
    await waitFor(() => expect(useAppStore.getState().drawer?.item).toBe(ALICE))
    expect(router.state.location.hash).toBe(`#${ALICE}`)
  })

  describe('archiving', () => {
    function setWide(wide: boolean) {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: wide && query.includes('min-width'),
        addEventListener: () => {},
        removeEventListener: () => {},
      }))
    }

    async function archiveAlice() {
      fireEvent.click(await screen.findByRole('button', { name: 'Open item menu' }))
      fireEvent.click(await screen.findByText('Archive'))
    }

    const undoButton = () => screen.queryByRole('button', { name: 'Undo' })
    const isArchived = () => useAppStore.getState().items[ALICE].archived

    beforeEach(() => {
      vi.spyOn(SyncBridge, 'mutateItem').mockResolvedValue(undefined)
      useAppStore.setState(state => ({
        message: null,
        items: { ...state.items, [BOB]: { ...getBlankPerson(BOB, false), name: 'Bob' } },
      }))
    })

    afterEach(() => {
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
      useAppStore.setState({ drawer: null, message: null })
    })

    it('offers to undo in the placeholder, which reopens the item', async () => {
      setWide(true)
      const router = show([`/people#${ALICE}`])
      await archiveAlice()

      expect(isArchived()).toBe(true)
      expect(document.activeElement?.textContent).toBe('Alice archived')
      expect(useAppStore.getState().message).toBeNull()
      await waitFor(() => expect(router.state.location.hash).toBe(''))

      fireEvent.click(undoButton()!)
      expect(isArchived()).toBe(false)
      expect(useAppStore.getState().drawer?.item).toBe(ALICE)
      await waitFor(() => expect(router.state.location.hash).toBe(`#${ALICE}`))

      await act(() => router.navigate(-1))
      await waitFor(() => expect(useAppStore.getState().drawer).toBeNull())
      expect(router.state.location.pathname).toBe('/people')
      expect(undoButton()).toBeNull()
    })

    it.each<[string, (router: ReturnType<typeof show>) => unknown]>([
      ['another item is opened', () => useAppStore.getState().setDrawer({ item: BOB })],
      ['the page changes', router => router.navigate('/groups')],
      ['the item is unarchived elsewhere', () => (
        useAppStore.getState().optimisticUpdateItem(ALICE, { archived: false })
      )],
      ['the item is deleted elsewhere', () => (
        useAppStore.getState().optimisticUpdateItem(ALICE, { deleted: true })
      )],
    ])('withdraws the placeholder offer for good once %s', async (_, change) => {
      setWide(true)
      const router = show([`/people#${ALICE}`])
      await archiveAlice()
      await waitFor(() => expect(router.state.location.hash).toBe(''))
      expect(undoButton()).toBeTruthy()

      await act(async () => { await change(router) })
      expect(undoButton()).toBeNull()
      act(() => useAppStore.getState().removeDrawer())
      await act(() => router.navigate('/people'))
      await screen.findByText(/Select a person/)
      expect(undoButton()).toBeNull()
    })

    it.each([
      { screenSize: 'small', wide: false, path: '/people' },
      { screenSize: 'wide', wide: true, path: '/prayer' },
    ])('offers to undo in a snackbar on a $screenSize screen at $path', async ({ wide, path }) => {
      setWide(wide)
      show([`${path}#${ALICE}`])
      await archiveAlice()

      expect(useAppStore.getState().drawer).toBeNull()
      expect(screen.queryByText('Alice archived')).toBeNull()
      const { message } = useAppStore.getState()
      expect(message?.message).toBe('Alice archived')

      act(() => message?.action?.onClick())
      expect(isArchived()).toBe(false)
      expect(useAppStore.getState().drawer).toBeNull()
    })

    it('keeps the drawer open when unarchiving', async () => {
      setWide(true)
      useAppStore.getState().optimisticUpdateItem(ALICE, { archived: true })
      show([`/people#${ALICE}`])
      fireEvent.click(await screen.findByRole('button', { name: 'Open item menu' }))
      fireEvent.click(await screen.findByText('Unarchive'))

      expect(isArchived()).toBe(false)
      expect(useAppStore.getState().drawer?.item).toBe(ALICE)
    })
  })

  describe('leaving a new item', () => {
    const NEW = 'new' as ItemId
    const GROUP = 'group' as ItemId
    type Router = ReturnType<typeof show>

    const exits: Array<[string, (router: Router) => unknown]> = [
      ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: /^(Cancel|Done)$/ }))],
      ['the X button', () => fireEvent.click(screen.getByRole('button', { name: 'Go back' }))],
      ['browser back', router => router.navigate(-1)],
      ['opening another item', () => useAppStore.getState().setDrawer({ item: ALICE })],
      ['changing page', router => router.navigate('/groups')],
    ]

    const isDeleted = () => !!useAppStore.getState().items[NEW].deleted

    async function openNewItem({ newlyCreated = true } = {}) {
      const router = show(['/people'])
      act(() => useAppStore.getState().setDrawer({ item: NEW, newlyCreated }))
      const nameInput = await screen.findByRole('textbox', { name: /^Name/ }, { timeout: 30_000 })
      await waitFor(() => expect(router.state.location.hash).toBe(`#${NEW}`))
      // The worker sends the item back, which clears its `isNew`
      act(() => useAppStore.getState().updateItemsFromServer([{ id: NEW, item: getBlankPerson(NEW) }]))
      return { nameInput, router }
    }

    beforeEach(() => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query.includes('min-width'),
        addEventListener: () => {},
        removeEventListener: () => {},
      }))
      vi.spyOn(SyncBridge, 'mutateItem').mockResolvedValue(undefined)
      vi.spyOn(SyncBridge, 'storeItems').mockResolvedValue(true)
      useAppStore.setState(state => ({
        items: { ...state.items, [NEW]: getBlankPerson(NEW), [GROUP]: { ...getBlankGroup(GROUP, false), name: 'Choir' } },
      }))
    })

    afterEach(() => {
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
      useAppStore.setState({ drawer: null })
    })

    it.each(exits)('deletes a blank one on %s', async (_, leave) => {
      const { router } = await openNewItem()
      await act(async () => { await leave(router) })
      await waitFor(() => expect(isDeleted()).toBe(true))
      expect(useAppStore.getState().items[ALICE].deleted).toBeFalsy()
    }, 40_000)

    it.each(exits)('keeps one whose name was still being typed on %s', async (_, leave) => {
      const { nameInput, router } = await openNewItem()
      fireEvent.change(nameInput, { target: { value: 'Carol' } })
      await act(async () => { await leave(router) })
      await waitFor(() => expect(useAppStore.getState().items[NEW].name).toBe('Carol'))
      expect(isDeleted()).toBe(false)
    }, 40_000)

    it('keeps the item that is opened instead', async () => {
      const { router } = await openNewItem()
      await act(async () => { useAppStore.getState().setDrawer({ item: ALICE }) })
      await waitFor(() => expect(isDeleted()).toBe(true))
      expect(useAppStore.getState().drawer?.item).toBe(ALICE)
      await waitFor(() => expect(router.state.location.hash).toBe(`#${ALICE}`))
    }, 40_000)

    it('keeps one that has details but no name', async () => {
      await openNewItem()
      fireEvent.click(screen.getByRole('button', { name: 'Add description' }))
      fireEvent.change(
        screen.getByRole('textbox', { name: 'Short Description' }),
        { target: { value: 'Met at church' } },
      )
      await act(async () => { useAppStore.getState().removeDrawer() })
      expect(useAppStore.getState().items[NEW].description).toBe('Met at church')
      expect(isDeleted()).toBe(false)
    }, 40_000)

    it('keeps one that was added to a group', async () => {
      await openNewItem()
      await act(() => itemMutations.mutateItem(GROUP, { members: [NEW] }))
      await act(async () => { useAppStore.getState().setDrawer({ item: GROUP }) })
      expect(isDeleted()).toBe(false)
    }, 40_000)

    it('keeps one that was archived', async () => {
      await openNewItem()
      fireEvent.click(screen.getByRole('button', { name: 'Open item menu' }))
      fireEvent.click(await screen.findByText('Archive'))
      expect(useAppStore.getState().drawer).toBeNull()
      expect(isDeleted()).toBe(false)
    }, 40_000)

    it('keeps an existing unnamed item', async () => {
      await openNewItem({ newlyCreated: false })
      await act(async () => { useAppStore.getState().removeDrawer() })
      expect(isDeleted()).toBe(false)
    }, 40_000)
  })
})
