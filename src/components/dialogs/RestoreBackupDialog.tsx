import Button from '@mui/material/Button'
import Dialog from '@mui/material/Dialog'
import DialogActions from '@mui/material/DialogActions'
import DialogContent from '@mui/material/DialogContent'
import DialogTitle from '@mui/material/DialogTitle'
import Typography from '@mui/material/Typography'
import Alert from '@mui/material/Alert'
import Box from '@mui/material/Box'
import Checkbox from '@mui/material/Checkbox'
import FormControlLabel from '@mui/material/FormControlLabel'
import TextField from '@mui/material/TextField'
import Tooltip from '@mui/material/Tooltip'

import { DropzoneArea } from 'mui2-file-dropzone'
import { useCallback, useMemo, useState, type SyntheticEvent } from 'react'
import { UploadIcon } from '../Icons'
import InlineText from '../ui/InlineText'
import {
  BackupPasswordRequiredError,
  IncorrectPasswordError,
  InvalidBackupFileError,
  openBackupFile,
} from '@vault/client'
import { createLogger } from '../../utils/logger'
import type { BackupPayloadV2 } from '../../types/backup'

const log = createLogger('RestoreBackupDialog')


function isBackupPayloadV2(payload: unknown): payload is BackupPayloadV2 {
  if (!payload || typeof payload !== 'object') {
    return false
  }

  const candidate = payload as Partial<BackupPayloadV2>
  if (candidate.version !== 2) {
    return false
  }

  if (!candidate.documents || typeof candidate.documents !== 'object' || Array.isArray(candidate.documents)) {
    return false
  }

  return true
}

function sanitizeDocuments(input: BackupPayloadV2['documents']): BackupPayloadV2['documents'] {
  const entries = Object.entries(input || {})
    .filter(([itemId, binary]) => itemId.length > 0 && typeof binary === 'string' && binary.length > 0)

  return Object.fromEntries(entries)
}

function normalizeBackupPayload(payload: BackupPayloadV2): BackupPayloadV2 {
  return {
    version: 2,
    metadata: payload.metadata,
    documents: sanitizeDocuments(payload.documents),
  }
}

const EMPTY_RESTORE_PAYLOAD: BackupPayloadV2 = {
  version: 2,
  documents: {},
}

interface Props {
  onClose: () => void,
  onConfirm: (payload: BackupPayloadV2) => Promise<void> | void,
  open: boolean,
}

