import { useCallback, useMemo, useRef, useState } from 'react'
import Grid from '@mui/material/Grid'
import IconButton from '@mui/material/IconButton'
import InputAdornment from '@mui/material/InputAdornment'
import Tooltip from '@mui/material/Tooltip'

import type { Item } from 'src/state/items'
import DebouncedTextField, { type DebouncedTextFieldControls } from 'src/components/ui/DebouncedTextField'
import {
  DeleteIcon,
  NotesIcon,
} from 'src/components/Icons'
import ItemFormDuplicateAlertSection from './ItemFormDuplicateAlertSection'
import ItemFormNotesSection from './ItemFormNotesSection'
import ItemFormOccasionsSection from './ItemFormOccasionsSection'
import ItemFormFrequencySection from './ItemFormFrequencySection'
import ItemFormRelationshipsSection from './ItemFormRelationshipsSection'
import { useInitialFocus } from 'src/hooks/useInitialFocus'
import { ITEM_LIMITS } from 'src/shared/constants/limits'
import type { GroupItem, Occasion } from 'src/shared/schemas/items'


type FrequencyUpdate = Partial<Pick<Item, 'prayerFrequency'>>
  & Partial<Pick<GroupItem, 'memberPrayerFrequency' | 'memberPrayerTarget'>>

const NAME_REQUIRED_MESSAGE = 'Name is required'

interface ItemFormContentProps {
  item: Item,
  handleChange: (data: Partial<Item> | ((prev: Item) => Item)) => void,
  /** Focus the name field on mount if the item has no name yet, as when it was just created */
  focusEmptyName?: boolean,
  fromPrayerPage?: boolean,
  hideHeaderFields?: boolean,
  hideRelationships?: boolean,
}

