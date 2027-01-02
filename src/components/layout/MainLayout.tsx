import type { ReactNode } from 'react'
import { lazy } from 'src/utils/lazy'
import Box from '@mui/material/Box'
import CircularProgress from '@mui/material/CircularProgress'

import GeneralMessage from '../GeneralMessage'
import AsyncBoundary from '../ui/AsyncBoundary'
import { useLoggedIn } from 'src/state/selectors'
import { useAppStore } from 'src/state/store'


const DrawerDisplay = lazy(() => import('./DrawerDisplay'))
const SelectedActions = lazy(() => import('../SelectedActions'))

function MainLayout({ children }: { children: ReactNode }) {
  const loggedIn = useLoggedIn()
  const dataStatus = useAppStore(state => state.dataStatus)

  let content = children
  if (loggedIn && dataStatus === 'initializing') {
    content = (
      <Box sx={{ display: 'flex', height: '100vh', alignItems: 'center', justifyContent: 'center' }}>
        <CircularProgress />
      </Box>
    )
  }

  return (
    <Box
      sx={{
        display: "flex",
        flexGrow: 1,
        overflow: "hidden"
      }}>
      <Box
        sx={{
          display: "flex",
          flexDirection: "column",
          flexGrow: 1,
          // So that a long line of text is cut off instead of widening the page
          minWidth: 0,
          position: "relative"
        }}>
        <Box
          sx={{
            display: "flex",
            flexDirection: "column",
            flexGrow: 1,
            overflow: "hidden",
            position: "relative"
          }}>
          {content}
        </Box>

        <Box
          sx={{
            flexShrink: 0,
            overflow: "hidden"
          }}>
          <AsyncBoundary loadingFallback={null}>
            <SelectedActions />
          </AsyncBoundary>
        </Box>
      </Box>
      {loggedIn && (
        <AsyncBoundary loadingFallback={null}>
          <DrawerDisplay />
        </AsyncBoundary>
      )}
      <GeneralMessage />
    </Box>
  )
}

export default MainLayout
