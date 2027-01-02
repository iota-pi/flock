import { useCallback, useMemo, useState } from 'react'
import Button from '@mui/material/Button'
import Dialog from '@mui/material/Dialog'
import DialogActions from '@mui/material/DialogActions'
import DialogContent from '@mui/material/DialogContent'
import DialogTitle from '@mui/material/DialogTitle'
import Alert from '@mui/material/Alert'
import Box from '@mui/material/Box'
import { DropzoneArea } from 'mui2-file-dropzone'

import type { Item } from '../../state/items'
import { UploadIcon } from '../Icons'
import type { Frequency } from 'src/utils/frequencies'
import { importPeople, parsePeopleCsv, type PersonRow } from 'src/utils/importUtils'


/** A message for a CSV parse error, which says where the problem is but not what the file contains */
function describeCsvError(error: unknown): string {
  const lines = typeof error === 'object' && error !== null && 'lines' in error ? error.lines : undefined
  const where = typeof lines === 'number' ? ` near line ${lines}` : ''
  return `This file could not be read as CSV${where}. Check its quotes and columns, then try again.`
}

const MAX_NAMES_SHOWN = 5

function describeNames(names: string[]): string {
  const shown = names.slice(0, MAX_NAMES_SHOWN).join(', ')
  const hidden = names.length - MAX_NAMES_SHOWN
  return hidden > 0 ? `${shown} and ${hidden} more` : shown
}

function countPeople(count: number): string {
  return `${count} ${count === 1 ? 'person' : 'people'}`
}

/** What will be imported, such as "2 people and add 1 birthday", or nothing */
function describeImport(addedCount: number, birthdayCount: number): string {
  const birthdays = `${birthdayCount} ${birthdayCount === 1 ? 'birthday' : 'birthdays'}`
  if (addedCount === 0) return birthdayCount > 0 ? `Ready to add ${birthdays} from CSV` : ''
  const people = `Ready to import ${countPeople(addedCount)}`
  return birthdayCount > 0 ? `${people} and add ${birthdays} from CSV` : `${people} from CSV`
}

interface Props {
  existingPeople: Item[],
  /** What happens to new people once imported, shown when there are some */
  note?: string,
  onClose: () => void,
  onConfirm: (items: Item[]) => void,
  open: boolean,
  /** How often to pray for the new people */
  prayerFrequency: Frequency,
}

function ImportPeopleDialog({
  existingPeople,
  note,
  onClose,
  onConfirm,
  open,
  prayerFrequency,
}: Props) {
  const [rows, setRows] = useState<PersonRow[]>([])
  const [errorMessage, setErrorMessage] = useState('')

  const { items, addedCount, birthdayNames, skippedNames, sharedNames, unreadBirthdayNames } = useMemo(
    () => importPeople(rows, existingPeople, prayerFrequency),
    [existingPeople, prayerFrequency, rows],
  )
  const readyMessage = describeImport(addedCount, birthdayNames.length)
  const notices = errorMessage ? [] : [
    note !== undefined && addedCount > 0 && note,
    birthdayNames.length > 0
      && `Already in Flock, and will be given a birthday: ${describeNames(birthdayNames)}`,
    skippedNames.length > 0
      && `${countPeople(skippedNames.length)} with the same name as someone already in Flock will be skipped: ${
        describeNames(skippedNames)}`,
  ].filter(notice => notice !== false)
  const warnings = errorMessage ? [] : [
    unreadBirthdayNames.length > 0
      && 'Some birthdays can’t be read, or could be day/month or month/day, and will be left out. '
      + `Write them as YYYY-MM-DD, or --MM-DD without a year: ${describeNames(unreadBirthdayNames)}`,
    sharedNames.length > 0
      && `Some birthdays will be left out as more than one person has the name: ${describeNames(sharedNames)}`,
  ].filter(warning => warning !== false)

  const handleChange = useCallback(
    async (files: File[]) => {
      if (files.length > 0) {
        const file = files[0]
        const text = await file.text()
        let data: PersonRow[]
        try {
          data = parsePeopleCsv(text)
        } catch (error) {
          // csv-parse's messages quote the offending field, so they are shown here rather than
          // thrown, where they would reach error telemetry
          setRows([])
          setErrorMessage(describeCsvError(error))
          return
        }
        setErrorMessage('')
        setRows(data)
      } else {
        setRows([])
      }
    },
    [],
  )

  const handleConfirmImport = useCallback(
    () => {
      onConfirm(items)
    },
    [items, onConfirm],
  )

  return (
    <Dialog
      onClose={onClose}
      open={open}
      fullWidth
      maxWidth="sm"
    >
      <DialogTitle>
        Import People from CSV
      </DialogTitle>
      <DialogContent>
        <DropzoneArea
          acceptedFiles={{ 'text/csv': ['.csv'] }}
          dropzoneText="Upload a CSV file here"
          filesLimit={1}
          showAlerts={['error']}
          showPreviewsInDropzone={false}
          maxFileSize={10000000}
          onChange={handleChange}
        />

        <Box sx={{
          my: 2
        }}>
          <Alert
            severity={(
              (errorMessage && 'error')
              || (readyMessage && 'success')
              || 'info'
            )}
          >
            {errorMessage}

            {!errorMessage && (
              readyMessage
              || (skippedNames.length > 0 && 'Everyone in this file is already in Flock')
              || 'Upload a CSV file here'
            )}
          </Alert>
        </Box>

        {warnings.map(warning => <Alert key={warning} severity="warning" sx={{ mt: 2 }}>{warning}</Alert>)}
        {notices.map(notice => <Alert key={notice} severity="info" sx={{ mt: 2 }}>{notice}</Alert>)}
      </DialogContent>
      <DialogActions>
        <Button
          data-cy="import-cancel"
          fullWidth
          onClick={onClose}
          variant="outlined"
        >
          Cancel
        </Button>

        <Button
          color="error"
          data-cy="import-confirm"
          disabled={!!errorMessage || items.length === 0}
          fullWidth
          onClick={handleConfirmImport}
          startIcon={<UploadIcon />}
          variant="contained"
        >
          Import
        </Button>
      </DialogActions>
    </Dialog>
  )
}

export default ImportPeopleDialog