function ItemFormContent({
  item,
  handleChange,
  focusEmptyName = false,
  fromPrayerPage = false,
  hideHeaderFields = false,
  hideRelationships = false,
}: ItemFormContentProps) {
  const [showDescription, setShowDescription] = useState((item.description || '').length > 0)
  const [nameValue, setNameValue] = useState(item.name || '')
  const [descriptionValue, setDescriptionValue] = useState(item.description || '')
  const descriptionDebounceControlsRef = useRef<DebouncedTextFieldControls | null>(null)

  const nameInputRef = useRef<HTMLInputElement>(null)
  useInitialFocus(nameInputRef, focusEmptyName && !item.name)

  const handleNameCommit = useCallback(
    (nextName: string) => {
      handleChange({ name: nextName })
    },
    [handleChange],
  )

  const handleDescriptionCommit = useCallback(
    (nextDescription: string) => {
      handleChange({ description: nextDescription })
    },
    [handleChange],
  )
  const notesValue = Array.isArray(item.notes) ? item.notes : []
  const nameEmpty = nameValue.trim().length === 0
  const nameTooLong = nameValue.length > ITEM_LIMITS.NAME_MAX
  const nameWarning = nameValue.length >= ITEM_LIMITS.NAME_WARN && !nameTooLong
  const nameError = nameEmpty || nameTooLong
  const nameHelperText = nameEmpty
    ? NAME_REQUIRED_MESSAGE
    : nameTooLong
      ? `Name must be ${ITEM_LIMITS.NAME_MAX} characters or less (${nameValue.length}/${ITEM_LIMITS.NAME_MAX})`
      : nameWarning
        ? `${nameValue.length}/${ITEM_LIMITS.NAME_MAX} characters (approaching limit)`
        : ' '

  const descriptionTooLong = descriptionValue.length > ITEM_LIMITS.DESCRIPTION_MAX
  const descriptionWarning = descriptionValue.length >= ITEM_LIMITS.DESCRIPTION_WARN && !descriptionTooLong
  const descriptionError = descriptionTooLong
  const descriptionHelperText = descriptionTooLong
    ? `Description must be ${ITEM_LIMITS.DESCRIPTION_MAX} characters or less (${descriptionValue.length}/${ITEM_LIMITS.DESCRIPTION_MAX})`
    : descriptionWarning
      ? `${descriptionValue.length}/${ITEM_LIMITS.DESCRIPTION_MAX} characters (approaching limit)`
      : ' '

  const handleNotesChange = useCallback(
    (notes: Item['notes']) => {
      handleChange({ notes })
    },
    [handleChange],
  )

  const handleOccasionsChange = useCallback(
    (occasions: Occasion[]) => {
      handleChange({ occasions })
    },
    [handleChange],
  )

  const handleFrequencyChange = useCallback(
    (data: FrequencyUpdate) => {
      handleChange(data)
    },
    [handleChange],
  )

  const handleRelationshipsChange = useCallback(
    (data: Partial<Pick<GroupItem, 'members'>>) => {
      handleChange(data)
    },
    [handleChange],
  )

  const handleAddDescription = useCallback(() => setShowDescription(true), [])
  const handleRemoveDescription = useCallback(() => {
    descriptionDebounceControlsRef.current?.cancel()
    setDescriptionValue('')
    handleChange({ description: '' })
    setShowDescription(false)
  }, [handleChange])

  const defaultExpandAccordions = !fromPrayerPage
  const hasDescription = !!descriptionValue
  const isArchivedInPrayer = fromPrayerPage && !!item.archived

  const nameInputProps = useMemo(
    () => {
      if (showDescription) {
        return undefined
      }

      return {
        endAdornment: (
          <InputAdornment position="end">
            <Tooltip title="Add description">
              <IconButton
                aria-label="Add description"
                data-cy="add-description"
                onClick={handleAddDescription}
                size="small"
              >
                <NotesIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          </InputAdornment>
        ),
      }
    },
    [handleAddDescription, showDescription],
  )

  const nameFields = useMemo(
    () => (
      <Grid size={{ xs: 12 }}>
        <DebouncedTextField
          debounceMs={1000}
          error={nameError}
          fullWidth
          helperText={nameHelperText}
          inputRef={nameInputRef}
          label="Name"
          onCommit={handleNameCommit}
          onValueChange={setNameValue}
          required
          value={item.name || ''}
          variant="standard"
          slotProps={{
            htmlInput: { 'data-cy': 'name' },
            input: nameInputProps,
            formHelperText: {
              sx: { color: nameWarning ? 'warning.main' : undefined },
            },
          }}
        />
      </Grid>
    ),
    [handleNameCommit, item.name, nameError, nameHelperText, nameInputProps, nameWarning],
  )

  const descriptionField = useMemo(
    () =>
      showDescription && (
        <Grid size={{ xs: 12 }}>
          <DebouncedTextField
            debounceControlsRef={descriptionDebounceControlsRef}
            debounceMs={1000}
            error={descriptionError}
            fullWidth
            helperText={descriptionHelperText}
            label="Short Description"
            onCommit={handleDescriptionCommit}
            onValueChange={setDescriptionValue}
            slotProps={{
              htmlInput: { 'data-cy': 'description' },
              formHelperText: {
                sx: { color: descriptionWarning ? 'warning.main' : undefined },
              },
              input: {
                endAdornment: (
                  <InputAdornment position="end">
                    <Tooltip title="Remove description">
                      <IconButton
                        aria-label="Remove description"
                        data-cy="remove-description"
                        onClick={handleRemoveDescription}
                        size="small"
                      >
                        <DeleteIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                  </InputAdornment>
                ),
              },
            }}
            value={item.description || ''}
            variant="standard"
          />
        </Grid>
      ),
    [descriptionError, descriptionHelperText, descriptionWarning, handleDescriptionCommit, handleRemoveDescription, item.description, showDescription],
  )


  return (
    <Grid container spacing={2}>
      {!hideHeaderFields && (
        <ItemFormDuplicateAlertSection
          hasDescription={hasDescription}
          itemId={item.id}
          itemType={item.type}
          nameValue={nameValue}
        />
      )}
      {!hideHeaderFields && nameFields}
      {!hideHeaderFields && descriptionField}
      <ItemFormNotesSection
        disabled={isArchivedInPrayer}
        itemId={item.id}
        notes={notesValue}
        onChange={handleNotesChange}
      />
      <ItemFormOccasionsSection
        defaultExpandAccordions={defaultExpandAccordions}
        disabled={isArchivedInPrayer}
        item={item}
        onChange={handleOccasionsChange}
      />
      <ItemFormFrequencySection
        defaultExpandAccordions={defaultExpandAccordions}
        disabled={isArchivedInPrayer}
        item={item}
        onChange={handleFrequencyChange}
      />
      {!hideRelationships && (
        <ItemFormRelationshipsSection
          defaultExpandAccordions={defaultExpandAccordions}
          item={item}
          onChange={handleRelationshipsChange}
        />
      )}
    </Grid>
  )
}

export default ItemFormContent
