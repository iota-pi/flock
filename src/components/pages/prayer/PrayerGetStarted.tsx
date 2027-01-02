import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Stack from '@mui/material/Stack'
import Typography from '@mui/material/Typography'

import { AddIcon, PrayerIcon, UploadIcon } from '../../Icons'


interface Props {
  onAddPerson: () => void,
  onImport: () => void,
}

/** Shown in place of the prayer overview until the account has someone to pray for */
function PrayerGetStarted({ onAddPerson, onImport }: Props) {
  return (
    <Box
      data-cy="prayer-get-started"
      sx={{
        alignItems: 'center',
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        overflowY: 'auto',
        p: 3,
        textAlign: 'center',
      }}
    >
      {/* Auto margins centre this, but unlike justify-content don't cut off the top when it overflows */}
      <Box sx={{ maxWidth: 360, my: 'auto', width: '100%' }}>
        <PrayerIcon aria-hidden color="primary" sx={{ fontSize: 48, mb: 2 }} />
        <Typography component="h1" gutterBottom variant="h5">
          Who would you like to pray for?
        </Typography>
        <Typography color="textSecondary" sx={{ mb: 3 }}>
          Add the people you care for, and Flock will plan who to pray for each day.
        </Typography>

        <Stack spacing={2}>
          <Button
            data-cy="get-started-add"
            onClick={onAddPerson}
            startIcon={<AddIcon />}
            variant="contained"
          >
            Add someone to pray for
          </Button>
          <Button
            data-cy="get-started-import"
            onClick={onImport}
            startIcon={<UploadIcon />}
            variant="outlined"
          >
            Import from CSV
          </Button>
        </Stack>
      </Box>
    </Box>
  )
}

export default PrayerGetStarted
