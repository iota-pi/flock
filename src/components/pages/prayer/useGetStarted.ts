import { useCallback, useMemo } from 'react'

import { createItem } from 'src/features/items/mutations/itemMutations'
import useBackupAndRestore from 'src/hooks/useBackupAndRestore'
import { useDialogState } from 'src/hooks/useDialogState'
import { isValid, type Item } from 'src/state/items'
import { useMetadata, useVisibleItems } from 'src/state/selectors'
import { useAppStore } from 'src/state/store'
import type { Frequency } from 'src/utils/frequencies'
import { prayForImportedGroupDaily } from 'src/utils/importUtils'
import { createLogger } from 'src/utils/logger'

const log = createLogger('useGetStarted')

/** For someone added from the prayer page, who wouldn't be on the schedule without a target */
const FALLBACK_FREQUENCY: Frequency = 'weekly'

/** What a new user is offered on the prayer page, both of which put people on the prayer schedule */
export default function useGetStarted() {
  const items = useVisibleItems()
  const existingPeople = useMemo(() => items.filter(item => item.type === 'person'), [items])
  // Until this device has synced, the account's items may just not have arrived
  const hasSynced = useAppStore(state => typeof state.syncProgress?.lastSyncedAt === 'number')
  const setDrawer = useAppStore(state => state.setDrawer)
  const setMessage = useAppStore(state => state.setMessage)
  const [defaultFrequencies] = useMetadata('defaultPrayerFrequency')
  const { actions: { handleConfirmImport } } = useBackupAndRestore({ setMessage })
  const { closeDialog, isOpen: isImportOpen, openDialog } = useDialogState('import')

  // Someone whose details were closed before they were named doesn't count, and is opened again rather
  // than adding another
  const unnamedPerson = existingPeople.find(person => !isValid(person))
  const hasOnlyUnnamedPeople = items.every(item => item.type === 'person' && !isValid(item))

  const addPerson = useCallback(
    () => {
      if (unnamedPerson) {
        setDrawer({ item: unnamedPerson.id })
        return
      }

      const defaultFrequency = defaultFrequencies?.person ?? 'none'
      createItem('person', {
        prayerFrequency: defaultFrequency === 'none' ? FALLBACK_FREQUENCY : defaultFrequency,
      })
        .then(person => setDrawer({ item: person.id, newlyCreated: true }))
        .catch(log.error)
    },
    [defaultFrequencies, setDrawer, unnamedPerson],
  )

  const confirmImport = useCallback(
    async (imported: Item[]) => {
      const saved = await handleConfirmImport(prayForImportedGroupDaily(imported))
      if (saved) {
        closeDialog()
      }
    },
    [closeDialog, handleConfirmImport],
  )

  return {
    addPerson,
    closeImport: closeDialog,
    confirmImport,
    existingPeople,
    isImportOpen,
    isNewUser: hasOnlyUnnamedPeople && hasSynced,
    openImport: openDialog,
  }
}
