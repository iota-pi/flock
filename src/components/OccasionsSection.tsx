import { useCallback, useMemo, useState } from 'react'
import Button from '@mui/material/Button'
import List from '@mui/material/List'
import ListItem from '@mui/material/ListItem'
import ListItemButton from '@mui/material/ListItemButton'
import ListItemText from '@mui/material/ListItemText'
import Typography from '@mui/material/Typography'

import type { Occasion } from '../shared/schemas/items'
import type { Item } from '../state/items'
import { compareOccasions, formatOccasionDate, getOccasionName, hasBirthday } from '../utils/occasions'
import OccasionDialog from './dialogs/OccasionDialog'
import { AddIcon } from './Icons'


interface Props {
  item: Item,
  onChange: (occasions: Occasion[]) => void,
}

/** An item's birthday and other dates, each of which opens to be changed */
function OccasionsSection({ item, onChange }: Props) {
  const { occasions = [] } = item
  const [editing, setEditing] = useState<Occasion | 'new' | null>(null)

  const sorted = useMemo(() => [...(item.occasions ?? [])].sort(compareOccasions), [item.occasions])

  const handleClose = useCallback(() => setEditing(null), [])
  const handleSave = (occasion: Occasion) => {
    // Added back if another device removed it while it was being edited here
    onChange(occasions.some(({ id }) => id === occasion.id)
      ? occasions.map(other => other.id === occasion.id ? occasion : other)
      : [...occasions, occasion])
    setEditing(null)
  }
  const handleDelete = ({ id }: Occasion) => {
    onChange(occasions.filter(other => other.id !== id))
    setEditing(null)
  }

  return (
    <>
      {sorted.length === 0 ? (
        <Typography color="textSecondary" sx={{ fontStyle: 'italic', mb: 1 }} variant="body2">
          No birthday or other dates
        </Typography>
      ) : (
        <List disablePadding sx={{ mb: 1 }}>
          {sorted.map(occasion => {
            const name = getOccasionName(occasion)
            const date = formatOccasionDate(occasion.date)
            return (
              <ListItem data-cy="occasion-item" disablePadding key={occasion.id}>
                <ListItemButton dense onClick={() => setEditing(occasion)}>
                  <ListItemText
                    primary={name}
                    secondary={occasion.repeats === 'once' ? `${date} (once)` : date}
                    slotProps={{ primary: { noWrap: true } }}
                  />
                </ListItemButton>
              </ListItem>
            )
          })}
        </List>
      )}

      <Button
        data-cy="add-occasion"
        onClick={() => setEditing('new')}
        size="small"
        startIcon={<AddIcon />}
        variant="outlined"
      >
        Add date
      </Button>

      {editing && (
        <OccasionDialog
          allowBirthday={item.type === 'person'}
          defaultKind={item.type === 'person' && !hasBirthday(item) ? 'birthday' : 'anniversary'}
          occasion={editing === 'new' ? undefined : editing}
          onClose={handleClose}
          onDelete={handleDelete}
          onSave={handleSave}
        />
      )}
    </>
  )
}

export default OccasionsSection