function RestoreBackupDialog({
  onClose,
  onConfirm,
  open,
}: Props) {
  const [errorMessage, setErrorMessage] = useState('')
  const [loading, setLoading] = useState(false)
  const [hasSettingsMetadata, setHasSettingsMetadata] = useState(false)
  const [restoreSettings, setRestoreSettings] = useState(false)
  const [restoredPayload, setRestoredPayload] = useState<BackupPayloadV2>(EMPTY_RESTORE_PAYLOAD)
  /** A chosen backup that this account's keys don't open, waiting for its password */
  const [lockedFile, setLockedFile] = useState<{ contents: unknown } | null>(null)
  const [password, setPassword] = useState('')
  const [passwordError, setPasswordError] = useState('')
  const [unlocking, setUnlocking] = useState(false)

  const binaryDocumentCount = useMemo(
    () => Object.keys(restoredPayload.documents || {}).length,
    [restoredPayload.documents],
  )

  const backupLoadMessage = useMemo(
    () => {
      if (binaryDocumentCount > 0) {
        return `Loaded ${binaryDocumentCount} CRDT documents`
      }

      return 'Upload a Flock backup file'
    },
    [binaryDocumentCount],
  )

  const resetDialogState = useCallback((nextError = '') => {
    setErrorMessage(nextError)
    setLockedFile(null)
    setPassword('')
    setPasswordError('')
    setHasSettingsMetadata(false)
    setRestoreSettings(false)
    setRestoredPayload(EMPTY_RESTORE_PAYLOAD)
  }, [])

  const loadBackup = useCallback(
    async (contents: unknown, backupPassword?: string) => {
      let imported: unknown
      try {
        imported = await openBackupFile(contents, backupPassword)
      } catch (error) {
        if (error instanceof BackupPasswordRequiredError) {
          resetDialogState()
          setLockedFile({ contents })
        } else if (error instanceof IncorrectPasswordError) {
          setPasswordError('Incorrect password for this backup')
        } else if (error instanceof InvalidBackupFileError) {
          resetDialogState('Invalid backup file format')
        } else {
          log.warn('Could not open the backup', error)
          resetDialogState('Could not decrypt file successfully')
        }
        return
      }

      if (!isBackupPayloadV2(imported)) {
        resetDialogState('Deprecated backup format. Please restore from a CRDT binary backup (v2+).')
        return
      }

      resetDialogState()
      setHasSettingsMetadata(Object.prototype.hasOwnProperty.call(imported, 'metadata'))
      setRestoredPayload(normalizeBackupPayload(imported))
    },
    [resetDialogState],
  )

  const handleChange = useCallback(
    async (files: File[]) => {
      if (files.length === 0) {
        resetDialogState()
        return
      }

      let contents: unknown
      try {
        contents = JSON.parse(await files[0].text())
      } catch {
        resetDialogState('Invalid backup file format')
        return
      }
      await loadBackup(contents)
    },
    [loadBackup, resetDialogState],
  )

  const handleUnlock = useCallback(
    async (event: SyntheticEvent) => {
      event.preventDefault()
      if (!lockedFile || !password || unlocking) return
      setUnlocking(true)
      try {
        await loadBackup(lockedFile.contents, password)
      } finally {
        setUnlocking(false)
      }
    },
    [loadBackup, lockedFile, password, unlocking],
  )

  const handleClose = useCallback(() => {
    if (unlocking) return
    setPassword('')
    setPasswordError('')
    onClose()
  }, [onClose, unlocking])

  const handleConfirmRestore = useCallback(
    async () => {
      setLoading(true)
      try {
        await onConfirm({
          version: 2,
          metadata: restoreSettings ? restoredPayload.metadata : undefined,
          documents: restoredPayload.documents,
        })
      } finally {
        setLoading(false)
      }
    },
    [onConfirm, restoreSettings, restoredPayload.documents, restoredPayload.metadata],
  )

  return (
    <Dialog
      onClose={handleClose}
      open={open}
      fullWidth
      maxWidth="sm"
    >
      <DialogTitle>
        Restore from backup
      </DialogTitle>
      <DialogContent>
        <DropzoneArea
          acceptedFiles={{ 'application/json': ['.json'] }}
          dropzoneText="Upload a backup file here"
          filesLimit={1}
          showAlerts={['error']}
          showPreviewsInDropzone={false}
          maxFileSize={10000000}
          onChange={handleChange}
        />

        <Box sx={{
          my: 2
        }}>
          {errorMessage && (
            <Alert severity={'error'}>
              {errorMessage}
            </Alert>
          )}

          {!errorMessage && !lockedFile && (
            <Alert
              severity={binaryDocumentCount > 0 ? 'success' : 'info'}
            >
              {backupLoadMessage}
            </Alert>
          )}
          {lockedFile && (
            <Box component="form" onSubmit={handleUnlock}>
              <Alert severity="info" sx={{ mb: 2 }}>
                This backup was made by another account. Enter the password that account had when the backup
                was made.
              </Alert>
              <TextField
                autoComplete="off"
                disabled={unlocking}
                error={!!passwordError}
                fullWidth
                helperText={passwordError}
                label="Backup password"
                onChange={event => {
                  setPassword(event.target.value)
                  setPasswordError('')
                }}
                slotProps={{ htmlInput: { 'data-cy': 'backup-password' } }}
                type="password"
                value={password}
              />
              <Button
                data-cy="backup-unlock"
                disabled={!password}
                loading={unlocking}
                sx={{ mt: 1 }}
                type="submit"
                variant="contained"
              >
                Open backup
              </Button>
            </Box>
          )}
        </Box>

        <Box sx={{
          mt: 2
        }}>
          <Tooltip
            title={hasSettingsMetadata ? '' : 'This backup file does not contain settings.'}
            disableHoverListener={hasSettingsMetadata}
          >
            <span>
              <FormControlLabel
                control={(
                  <Checkbox
                    checked={restoreSettings && hasSettingsMetadata}
                    onChange={(_event, checked) => setRestoreSettings(checked)}
                    disabled={!hasSettingsMetadata || loading}
                  />
                )}
                label="Restore settings"
              />
            </span>
          </Tooltip>
        </Box>

        <Typography>
          <InlineText>
            Important!
          </InlineText>
          {' '}
          Restoring a backup will restore full CRDT histories from the backup file.
          It will not remove any items created after the backup.
          Restores are permanent and cannot be undone.
          We strongly recommend creating another backup before continuing.
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button
          data-cy="import-cancel"
          fullWidth
          onClick={handleClose}
          variant="outlined"
          disabled={loading || unlocking}
        >
          Cancel
        </Button>

        <Button
          color="error"
          data-cy="import-confirm"
          disabled={loading || binaryDocumentCount === 0}
          fullWidth
          onClick={handleConfirmRestore}
          loading={loading}
          loadingPosition="start"
          startIcon={<UploadIcon />}
          variant="outlined"
        >
          Restore
        </Button>
      </DialogActions>
    </Dialog>
  )
}

export default RestoreBackupDialog
