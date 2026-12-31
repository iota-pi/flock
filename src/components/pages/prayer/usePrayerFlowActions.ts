import { useMemo } from 'react'
import type { Item } from 'src/state/items'
import { useEventCallback } from 'src/hooks/useEventCallback'
import { snoozeReminders } from 'src/api/notificationClient'
import { clearReminderNotifications } from 'src/utils/pushNotifications'
import { isSameDay } from 'src/utils'
import { mutateItem } from 'src/features/items/mutations/itemMutations'
import type { FlowState } from 'src/state/slices/prayerFlowSlice'
import type { ItemId } from '@vault/shared'
import { SyncBridge } from 'src/app/vault/syncBridge'
import { useAppStore } from 'src/state/store'
import { useMetadata } from 'src/state/selectors'
import { createLogger } from 'src/utils/logger'

const log = createLogger('usePrayerFlowActions')

export type PrayerFlowActions = {
  handleBack: () => void
  handleChange: (data: Partial<Item> | ((prev: Item) => Item)) => void
  handleCheck: (item: Item) => void
  handleGoToOverview: () => void
  handleItemClick: (item: Item) => void
  handleKeepPraying: () => void
  handleNext: () => void
  handleStartFirst: () => void
  handleStepClick: (index: number) => void
}

export interface UsePrayerFlowActionsParams {
  flow: FlowState
  /** The active item's index in `sessionItems`, during a session */
  activeIndex: number
  /** The items being stepped through, or the visible schedule outside of a session */
  sessionItems: Item[]
  visibleSchedule: Item[]
  schedule: Item[]
  isPrayedForToday: (item: Item) => boolean
  showUntil: (count: number) => void
  showOverview: () => void
  recordPrayerFor: (item: Item, checked: boolean) => void
  showItem: (itemId: ItemId, order: ItemId[]) => void
  completed: number
  finish: (completed: number) => void
  allVisiblePrayed: boolean
  canKeepPraying: boolean
  firstUnprayedIndex: number
}

function addPrayerForToday(item: Item, timestamp: number): { addedPrayer: boolean; prayedFor: number[] } {
  const alreadyPrayed = item.prayedFor.some(prayedAt => isSameDay(new Date(prayedAt), new Date(timestamp)))
  if (alreadyPrayed) {
    return { addedPrayer: false, prayedFor: item.prayedFor }
  }

  return {
    addedPrayer: true,
    prayedFor: [...item.prayedFor, timestamp],
  }
}

export function usePrayerFlowActions(params: UsePrayerFlowActionsParams): PrayerFlowActions {
  const {
    flow,
    activeIndex,
    sessionItems,
    visibleSchedule,
    schedule,
    isPrayedForToday,
    showUntil,
    showOverview,
    recordPrayerFor,
    showItem,
    completed,
    finish,
    allVisiblePrayed,
    canKeepPraying,
    firstUnprayedIndex,
  } = params

  const account = useAppStore(state => state.account)
  const [autoSnoozeWhenCompleted = true] = useMetadata('autoSnoozeWhenCompleted', true)

  const showItemAt = (index: number, items: Item[]) => {
    const item = items[index]
    if (item) {
      showItem(item.id, items.map(i => i.id))
    }
  }

  const handleKeepPraying = useEventCallback(() => {
    const nextUnprayed: number[] = []
    const currentVisibleCount = visibleSchedule.length
    const currentSchedule = schedule

    for (let i = currentVisibleCount; i < currentSchedule.length; i++) {
      const item = currentSchedule[i]
      if (item && !isPrayedForToday(item)) {
        nextUnprayed.push(i)
        if (nextUnprayed.length === 3) {
          break
        }
      }
    }

    if (nextUnprayed.length === 0) {
      return
    }

    const firstNewIndex = nextUnprayed[0]
    const newVisibleCount = nextUnprayed[nextUnprayed.length - 1] + 1

    showUntil(newVisibleCount)
    showItemAt(firstNewIndex, currentSchedule.slice(0, newVisibleCount))
  })

  const handleBack = useEventCallback(() => {
    if (flow.type !== 'active') {
      return
    }

    if (activeIndex === 0) {
      showOverview()
      return
    }

    showItemAt(activeIndex - 1, sessionItems)
  })

  const handleChange = useEventCallback((data: Partial<Item> | ((prev: Item) => Item)) => {
    if (flow.type !== 'active') {
      return
    }

    const currentItem = sessionItems[activeIndex]
    if (!currentItem) {
      return
    }

    if (typeof data === 'function') {
      const nextItem = data(currentItem)
      void mutateItem(currentItem.id, nextItem)
      return
    }

    void mutateItem(currentItem.id, data)
  })

  const handleCheck = useEventCallback((item: Item) => {
    recordPrayerFor(item, true)
  })

  const handleGoToOverview = useEventCallback(() => {
    showOverview()
  })

  const handleItemClick = useEventCallback((item: Item) => {
    showItemAt(visibleSchedule.findIndex(i => i.id === item.id), visibleSchedule)
  })

  const handleNext = useEventCallback(() => {
    if (flow.type !== 'active') {
      return
    }

    const currentItem = sessionItems[activeIndex]
    if (!currentItem) {
      return
    }

    const prayerTimestamp = Date.now()
    const prayerUpdate = addPrayerForToday(currentItem, prayerTimestamp)
    if (prayerUpdate.addedPrayer) {
      void mutateItem(currentItem.id, { prayedFor: prayerUpdate.prayedFor })
    }

    const nextIndex = activeIndex + 1
    if (nextIndex >= sessionItems.length) {
      if (autoSnoozeWhenCompleted && account) {
        void snoozeReminders(account).catch(() => {})
      }
      finish(completed + (prayerUpdate.addedPrayer ? 1 : 0))
      void SyncBridge.flushSync().catch(err => {
        log.error('Failed to trigger forceSync after finishing prayer schedule:', err)
      })
      void clearReminderNotifications().catch(() => {})
      return
    }

    showItemAt(nextIndex, sessionItems)
  })

  const handleStartFirst = useEventCallback(() => {
    if (allVisiblePrayed && canKeepPraying) {
      handleKeepPraying()
      return
    }

    showItemAt(firstUnprayedIndex, visibleSchedule)
  })

  const handleStepClick = useEventCallback((index: number) => {
    showItemAt(index, sessionItems)
  })

  return useMemo<PrayerFlowActions>(
    () => ({
      handleBack,
      handleChange,
      handleCheck,
      handleGoToOverview,
      handleItemClick,
      handleKeepPraying,
      handleNext,
      handleStartFirst,
      handleStepClick,
    }),
    [
      handleBack,
      handleChange,
      handleCheck,
      handleGoToOverview,
      handleItemClick,
      handleKeepPraying,
      handleNext,
      handleStartFirst,
      handleStepClick,
    ],
  )
}
