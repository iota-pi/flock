import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import type { Theme } from '@mui/material/styles'
import useMediaQuery from '@mui/material/useMediaQuery'

import { useAppStore } from 'src/state/store'
import type { DrawerData } from 'src/state/slices/navigationSlice'
import { useItem, useLoggedIn } from 'src/state/selectors'
import { usePrevious } from 'src/utils'
import { usePage } from '../pages'
import { archiveItems, archiveWithUndo } from 'src/features/items/archive'
import ItemDrawer from 'src/features/items/components/ItemDrawer'
import PlaceholderDrawer from '../drawers/Placeholder'
import { useDiscardBlankItem } from './useDiscardBlankItem'
import type { ItemId } from '@vault/shared'


const noop = () => {}

/** An item just archived from the docked drawer, which the placeholder offers to bring back */
interface ArchiveOffer {
  drawerId: string | undefined
  itemId: ItemId
  pageId: string | undefined
  undo: () => void
}

function getDrawerItemId(drawer?: DrawerData | null): ItemId | null {
  return drawer?.item ?? null
}

function isHashRoutedDrawer(drawer: DrawerData | null): boolean {
  if (!drawer) return false
  return drawer.disableRouting !== true
}

function useDrawerRouting(activeDrawer: DrawerData | null) {
  const setDrawer = useAppStore(state => state.setDrawer)
  const removeActive = useAppStore(state => state.removeDrawer)
  const routerLocation = useLocation()
  const navigate = useNavigate()

  const isHashRouted = isHashRoutedDrawer(activeDrawer)
  const prevPathname = usePrevious(routerLocation.pathname)
  const prevLocationHash = usePrevious(routerLocation.hash)

  useEffect(
    () => {
      if (prevPathname && prevPathname !== routerLocation.pathname && activeDrawer) {
        removeActive()
      }
    },
    [activeDrawer, prevPathname, removeActive, routerLocation.pathname],
  )

  const prevDrawer = usePrevious(activeDrawer)
  // StrictMode runs the effect twice on mount, which would add two history entries
  const routedDrawerRef = useRef<DrawerData | null>(null)

  useEffect(
    () => {
      const activeItemId = getDrawerItemId(activeDrawer)
      const prevItemId = getDrawerItemId(prevDrawer)
      const currentHash = routerLocation.hash.replace(/^#/, '')
      const prevHash = prevLocationHash?.replace(/^#/, '')

      // Drawer was opened or its item changed programmatically
      if (activeDrawer && activeDrawer !== prevDrawer) {
        const isRouted = routedDrawerRef.current === activeDrawer
        routedDrawerRef.current = activeDrawer
        if (!isRouted && isHashRouted && activeItemId && activeItemId !== currentHash) {
          const replace = !!prevHash
          navigate(`#${activeItemId}`, {
            replace,
            state: { ...routerLocation.state, drawerOpened: true },
          })
        }
      }
      // Drawer was closed programmatically (and it was hash routed)
      else if (!activeDrawer && prevDrawer && isHashRoutedDrawer(prevDrawer)) {
        if (currentHash === prevItemId) {
          const state = routerLocation.state as { drawerOpened?: boolean } | null
          if (state?.drawerOpened) {
            navigate(-1)
          } else {
            navigate(routerLocation.pathname + routerLocation.search, { replace: true })
          }
        }
      }
      // URL Hash changed by user navigation (e.g. back button or link)
      else if (currentHash !== prevHash) {
        if (currentHash) {
          if (currentHash !== activeItemId) {
            setDrawer({ item: currentHash as ItemId })
          }
        } else if (isHashRouted) {
          removeActive()
        }
      }
    },
    [
      activeDrawer,
      isHashRouted,
      navigate,
      prevDrawer,
      prevLocationHash,
      removeActive,
      routerLocation.hash,
      routerLocation.pathname,
      routerLocation.search,
      routerLocation.state,
      setDrawer,
    ],
  )
}

function DrawerDisplay() {
  const removeActive = useAppStore(state => state.removeDrawer)
  const drawer = useAppStore(state => state.drawer)
  const loggedIn = useLoggedIn()
  const page = usePage()
  const setDrawer = useAppStore(state => state.setDrawer)

  const baseDrawerIsPermanent = useMediaQuery<Theme>(theme => theme.breakpoints.up('lg'))

  const handleClose = useCallback(
    () => {
      if (!drawer) {
        return
      }

      removeActive()
    },
    [drawer, removeActive],
  )

  const lookupItemId = useMemo(
    () => getDrawerItemId(drawer),
    [drawer],
  )

  useDrawerRouting(drawer)
  const handleEdit = useDiscardBlankItem(drawer)

  const [archiveOffer, setArchiveOffer] = useState<ArchiveOffer | null>(null)
  const offeredItem = useItem(archiveOffer?.itemId ?? '' as ItemId)
  // It lasts until another item is opened, the page changes or the item is unarchived or deleted
  if (archiveOffer && (
    (drawer && drawer.id !== archiveOffer.drawerId)
    || page?.id !== archiveOffer.pageId
    || !offeredItem?.archived
  )) {
    setArchiveOffer(null)
  }

  const open = drawer ? (drawer.open ?? true) : false

  const pageHasPlaceholder = baseDrawerIsPermanent && !page?.noPlaceholderDrawer
  const showPlaceholder = loggedIn && !drawer && pageHasPlaceholder

  const handleArchive = useCallback(
    (itemId: ItemId) => {
      handleEdit(itemId)
      if (pageHasPlaceholder) {
        const { undo } = archiveItems([itemId])
        setArchiveOffer({ drawerId: drawer?.id, itemId, pageId: page?.id, undo })
      } else {
        archiveWithUndo([itemId])
      }
      removeActive()
    },
    [drawer?.id, handleEdit, page?.id, pageHasPlaceholder, removeActive],
  )
  const handleUndoArchive = useCallback(
    () => {
      if (!archiveOffer) return
      archiveOffer.undo()
      setDrawer({ item: archiveOffer.itemId })
    },
    [archiveOffer, setDrawer],
  )

  const showDrawer = loggedIn && (
    !!drawer || showPlaceholder
  )

  if (!showDrawer) {
    return null
  }

  return (
    showPlaceholder ? (
      <PlaceholderDrawer
        archivedItem={archiveOffer ? offeredItem : undefined}
        open
        onClose={noop}
        onUndoArchive={handleUndoArchive}
      />
    ) : (
      <ItemDrawer
        alwaysTemporary={drawer?.alwaysTemporary}
        fromPrayerPage={drawer?.fromPrayerPage}
        itemId={lookupItemId}
        onArchive={handleArchive}
        onBack={handleClose}
        onClose={handleClose}
        onEdit={handleEdit}
        open={open}
      />
    )
  )
}

export default DrawerDisplay
