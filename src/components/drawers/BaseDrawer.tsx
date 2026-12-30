import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PropsWithChildren,
  useCallback,
  useEffect,
  useRef,
} from 'react'
import { useHotkeys } from 'react-hotkeys-hook'
import Box from '@mui/material/Box'
import Container from '@mui/material/Container'
import IconButton from '@mui/material/IconButton'
import SwipeableDrawer from '@mui/material/SwipeableDrawer'
import Toolbar from '@mui/material/Toolbar'
import { type CSSObject, styled, type Theme } from '@mui/material/styles'
import useMediaQuery from '@mui/material/useMediaQuery'

import { type MuiIconType, RemoveIcon } from '../Icons'
import DrawerActions, { type Props as DrawerActionsProps } from './utils/DrawerActions'
import { usePrevious } from '../../utils'
import type { ItemId } from '@vault/shared'


const noOp = () => {}

const StyledDrawer = styled(
  SwipeableDrawer,
  { shouldForwardProp: p => p !== 'fullScreen' && p !== 'permanent' },
)<{ fullScreen: boolean, permanent: boolean }>(
  ({ fullScreen, permanent, theme }): CSSObject => {
    const drawerWidth: CSSObject = (
      fullScreen ? {
        width: '100vw',
      } : {
        width: '45vw',
        [theme.breakpoints.down('lg')]: {
          width: '70vw',
        },
        [theme.breakpoints.down('md')]: {
          width: '85vw',
        },
        [theme.breakpoints.only('xs')]: {
          width: '100vw',
        },
      }
    )
    // Permanent drawer should sit just below app bar
    const zIndex: CSSObject = {
      zIndex: permanent ? theme.zIndex.appBar - 1 : undefined,
    }
    const commonStyles: CSSObject = { ...drawerWidth, ...zIndex }

    return {
      ...commonStyles,
      flexShrink: 0,

      '& .MuiDrawer-paper': {
        ...commonStyles,
        boxSizing: 'border-box',
        backgroundColor: (
          theme.palette.mode === 'dark'
            ? theme.palette.background.default
            : theme.palette.background.paper
        ),
        backgroundImage: 'unset',
      },
    }
  },
)
const Layout = styled('div')({
  display: 'flex',
  flexGrow: 1,
  flexDirection: 'column',
  overflow: 'hidden',
})
const StyledContainer = styled(Container)(({ theme }) => ({
  position: 'relative',
  overflowX: 'hidden',
  overflowY: 'auto',
  paddingTop: theme.spacing(2),
  paddingBottom: theme.spacing(2),
  flexGrow: 1,
  display: 'flex',
  flexDirection: 'column',
}))
const IconHolder = styled('div')(({ theme }) => ({
  width: theme.spacing(6),
  height: theme.spacing(6),
  marginBottom: theme.spacing(1),
  opacity: 0.8,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-start',
}))
const TopRightActionsHolder = styled('div')(({ theme }) => ({
  position: 'absolute',
  display: 'flex',
  top: theme.spacing(2),
  right: theme.spacing(2),
  alignItems: 'center',
  gap: theme.spacing(1),
}))


interface BaseProps {
  onBack?: () => void,
  onClose: () => void,
  onUnmount?: () => void,
  open: boolean,
  alwaysTemporary?: boolean,
}
interface SpecificProps {
  ActionProps?: DrawerActionsProps,
  alwaysShowBack?: boolean,
  fullScreen?: boolean,
  headerActions?: React.ReactNode,
  hideBackButton?: boolean,
  hideTypeIcon?: boolean,
  itemKey?: ItemId,
  /** Accessible name for the drawer when it's a modal dialog */
  label?: string,
  typeIcon?: MuiIconType,
}
export type { BaseProps as BaseDrawerProps }
type Props = BaseProps & SpecificProps


function BaseDrawer({
  ActionProps,
  alwaysShowBack = false,
  alwaysTemporary = false,
  children,
  fullScreen = false,
  headerActions,
  hideBackButton = false,
  hideTypeIcon = false,
  itemKey,
  label,
  onBack,
  onClose,
  onUnmount,
  open,
  typeIcon: Icon,
}: PropsWithChildren<Props>) {
  const xsScreen = useMediaQuery<Theme>(theme => theme.breakpoints.down('sm'))
  const largeScreen = useMediaQuery<Theme>(theme => theme.breakpoints.up('lg'))

  const permanentDrawer = largeScreen && !alwaysTemporary
  const showBackButton = onBack && (
    alwaysShowBack || (
      !hideBackButton && (xsScreen || permanentDrawer)
    )
  )
  const showTypeIcon = !hideTypeIcon

  const handleDrawerClose = useCallback(
    () => onClose(),
    [onClose],
  )

  const handleBack = useCallback(
    () => {
      if (onBack) {
        onBack()
      } else {
        onClose()
      }
    },
    [onBack, onClose],
  )
  const handleSave = ActionProps?.onSave

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent) => {
      if (event.ctrlKey && event.key === 'Enter') {
        if (handleSave) {
          handleSave()
        } else {
          onClose()
        }
      }
    },
    [handleSave, onClose],
  )

  const prevKey = usePrevious(itemKey)
  const containerRef = useRef<HTMLDivElement>(null)
  useEffect(
    () => {
      if (itemKey !== prevKey) {
        containerRef.current?.scrollTo(0, 0)
      }
    },
    [containerRef, itemKey, prevKey],
  )

  useHotkeys(
    ['ctrl+s', 'meta+s'],
    event => {
      if (ActionProps?.canSave !== false && ActionProps?.onSave) {
        event.preventDefault()
        ActionProps.onSave()
      }
    },
    { enableOnFormTags: true },
    [ActionProps],
  )

  const unmountRef = useRef(onUnmount)
  useEffect(() => {
    unmountRef.current = onUnmount
  }, [onUnmount])
  useEffect(() => () => {
    if (unmountRef.current) unmountRef.current()
  }, [])

  return (
    <StyledDrawer
      anchor="right"
      disableSwipeToOpen
      fullScreen={fullScreen}
      onClose={handleDrawerClose}
      onOpen={noOp}
      onKeyDown={handleKeyDown}
      open={open}
      permanent={permanentDrawer}
      // A docked drawer has no role, so it can't be named
      slotProps={{ paper: { 'aria-label': permanentDrawer ? undefined : label } }}
      variant={permanentDrawer ? 'permanent' : 'temporary'}
    >
      {permanentDrawer && (
        <Toolbar />
      )}

      <Layout>
        <StyledContainer
          data-cy="drawer-content"
          ref={containerRef}
        >
          <>
            <Box>
              {showTypeIcon && Icon && (
                <IconHolder>
                  <Icon />
                </IconHolder>
              )}
            </Box>

            {showBackButton || headerActions ? (
              <TopRightActionsHolder>
                {headerActions}
                {showBackButton && (
                  <IconButton aria-label="Go back" data-cy="back-button" onClick={handleBack} size="large">
                    <RemoveIcon />
                  </IconButton>
                )}
              </TopRightActionsHolder>
            ) : null}

            {children}
          </>
        </StyledContainer>

        {ActionProps && (
          <DrawerActions
            {...ActionProps}
          />
        )}
      </Layout>
    </StyledDrawer>
  )
}

export default BaseDrawer
