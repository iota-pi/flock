import { useCallback, useMemo, useState } from 'react'
import Grid from '@mui/material/Grid'
import Typography from '@mui/material/Typography'
import FormControl from '@mui/material/FormControl'
import InputLabel from '@mui/material/InputLabel'
import Link from '@mui/material/Link'
import MenuItem from '@mui/material/MenuItem'
import Select, { type SelectChangeEvent } from '@mui/material/Select'

import type { Item } from '../state/items'
import PrayerHistoryDialog from './dialogs/PrayerHistoryDialog'
import FrequencyPicker from './FrequencyPicker'
import {
  Due,
  frequencyToDays,
  type Frequency,
  isDue,
} from '../utils/frequencies'
import { FrequencyIcon, PrayerIcon } from './Icons'
import { formatDate } from '../utils'
import { getLastPrayedFor } from '../utils/prayer'
import InlineText from './ui/InlineText'
import type { GroupItem } from 'src/shared/schemas/items'
import type { ItemId } from '@vault/shared'
import { useItem, useItemsByIds } from 'src/state/selectors'
import { useAppStore } from 'src/state/store'


type OnChangeData<T extends Item> = Partial<
  { prayerFrequency: T['prayerFrequency'] } & (
    T extends GroupItem ? {
      memberPrayerFrequency: GroupItem['memberPrayerFrequency'],
      memberPrayerTarget: GroupItem['memberPrayerTarget'],
    } : object
  )
>

type BaseProps = {
  id: ItemId,
  onChange: (data: OnChangeData<Item>) => void,
  /** When the item was prayed for. The last prayed line is left out without it. */
  prayedFor?: number[],
  prayerFrequency: Item['prayerFrequency'],
}

type MemberItemProps = BaseProps & {
  partOfGroups: ItemId[],
}

type GroupProps = BaseProps & {
  memberPrayerFrequency: GroupItem['memberPrayerFrequency'],
  memberPrayerTarget: GroupItem['memberPrayerTarget'],
}

type Props = MemberItemProps | GroupProps

