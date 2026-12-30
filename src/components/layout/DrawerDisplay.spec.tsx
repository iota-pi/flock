import { act, render, waitFor } from '@testing-library/react'
import { ThemeProvider } from '@mui/material/styles'
import { createMemoryRouter, RouterProvider } from 'react-router'
import type { ItemId } from '@vault/shared'
import { getBlankPerson, type Item } from 'src/state/items'
import { useAppStore } from 'src/state/store'
import getTheme from 'src/theme'
import DrawerDisplay from './DrawerDisplay'

const ALICE = 'alice' as ItemId

function show(initialEntries: string[]) {
  const router = createMemoryRouter([{ path: '*', element: <DrawerDisplay /> }], { initialEntries })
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
})
