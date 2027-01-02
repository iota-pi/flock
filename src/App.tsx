import { useCallback, useState } from 'react'
import { createBrowserRouter, RouterProvider, Outlet } from 'react-router'
import { type Theme, styled } from '@mui/material/styles'
import Alert from '@mui/material/Alert'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Container from '@mui/material/Container'
import Toolbar from '@mui/material/Toolbar'
import Typography from '@mui/material/Typography'
import useMediaQuery from '@mui/material/useMediaQuery'

import AppBar from './components/layout/AppBar'
import MainMenu from './components/layout/MainMenu'
import { routes } from './components/pages'
import { useLoggedIn } from './state/selectors'
import { useAppStore } from './state/store'
import MainLayout from './components/layout/MainLayout'
import ErrorPage from './components/pages/ErrorPage'
import AppInitializer from './app/AppInitializer'
import BiometricPrompt from './components/BiometricPrompt'
import useAutoLock from './hooks/useAutoLock'
import QuotaWarningSnackbar from './components/QuotaWarningSnackbar'
import QuotaExceededDialog from './components/dialogs/QuotaExceededDialog'
import LocalDataUnavailableDialog from './components/dialogs/LocalDataUnavailableDialog'
import DisplacedDialog from './components/dialogs/DisplacedDialog'
import DeleteAccountDialog from './components/dialogs/DeleteAccountDialog'
import AppUpdateSnackbar from './components/AppUpdateSnackbar'
import AppUpdatedSnackbar from './components/AppUpdatedSnackbar'
import BackupReminderSnackbar from './components/BackupReminderSnackbar'
import PrayerReminderSnackbar from './components/PrayerReminderSnackbar'
import StoragePersistenceNotice from './components/StoragePersistenceNotice'


const Root = styled('div')({
  display: 'flex',
  height: '100vh',
})
const Content = styled('div')({
  flexGrow: 1,
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
})

function RootLayout() {
  const loggedIn = useLoggedIn()
  useAutoLock()
  const syncWarning = useAppStore(state => state.syncWarning)
  const clearSyncWarning = useAppStore(state => state.clearSyncWarning)
  const small = useMediaQuery<Theme>(theme => theme.breakpoints.down('md'))
  const xs = useMediaQuery<Theme>(theme => theme.breakpoints.down('sm'))

  const [rawMiniMenu, setRawMiniMenu] = useState<boolean>()
  const [rawOpenMenu, setRawOpenMenu] = useState<boolean>()
  const defaultMini = small && !xs
  const defaultOpen = !xs
  const miniMenu = rawMiniMenu === undefined ? defaultMini : rawMiniMenu
  const openMenu = rawOpenMenu === undefined ? defaultOpen : rawOpenMenu
  const floatingMenu = xs

  const handleToggleMiniMenu = useCallback(
    () => setRawMiniMenu(m => (
      m !== undefined && miniMenu !== defaultMini ? undefined : !miniMenu
    )),
    [defaultMini, miniMenu],
  )
  const handleToggleShowMenu = useCallback(
    () => setRawOpenMenu(o => (
      o !== undefined && openMenu !== defaultOpen ? undefined : !openMenu
    )),
    [defaultOpen, openMenu],
  )
  const handleMenuClick = useCallback(
    () => {
      if (floatingMenu) {
        setRawOpenMenu(undefined)
      }
    },
    [floatingMenu],
  )

  const [isQuotaDialogOpen, setIsQuotaDialogOpen] = useState(false)
  const isQuotaExceeded = useAppStore(state => state.isQuotaExceeded)

  return (
    <Root>
      <AppInitializer />
      {loggedIn && <BiometricPrompt />}
      {loggedIn && (
        <>
          <AppBar
            minimisedMenu={miniMenu}
            onToggleMenu={handleToggleShowMenu}
          />
          <MainMenu
            floating={floatingMenu}
            minimised={miniMenu}
            open={openMenu}
            onClick={handleMenuClick}
            onClose={handleMenuClick}
            onMinimise={handleToggleMiniMenu}
          />
        </>
      )}

      <Content>
        {loggedIn && (
          <Toolbar />
        )}

        {syncWarning && !isQuotaExceeded && (
          <Alert
            severity="warning"
            onClose={clearSyncWarning}
            sx={{ m: 2, mb: 0 }}
          >
            {syncWarning}
          </Alert>
        )}

        {loggedIn && <StoragePersistenceNotice />}

        <MainLayout>
          <Outlet />
        </MainLayout>
      </Content>

      <QuotaWarningSnackbar onOpenDetails={() => setIsQuotaDialogOpen(true)} />
      <AppUpdateSnackbar />
      <AppUpdatedSnackbar />
      <PrayerReminderSnackbar />
      {loggedIn && <BackupReminderSnackbar />}
      <QuotaExceededDialog
        open={isQuotaDialogOpen}
        onClose={() => setIsQuotaDialogOpen(false)}
      />
      <LocalDataUnavailableDialog />
      <DisplacedDialog />
      <DeleteAccountDialog />
    </Root>
  )
}

const router = createBrowserRouter([
  {
    element: <RootLayout />,
    errorElement: <ErrorPage />,
    children: routes,
  }
])

function FatalError({ fatalError }: { fatalError: string }) {
  return (
    <Root>
      <Container maxWidth="sm">
        <Typography variant="h4" gutterBottom>
          Fatal Error
        </Typography>

        <Typography color="error" sx={{ mt: 1 }}>
          {fatalError}
        </Typography>

        <Box sx={{ mt: 3 }}>
          <Button
            variant="contained"
            color="primary"
            onClick={() => window.location.reload()}
          >
            Reload Page
          </Button>
        </Box>
      </Container>
    </Root>
  )
}

export default function App() {
  const fatalError = useAppStore(state => state.fatalError)

  if (fatalError) {
    return <FatalError fatalError={fatalError} />
  }

  return <RouterProvider router={router} />
}
