import { memo, useCallback } from 'react'
import { useSwipeable } from 'react-swipeable'
import Box from '@mui/material/Box'

import type { Item } from 'src/state/items'
import ItemList from 'src/features/items/components/ItemList'
import FollowUpsSection from './FollowUpsSection'
import PrayerOverviewHeader from './PrayerOverviewHeader'
import type { ItemId } from '@vault/shared'


type Props = {
  completed: number,
  dueReasons: ReadonlyMap<ItemId, string>,
  goal: number,
  isFinished: boolean,
  naturalGoal: number,
  visibleScheduleIds: ItemId[],
  startLabel: string,
  startDisabled: boolean,
  onEditGoal: () => void,
  onStart: () => void,
  onItemClick: (item: Item) => void,
  onCheck: (item: Item) => void,
  isPrayedForToday: (item: Item) => boolean,
}

const PrayerOverviewPanel = memo(function PrayerOverviewPanel({
  completed,
  dueReasons,
  goal,
  isFinished,
  naturalGoal,
  visibleScheduleIds,
  startLabel,
  startDisabled,
  onEditGoal,
  onStart,
  onItemClick,
  onCheck,
  isPrayedForToday,
}: Props) {
  const getDescription = useCallback(
    (item: Item) => dueReasons.get(item.id) ?? item.description,
    [dueReasons],
  )

  const overviewSwipeHandlers = useSwipeable({
    delta: 60,
    onSwiped: ({ deltaX, deltaY }) => {
      if (visibleScheduleIds.length === 0) return
      if (Math.abs(deltaX) <= Math.abs(deltaY) * 1.5) return
      if (deltaX < 0) {
        onStart()
      }
    },
    preventScrollOnSwipe: false,
    trackMouse: false,
    trackTouch: true,
  })

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', minHeight: 0, width: '50%' }}>
      <div>
        <PrayerOverviewHeader
          completed={completed}
          goal={goal}
          naturalGoal={naturalGoal}
          onEditGoal={onEditGoal}
          onStart={onStart}
          startDisabled={startDisabled}
          startLabel={startLabel}
          visibleScheduleLength={visibleScheduleIds.length}
        />
      </div>

      <Box {...overviewSwipeHandlers} sx={{ flexGrow: 1, minHeight: 0, overflow: 'hidden' }}>
        <ItemList
          checkboxes
          checkboxSide="right"
          getChecked={isPrayedForToday}
          getDescription={getDescription}
          getForceFade={isPrayedForToday}
          itemIds={visibleScheduleIds}
          noItemsText="No items in prayer schedule"
          onCheck={onCheck}
          onClick={onItemClick}
          showIcons
          showTags={false}
        />
      </Box>

      <FollowUpsSection roomy={isFinished} />
    </Box>
  )
})

export default PrayerOverviewPanel
