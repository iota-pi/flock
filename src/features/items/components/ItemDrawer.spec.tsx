import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from '@mui/material/styles'
import { MemoryRouter } from 'react-router'

import type { ItemId } from '@vault/shared'
import { getBlankPerson, type Item } from 'src/state/items'
import { useAppStore } from 'src/state/store'
import getTheme from 'src/theme'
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
