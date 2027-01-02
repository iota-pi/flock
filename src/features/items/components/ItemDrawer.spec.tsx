import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from '@mui/material/styles'
import { MemoryRouter } from 'react-router'
import type { MockInstance } from 'vitest'

import type { ItemId } from '@vault/shared'
import { getBlankPerson, type Item } from 'src/state/items'
import { useAppStore } from 'src/state/store'
import getTheme from 'src/theme'
import * as itemMutations from '../mutations/itemMutations'
import ItemDrawer from './ItemDrawer'

const UNNAMED = 'unnamed' as ItemId
const NAMED = 'named' as ItemId

function Harness() {
  const drawer = useAppStore(state => state.drawer)
  const { setDrawer, removeDrawer } = useAppStore.getState()

  return (
    <MemoryRouter>
      <ThemeProvider theme={getTheme(false)}>
        <button onClick={() => setDrawer({ item: UNNAMED })} type="button">Add</button>
        <button onClick={() => setDrawer({ item: NAMED })} type="button">Open</button>
        {drawer && (
          <ItemDrawer
            itemId={drawer.item ?? null}
            newlyCreated={drawer.newlyCreated}
            onArchive={() => {}}
            onBack={removeDrawer}
            onClose={removeDrawer}
            open
          />
        )}
      </ThemeProvider>
    </MemoryRouter>
  )
}

const findNameInput = () => screen.findByRole('textbox', { name: /^Name/ }, { timeout: 30_000 })

describe('ItemDrawer focus', () => {
  beforeEach(() => {
    useAppStore.setState({
      drawer: null,
      items: {
        // Not `isNew`: any update from the worker clears that flag, and focus mustn't depend on it
        [UNNAMED]: getBlankPerson(UNNAMED, false),
        [NAMED]: { ...getBlankPerson(NAMED, false), name: 'Alice' },
      } as Record<ItemId, Item>,
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe.each([
    { layout: 'modal', wide: false },
    { layout: 'docked', wide: true },
  ])('$layout drawer', ({ wide }) => {
    beforeEach(() => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: wide && query.includes('min-width'),
        addEventListener: () => {},
        removeEventListener: () => {},
      }))
    })

    it('focuses the name of an unnamed item, and returns focus when closed', async () => {
      const user = userEvent.setup()
      render(<Harness />)
      const addButton = screen.getByRole('button', { name: 'Add' })
      await user.click(addButton)

      const nameInput = await findNameInput()
      await waitFor(() => expect(document.activeElement).toBe(nameInput))

      act(() => useAppStore.getState().removeDrawer())
      await waitFor(() => expect(document.activeElement).toBe(addButton))
    }, 40_000)

    it('does not focus the name of an item that has one', async () => {
      const user = userEvent.setup()
      render(<Harness />)
      const openButton = screen.getByRole('button', { name: 'Open' })
      await user.click(openButton)

      const nameInput = await findNameInput()
      expect(document.activeElement).not.toBe(nameInput)
      expect(document.activeElement).toBe(wide ? openButton : screen.getByRole('dialog'))
    }, 40_000)
  })

  it('names the modal drawer', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Open' }))
    expect(screen.getByRole('dialog', { name: 'Person details' })).toBeTruthy()
    await findNameInput()
  }, 40_000)
})

describe('ItemDrawer closing', () => {
  let deleteItems: MockInstance<typeof itemMutations.deleteItems>

  beforeEach(() => {
    deleteItems = vi.spyOn(itemMutations, 'deleteItems').mockResolvedValue([])
    vi.spyOn(itemMutations, 'mutateItem').mockImplementation((id, changes) => {
      useAppStore.getState().optimisticUpdateItem(id, changes)
      return Promise.resolve()
    })
    useAppStore.setState({
      drawer: null,
      items: { [UNNAMED]: getBlankPerson(UNNAMED) } as Record<ItemId, Item>,
    })
  })

  async function openDrawer(newlyCreated: boolean) {
    const user = userEvent.setup()
    render(<Harness />)
    act(() => useAppStore.getState().setDrawer({ item: UNNAMED, newlyCreated }))
    const nameInput = await findNameInput()
    // The worker sends the item back, which clears its `isNew`
    act(() => useAppStore.getState().updateItemsFromServer([
      { id: UNNAMED, item: getBlankPerson(UNNAMED) },
    ]))
    return { nameInput, user }
  }

  it('deletes a new item that is cancelled after the worker has sent it back', async () => {
    const { user } = await openDrawer(true)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(deleteItems).toHaveBeenCalledExactlyOnceWith(UNNAMED)
    expect(useAppStore.getState().drawer).toBeNull()
  }, 40_000)

  it('keeps a new item whose name was still being typed when the keyboard closed the drawer', async () => {
    const { nameInput, user } = await openDrawer(true)
    await user.type(nameInput, 'Bob')
    await user.keyboard('{Escape}')
    expect(useAppStore.getState().drawer).toBeNull()
    expect(deleteItems).not.toHaveBeenCalled()
    expect(useAppStore.getState().items[UNNAMED].name).toBe('Bob')
  }, 40_000)

  it('keeps a new item that has details but no name', async () => {
    const { user } = await openDrawer(true)
    await user.click(screen.getByRole('button', { name: 'Add description' }))
    await user.type(screen.getByRole('textbox', { name: 'Short Description' }), 'Met at church')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(deleteItems).not.toHaveBeenCalled()
  }, 40_000)

  it('keeps an existing unnamed item that is opened and closed', async () => {
    const { user } = await openDrawer(false)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(deleteItems).not.toHaveBeenCalled()
  }, 40_000)
})
