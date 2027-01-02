import {
  useEffect,
  useMemo,
  useRef,
} from 'react'
import { useLocation } from 'react-router'
import type { Item } from 'src/state/items'
import { usePrayerSchedule } from 'src/hooks/usePrayerSchedule'
import { useToday } from 'src/hooks/useToday'
import type { FlowState } from 'src/state/slices/prayerFlowSlice'
import { useAppStore } from 'src/state/store'
import { getPrayerSession } from './prayerSession'
import { type PrayerFlowActions, usePrayerFlowActions } from './usePrayerFlowActions'
import type { ItemId } from '@vault/shared'


type PrayerFlowProgressSlice = {
  allVisiblePrayed: boolean
  canKeepPraying: boolean
  completed: number
  goal: number
  /** Whether the day's prayer is done, which it still is while praying for more */
  isFinished: boolean
  naturalGoal: number
}

type PrayerFlowScheduleSlice = {
  /** Why each item that's due by a date or follow-up is on the list */
  dueReasons: ReadonlyMap<ItemId, string>
  isPrayedForToday: (item: Item) => boolean
  /** The items to step through, which can differ from the overview's during a session */
  sessionItems: Item[]
  visibleItemsIds: ItemId[]
}

type PrayerFlowViewSlice = {
  activeIndex: number
  current: FlowState
  hideActive: boolean
  isLastActiveStep: boolean
  overlay: FlowState | null
  shouldRenderActive: boolean
  showActiveNavButtons: boolean
  startButtonLabel: string
  trackTransform: string
  transitionDurationMs: number
}

type PrayerFlowStepperSlice = {
  activeStep: number | undefined
  steps: number
}

export type PrayerFlowController = {
  actions: PrayerFlowActions
  progress: PrayerFlowProgressSlice
  schedule: PrayerFlowScheduleSlice
  stepper: PrayerFlowStepperSlice
  view: PrayerFlowViewSlice
}

export default function usePrayerFlow(): PrayerFlowController {
  const location = useLocation()

  const today = useToday()
  const todayTime = today.getTime()
  const prevTodayTimeRef = useRef(todayTime)

  const storedFlow = useAppStore(state => state.current)
  const lastOverlay = useAppStore(state => state.lastOverlay)
  const showOverview = useAppStore(state => state.showOverview)
  const showItem = useAppStore(state => state.showItem)
  const finish = useAppStore(state => state.finish)

  const {
    completed,
    dueReasons,
    goal,
    isGoalMet,
    isPrayedForToday,
    naturalGoal,
    recordPrayerFor,
    schedule,
    showUntil,
    visibleSchedule,
    visibleScheduleIds,
  } = usePrayerSchedule()

  const canKeepPraying = useMemo(
    () => schedule.some((item, idx) => idx >= visibleSchedule.length && !isPrayedForToday(item)),
    [isPrayedForToday, schedule, visibleSchedule.length],
  )

  useEffect(
    () => {
      const state = location.state as { resetPrayerAt?: number } | null
      if (state?.resetPrayerAt) {
        showOverview()
      }
    },
    [location.state, showOverview],
  )

  useEffect(
    () => {
      if (todayTime !== prevTodayTimeRef.current) {
        prevTodayTimeRef.current = todayTime
        showOverview()
      }
    },
    [showOverview, todayTime],
  )

  const firstUnprayedIndex = useMemo(
    () => {
      const index = visibleSchedule.findIndex(item => !isPrayedForToday(item))
      return index >= 0 ? index : 0
    },
    [isPrayedForToday, visibleSchedule],
  )

  const hasPrayedItems = useMemo(
    () => visibleSchedule.some(isPrayedForToday),
    [isPrayedForToday, visibleSchedule],
  )

  const allVisiblePrayed = useMemo(
    () => visibleSchedule.length > 0 && visibleSchedule.every(isPrayedForToday),
    [isPrayedForToday, visibleSchedule],
  )

  const session = useMemo(
    () => (storedFlow.type === 'active' ? getPrayerSession(storedFlow, schedule, visibleSchedule) : null),
    [schedule, storedFlow, visibleSchedule],
  )
  const sessionItems = session?.items ?? visibleSchedule

  // If the active item has left the schedule (e.g. it was archived), move on to the one after it
  const flow = useMemo<FlowState>(
    () => {
      if (storedFlow.type !== 'active' || !session) {
        return storedFlow
      }
      const item = session.items[session.activeIndex]
      if (item) {
        return item.id === storedFlow.itemId
          ? storedFlow
          : { type: 'active', itemId: item.id, order: session.items.map(i => i.id) }
      }
      return allVisiblePrayed ? { type: 'finished', prayedCount: completed } : { type: 'overview' }
    },
    [allVisiblePrayed, completed, session, storedFlow],
  )

  useEffect(
    () => {
      if (flow === storedFlow) {
        return
      }
      if (flow.type === 'active') {
        showItem(flow.itemId, flow.order)
      } else if (flow.type === 'finished') {
        finish(flow.prayedCount)
      } else {
        showOverview()
      }
    },
    [finish, flow, showItem, showOverview, storedFlow],
  )

  const overlayFlow = flow.type !== 'overview' ? flow : lastOverlay

  const startButtonLabel = allVisiblePrayed ? 'Keep Praying' : (hasPrayedItems ? 'Continue' : 'Start')

  const overlayActiveIndex = overlayFlow?.type === 'active'
    ? sessionItems.findIndex(item => item.id === overlayFlow.itemId)
    : -1
  const hasOverlayItem = overlayActiveIndex >= 0
  const showOverlay = flow.type !== 'overview'
  const viewTrackTransform = showOverlay ? 'translateX(-50%)' : 'translateX(0%)'
  const transitionDurationMs = 320
  const shouldPreRenderActive = !overlayFlow && flow.type === 'overview'
  const activeViewIndex = hasOverlayItem ? overlayActiveIndex : firstUnprayedIndex
  const shouldRenderActiveView = hasOverlayItem || (shouldPreRenderActive && !!sessionItems[activeViewIndex])
  const hideActiveView = !hasOverlayItem
  const isActiveFlow = flow.type === 'active'
  const stepperSteps = sessionItems.length
  const stepperActiveStep = isActiveFlow ? overlayActiveIndex : undefined
  const showActiveNavButtons = isActiveFlow
  const isLastActiveStep = isActiveFlow && overlayActiveIndex >= sessionItems.length - 1

  const actions = usePrayerFlowActions({
    flow,
    activeIndex: overlayActiveIndex,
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
  })

  return {
    actions,
    progress: {
      allVisiblePrayed,
      canKeepPraying,
      completed,
      goal,
      isFinished: allVisiblePrayed || isGoalMet,
      naturalGoal,
    },
    schedule: {
      dueReasons,
      isPrayedForToday,
      sessionItems,
      visibleItemsIds: visibleScheduleIds,
    },
    stepper: {
      activeStep: stepperActiveStep,
      steps: stepperSteps,
    },
    view: {
      activeIndex: activeViewIndex,
      current: flow,
      hideActive: hideActiveView,
      isLastActiveStep,
      overlay: overlayFlow,
      shouldRenderActive: shouldRenderActiveView,
      showActiveNavButtons,
      startButtonLabel,
      trackTransform: viewTrackTransform,
      transitionDurationMs,
    },
  }
}