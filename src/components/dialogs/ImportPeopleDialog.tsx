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

interface Props {
  existingPeople: Item[],
  onClose: () => void,
  onConfirm: (items: Item[]) => void,
  open: boolean,
}

function ImportPeopleDialog({
  existingPeople,
  onClose,
  onConfirm,
  open,
}: Props) {
  const [rows, setRows] = useState<PersonRow[]>([])
  const [errorMessage, setErrorMessage] = useState('')

  const { items, addedCount, skippedNames } = useMemo(
    () => importPeople(rows, existingPeople),
    [existingPeople, rows],
  )
  const hasPeople = addedCount + skippedNames.length > 0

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
              || (addedCount > 0 && 'success')
              || 'info'
            )}
          >
            {errorMessage}

            {!errorMessage && (
              (addedCount > 0 && `Ready to import ${countPeople(addedCount)} from CSV`)
              || (hasPeople && 'Everyone in this file is already in Flock')
              || 'Upload a CSV file here'
            )}
          </Alert>
        </Box>

        {(!errorMessage && skippedNames.length > 0) && (
          <Box sx={{
            mt: 2
          }}>
            <Alert severity="info">
              {`${countPeople(skippedNames.length)} with the same name as someone already in Flock will be skipped: `}
              {describeNames(skippedNames)}
            </Alert>
          </Box>
        )}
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
          disabled={!!errorMessage || addedCount === 0}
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
