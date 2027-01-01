import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Dialog from '@mui/material/Dialog'
import DialogActions from '@mui/material/DialogActions'
import DialogContent from '@mui/material/DialogContent'
import DialogTitle from '@mui/material/DialogTitle'
import Typography from '@mui/material/Typography'
import { alpha, styled } from '@mui/material/styles'

import { useToday } from 'src/hooks/useToday'
import { getPrayerHistory, type PrayerHistoryMonth } from 'src/utils/prayer'


interface Props {
  onClose: () => void,
  open: boolean,
  prayedFor: number[],
}

const DAY_SIZE = 30

const MonthRow = styled('div')(({ theme }) => ({
  display: 'grid',
  gridTemplateColumns: `${theme.spacing(10.5)} 1fr`,
  marginBottom: theme.spacing(1.5),
}))
const DayList = styled('ul')(({ theme }) => ({
  display: 'flex',
  flexWrap: 'wrap',
  gap: theme.spacing(0.75),
  listStyle: 'none',
  margin: 0,
  padding: 0,
}))
const Day = styled('li')(({ theme }) => ({
  ...theme.typography.body2,
  alignItems: 'center',
  backgroundColor: alpha(theme.palette.primary.main, 0.2),
  borderRadius: '50%',
  display: 'flex',
  height: DAY_SIZE,
  justifyContent: 'center',
  width: DAY_SIZE,

  '&[aria-current="date"]': {
    backgroundColor: theme.palette.primary.main,
    color: theme.palette.primary.contrastText,
  },
}))

function groupByYear(history: PrayerHistoryMonth[]) {
  const years: { year: number, months: PrayerHistoryMonth[] }[] = []
  for (const entry of history) {
    const year = entry.month.getFullYear()
    const current = years.at(-1)
    if (current?.year === year) {
      current.months.push(entry)
    } else {
      years.push({ year, months: [entry] })
    }
  }
  return years
}

function getSummary(history: PrayerHistoryMonth[]) {
  const dayCount = history.reduce((total, { days }) => total + days.length, 0)
  const firstMonth = history.at(-1)?.month
  if (!firstMonth || dayCount === 1) {
    return dayCount === 1 ? '1 day' : `${dayCount} days`
  }
  const since = firstMonth.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
  return `${dayCount} days · since ${since}`
}

function PrayerHistory({ prayedFor }: Pick<Props, 'prayedFor'>) {
  const today = useToday()
  const history = getPrayerHistory(prayedFor)
  const isToday = (month: Date, day: number) => (
    new Date(month.getFullYear(), month.getMonth(), day).getTime() === today.getTime()
  )

  return (
    <>
      <Typography variant="body2" sx={{ color: 'text.secondary' }}>
        {getSummary(history)}
      </Typography>

      {groupByYear(history).map(({ year, months }) => (
        <Box key={year} sx={{ mt: 3 }}>
          <Typography component="h3" variant="subtitle2" sx={{ mb: 1 }}>
            {year}
          </Typography>

          <Box component="dl" sx={{ m: 0 }}>
            {months.map(({ month, days }) => (
              <MonthRow key={month.getTime()}>
                <Typography
                  component="dt"
                  variant="body2"
                  sx={{ color: 'text.secondary', lineHeight: `${DAY_SIZE}px` }}
                >
                  {month.toLocaleDateString(undefined, { month: 'long' })}
                </Typography>
                <Box component="dd" sx={{ m: 0 }}>
                  <DayList>
                    {days.map(day => (
                      <Day key={day} aria-current={isToday(month, day) ? 'date' : undefined}>
                        {day}
                      </Day>
                    ))}
                  </DayList>
                </Box>
              </MonthRow>
            ))}
          </Box>
        </Box>
      ))}
    </>
  )
}

function PrayerHistoryDialog({ onClose, open, prayedFor }: Props) {
  return (
    <Dialog
      aria-labelledby="prayer-history-title"
      fullWidth
      maxWidth="xs"
      onClose={onClose}
      open={open}
    >
      <DialogTitle id="prayer-history-title" sx={{ pb: 0.5 }}>Prayer History</DialogTitle>

      <DialogContent>
        <PrayerHistory prayedFor={prayedFor} />
      </DialogContent>

      <DialogActions>
        <Button color="inherit" data-cy="dialog-close" onClick={onClose}>
          Close
        </Button>
      </DialogActions>
    </Dialog>
  )
}

export default PrayerHistoryDialog