function FrequencyControls(props: Props) {
  const { onChange, prayedFor, prayerFrequency } = props
  const [showHistory, setShowHistory] = useState(false)
  const handleOpenHistory = useCallback(() => setShowHistory(true), [])
  const handleCloseHistory = useCallback(() => setShowHistory(false), [])
  const item = useItem(props.id)
  const itemsMap = useAppStore(state => state.items)
  const isGroup = 'memberPrayerFrequency' in props && props.memberPrayerFrequency !== undefined
  const memberPrayerTarget = isGroup ? (props as GroupProps).memberPrayerTarget : undefined
  const memberPrayerFrequency = isGroup ? (props as GroupProps).memberPrayerFrequency : undefined

  const lastPrayer = prayedFor ? getLastPrayedFor({ prayedFor }) : 0
  let lastPrayerColour = 'inherit'
  if (lastPrayer) {
    const due = isDue(new Date(lastPrayer), prayerFrequency)
    if (due === Due.due) {
      lastPrayerColour = 'secondary'
    } else if (due === Due.overdue) {
      lastPrayerColour = 'error'
    }
  }

  const partOfGroupIds = isGroup ? [] : ((props as MemberItemProps).partOfGroups)
  const partOfGroups = useItemsByIds<GroupItem>(partOfGroupIds)
  const inheritedFrequency = useMemo(() => {
    let frequency: Frequency = 'none'
    let group: GroupItem | null = null
    for (const g of partOfGroups) {
      if (g.memberPrayerFrequency && g.memberPrayerFrequency !== 'none') {
        const activeMemberCount = g.members.filter(id => {
          const m = itemsMap[id]
          return !m || (!m.archived && !m.deleted)
        }).length
        const newBaseDays = frequencyToDays(g.memberPrayerFrequency)
        const newDays = (
          g.memberPrayerTarget === 'one'
            ? newBaseDays * activeMemberCount
            : newBaseDays
        )
        if (newDays < frequencyToDays(frequency)) {
          frequency = (
            newDays === newBaseDays
              ? g.memberPrayerFrequency
              : Math.round(newDays)
          )
          group = g
        }
      }
    }
    return { frequency, group }
  }, [partOfGroups, itemsMap])
  const inheritedFrequencyIsFaster = useMemo(
    () => frequencyToDays(inheritedFrequency.frequency) < frequencyToDays(prayerFrequency),
    [inheritedFrequency, prayerFrequency],
  )

  const itemLabel = item?.type === 'topic' ? 'this topic' : 'this person'

  return (
    <Grid container spacing={1}>
      {isGroup && (
        <Grid size={{ xs: 12 }} sx={{
          mt: 2
        }}>
          <Typography variant="body1" sx={{
            color: "text.secondary"
          }}>
            You can choose how often to pray for the group as a whole,
            and for individual members.
          </Typography>
        </Grid>
      )}
      <Grid size={{ xs: 12 }}>
        <FrequencyPicker
          frequency={prayerFrequency}
          fullWidth
          icon={<PrayerIcon />}
          id="prayerFrequency"
          label="Prayer Frequency"
          onChange={newFrequency => onChange({ prayerFrequency: newFrequency })}
        />

        {(
          inheritedFrequency.group !== null
          && inheritedFrequencyIsFaster
          && (
            <Typography
              variant="body2"
              sx={{
                color: "text.secondary",
                mt: 1
              }}>
              As a member of&nbsp;
              <InlineText variant="inherit">
                {inheritedFrequency.group.name}
              </InlineText>
              &nbsp;{itemLabel} will be scheduled at least
              {typeof inheritedFrequency.frequency === 'string' ? ' ' : ' every ~'}
              <InlineText variant="inherit">
                {inheritedFrequency.frequency}
              </InlineText>
              {typeof inheritedFrequency.frequency === 'string' ? '' : ' days'}
            </Typography>
          )
        )}
      </Grid>
      {isGroup && (
        <>
          <Grid size={{ xs: 12, sm: 6 }}>
            <FormControl
              variant="standard"
              sx={{ display: 'flex', flexGrow: 1 }}
            >
              <InputLabel id="member-prayer-target-label">Pray For</InputLabel>
              <Select
                labelId="member-prayer-target-label"
                id="member-prayer-target"
                value={memberPrayerTarget ?? 'one'}
                onChange={(e: SelectChangeEvent<'one' | 'all'>) => {
                  (props as GroupProps).onChange({
                    memberPrayerTarget: e.target.value as 'one' | 'all',
                  })
                }}
                label="Pray For"
                fullWidth
                slotProps={{
                  input: {
                    'data-cy': 'memberPrayerTarget',
                  }
                }}
              >
                <MenuItem value="one">One group member</MenuItem>
                <MenuItem value="all">Every group member</MenuItem>
              </Select>
            </FormControl>
          </Grid>

          <Grid size={{ xs: 12, sm: 6 }}>
            <FrequencyPicker
              frequency={memberPrayerFrequency ?? 'none'}
              fullWidth
              icon={<FrequencyIcon />}
              id="memberPrayerFrequency"
              label="How often"
              onChange={newFrequency => {
                (props as GroupProps).onChange({
                  memberPrayerFrequency: newFrequency,
                })
              }}
            />
          </Grid>
        </>
      )}
      <Grid size={{ xs: 12 }}>
        {prayedFor ? (
          <Typography
            sx={{
              pt: 1,
              color: "text.secondary"
            }}>
            {'Last prayed for: '}
            {lastPrayer ? (
              <Link
                aria-haspopup="dialog"
                aria-label={`${formatDate(new Date(lastPrayer))}, show prayer history`}
                color={lastPrayerColour}
                component="button"
                data-cy="prayer-history"
                onClick={handleOpenHistory}
                sx={{
                  fontWeight: 'fontWeightMedium',
                  transition: theme => theme.transitions.create('color'),
                  verticalAlign: 'baseline',
                }}
                type="button"
                variant="body1"
              >
                {formatDate(new Date(lastPrayer))}
              </Link>
            ) : (
              <InlineText>never</InlineText>
            )}
          </Typography>
        ) : null}
        {prayedFor && (
          <PrayerHistoryDialog
            onClose={handleCloseHistory}
            open={showHistory}
            prayedFor={prayedFor}
          />
        )}
      </Grid>
    </Grid>
  )
}

export default FrequencyControls
