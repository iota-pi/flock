import { useCallback, useMemo } from 'react'
import { useDueForPrayer } from './useDueForPrayer'
import { useToday } from './useToday'
import { usePrayerScheduleInputs } from '../state/selectors'
import { useStableArray } from '../utils'
import {
  getNaturalPrayerGoal,
  getPrayerSchedule,
  isPrayedForToday as isItemPrayedForToday,
  togglePrayedForToday,
} from '../utils/prayer'
import type { Item } from '../state/items'
import { useAppStore } from '../state/store'
import { mutateItem } from 'src/features/items/mutations/itemMutations'

export function usePrayerSchedule() {
  const {
    items,
    prayerGoal,
  } = usePrayerScheduleInputs()
  const today = useToday()

  const itemMap = useMemo(
    () => Object.fromEntries(items.map(item => [item.id, item])),
    [items],
  )

  const naturalGoal = useMemo(() => getNaturalPrayerGoal(items), [items])
  const { dueIds, dueReasons } = useDueForPrayer(items, today)
  // Everyone due by a date is on the list, even when there are more of them than the goal
  const goal = Math.max(prayerGoal ?? naturalGoal, dueIds.length)

  const day = today.getTime()
  const extension = useAppStore(state => state.goalExtension)
  const extendGoal = useAppStore(state => state.extendGoal)
  // Compared with the setting and not `goal`, as the natural goal changes whenever an item is archived
  const isExtended = extension?.day === day && extension.prayerGoal === prayerGoal
  const todaysGoal = isExtended ? Math.max(goal, extension.count) : goal

  const isPrayedForToday = useCallback(
    (item: Item): boolean => isItemPrayedForToday(item, today),
    [today],
  )

  const rawPrayerSchedule = useMemo(
    () => getPrayerSchedule(items, dueIds),
    // Force prayer schedule to update on a new day
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dueIds, items, today],
  )
  const scheduleIds = useStableArray(rawPrayerSchedule)

  const rawSchedule = useMemo(
    () => scheduleIds
      .map(id => itemMap[id])
      .filter((item): item is Item => !!item),
    [itemMap, scheduleIds],
  )
  const schedule = useStableArray(rawSchedule)

  const rawVisibleSchedule = useMemo(
    () => schedule.slice(0, todaysGoal),
    [todaysGoal, schedule],
  )
  const visibleSchedule = useStableArray(rawVisibleSchedule)

  const visibleScheduleIds = useMemo(
    () => scheduleIds.slice(0, todaysGoal),
    [todaysGoal, scheduleIds],
  )

  const completed = useMemo(
    () => items.filter(isPrayedForToday).length,
    [items, isPrayedForToday],
  )

  // Praying for others can meet the goal, but not in place of someone whose date it is
  const isGoalMet = goal > 0
    && completed >= goal
    && schedule.slice(0, dueIds.length).every(isPrayedForToday)

  const recordPrayerFor = useCallback(
    (item: Item, toggle = false) => {
      const prayedFor = toggle || !isPrayedForToday(item)
        ? togglePrayedForToday(item)
        : item.prayedFor

      void mutateItem(item.id, { prayedFor })
    },
    [isPrayedForToday],
  )

  const showUntil = useCallback((newCount: number) => {
    extendGoal({ count: Math.max(todaysGoal, newCount), day, prayerGoal })
  }, [day, extendGoal, prayerGoal, todaysGoal])

  return {
    completed,
    dueReasons,
    goal,
    isGoalMet,
    isPrayedForToday,
    naturalGoal,
    recordPrayerFor,
    schedule,
    scheduleIds,
    showUntil,
    visibleSchedule,
    visibleScheduleIds,
  }
}
