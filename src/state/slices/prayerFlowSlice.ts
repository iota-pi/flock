import type { StateCreator } from 'zustand'
import type { ItemId } from '@vault/shared'
import type { AppStore } from '../store'

/**
 * `itemId` is the item being prayed for. `order` is the order of the session's items, including
 * `itemId`, so that a change to the schedule doesn't move the items around it.
 */
export type ActiveFlow = { type: 'active'; itemId: ItemId; order: ItemId[] }

export type FlowState =
  | { type: 'overview' }
  | ActiveFlow
  | { type: 'finished'; prayedCount: number }

/** A longer schedule than the goal, from Keep Praying. It lasts for the day, or until the goal setting changes. */
type GoalExtension = {
  count: number
  day: number
  prayerGoal: number | undefined
}

/** The items that a date or follow-up has put on the day's list so far, even if it has since been moved */
type DueEarlier = {
  day: number
  ids: ItemId[]
}

type PrayerFlowState = {
  current: FlowState
  lastOverlay: FlowState | null
  goalExtension: GoalExtension | null
  dueEarlier: DueEarlier | null
}

export type PrayerFlowSlice = PrayerFlowState & {
  showOverview: () => void
  showItem: (itemId: ItemId, order: ItemId[]) => void
  finish: (prayedCount: number) => void
  extendGoal: (extension: GoalExtension) => void
  recordDue: (day: number, ids: ItemId[]) => void
}

const initialPrayerFlowState: PrayerFlowState = {
  current: { type: 'overview' },
  lastOverlay: null,
  goalExtension: null,
  dueEarlier: null,
}

function isSameFlow(a: FlowState, b: FlowState): boolean {
  if (a.type !== b.type) {
    return false
  }

  if (a.type === 'active' && b.type === 'active') {
    return (
      a.itemId === b.itemId
      && a.order.length === b.order.length
      && a.order.every((id, i) => id === b.order[i])
    )
  }

  if (a.type === 'finished' && b.type === 'finished') {
    return a.prayedCount === b.prayedCount
  }

  return true
}

function showOverlay(state: PrayerFlowState, nextFlow: FlowState): Partial<PrayerFlowState> {
  if (isSameFlow(state.current, nextFlow) && isSameFlow(state.lastOverlay ?? nextFlow, nextFlow)) {
    return {}
  }

  return {
    current: nextFlow,
    lastOverlay: nextFlow,
  }
}

export const createPrayerFlowSlice: StateCreator<
  AppStore,
  [],
  [],
  PrayerFlowSlice
> = set => ({
  ...initialPrayerFlowState,

  showOverview: () =>
    set(state => {
      if (state.current.type === 'overview') {
        return {}
      }

      return {
        current: { type: 'overview' },
      }
    }),

  showItem: (itemId, order) => set(state => showOverlay(state, { type: 'active', itemId, order })),

  finish: prayedCount => set(state => showOverlay(state, { type: 'finished', prayedCount })),

  extendGoal: goalExtension => set({ goalExtension }),

  recordDue: (day, ids) =>
    set(({ dueEarlier }) => {
      const earlierIds = dueEarlier?.day === day ? dueEarlier.ids : []
      const newIds = ids.filter(id => !earlierIds.includes(id))
      return newIds.length > 0 ? { dueEarlier: { day, ids: [...earlierIds, ...newIds] } } : {}
    }),
})
