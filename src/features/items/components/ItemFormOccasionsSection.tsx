import Grid from '@mui/material/Grid'

import CollapsibleSection from 'src/components/drawers/utils/CollapsibleSection'
import { BirthdayIcon } from 'src/components/Icons'
import OccasionsSection from 'src/components/OccasionsSection'
import type { Occasion } from 'src/shared/schemas/items'
import type { Item } from 'src/state/items'


type ItemFormOccasionsSectionProps = {
  defaultExpandAccordions: boolean
  disabled: boolean
  item: Item
  onChange: (occasions: Occasion[]) => void
}

export default function ItemFormOccasionsSection({
  defaultExpandAccordions,
  disabled,
  item,
  onChange,
}: ItemFormOccasionsSectionProps) {
  return (
    <Grid size={{ xs: 12 }}>
      <CollapsibleSection
        content={<OccasionsSection item={item} onChange={onChange} />}
        disabled={disabled}
        icon={BirthdayIcon}
        id="occasions"
        initialExpanded={defaultExpandAccordions || !!item.occasions?.length}
        key={item.id}
        title="Dates"
      />
    </Grid>
  )
}
