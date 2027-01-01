import * as Sentry from '@sentry/react'
import { createSyncBridge } from '@vault/client'
import type { MutationFailure, MutationType, SyncStateSink, SyncTelemetry } from '@vault/client'
import { useAppStore } from '../../state/store'
import type { Item } from '../../state/items'
import type { AccountMetadata } from '../../state/metadata'
import { goToMigration } from '../../migrate/detection'
import { forceAppUpdate, lockThenReload } from '../appUpdate'
import { recoverFromWorkerLoadFailure } from '../brokenBuild'
import { lockVault } from './session'

// They say "may", because a change can be applied but fail before the device has recorded it
const MUTATION_FAILED_MESSAGES: Record<MutationType, string> = {
  edit: 'Your change may not have been saved. Please check it and try again.',
  create: 'Your new item may not have been saved. Please check it and try again.',
  store: 'Some of your changes may not have been saved. Please check them and try again.',
  metadata: 'Your settings may not have been saved. Please check them and try again.',
}

/** There is one message at a time, and showing the one already on screen again changes nothing, so repeats don't pile up */
function showMutationFailure({ mutationType, reason }: MutationFailure): void {
  const { isQuotaExceeded, setMessage } = useAppStore.getState()
  if (reason === 'deleted') {
    setMessage({
      severity: 'error',
      message: "The item you were editing has been deleted, so your change wasn't saved.",
    })
    return
  }
  // QuotaWarningSnackbar already says that changes can't be saved, and stays until they can
  if (isQuotaExceeded) return
  setMessage({ severity: 'error', message: MUTATION_FAILED_MESSAGES[mutationType] })
}

export const storeSink: SyncStateSink<Item, AccountMetadata> = {
  updateItems: updates => useAppStore.getState().updateItemsFromServer(updates),
  updateIndex: itemIds => useAppStore.getState().updateIndexFromServer(itemIds),
  updateMetadata: metadata => useAppStore.getState().updateMetadata(metadata),
  setSyncStatus: status => useAppStore.getState().setSyncStatus(status),
  setSyncProgress: progress => useAppStore.getState().setSyncProgress(progress),
  getSyncWarning: () => useAppStore.getState().syncWarning,
  setSyncWarning: message => useAppStore.getState().setSyncWarning(message),
  clearSyncWarning: () => useAppStore.getState().clearSyncWarning(),
  setFatalError: message => useAppStore.getState().setFatalError(message),
  setQuotaExceeded: exceeded => useAppStore.getState().setQuotaExceeded(exceeded),
  startRequest: () => useAppStore.getState().startRequest(),
  finishRequest: () => useAppStore.getState().finishRequest(),
  reset: () => {
    const { clearMessage, message, reset } = useAppStore.getState()
    reset()
    // What it offers, such as undoing an archive, is for data that's gone, and it can name an item
    if (message?.action) clearMessage()
    // The next session may be another account's
    useAppStore.getState().setSyncProgress(null)
    useAppStore.getState().setDisplaced(false)
  },
  onDataRestored: () => useAppStore.getState().incrementGeneration(),
  onLocalDataUnavailable: details => useAppStore.getState().setLocalDataUnavailable(details),
  onDisplaced: () => useAppStore.getState().setDisplaced(true),
  onWorkerLoadFailed: () => {
    void recoverFromWorkerLoadFailure({
      showWarning: message => useAppStore.getState().setSyncWarning(message),
      applyUpdate: forceAppUpdate,
      reload: lockThenReload,
    })
  },
  onMutationFailed: showMutationFailure,
  onMigrationRequired: () => {
    const { account } = useAppStore.getState()
    void (async () => {
      await lockVault()
      goToMigration(account)
    })()
  },
}

const sentryTelemetry: SyncTelemetry = {
  setUser: id => Sentry.setUser(id ? { id } : null),
  setTag: (key, value) => Sentry.setTag(key, value),
  addBreadcrumb: breadcrumb => Sentry.addBreadcrumb(breadcrumb),
  captureException: (error, tags) => {
    Sentry.captureException(error, tags ? { tags } : undefined)
  },
}

export const SyncBridge = createSyncBridge<Item, AccountMetadata>({
  createWorker: () => new Worker(new URL('./vault.worker.ts', import.meta.url), { type: 'module' }),
  sink: storeSink,
  telemetry: sentryTelemetry,
  getAccountId: () => useAppStore.getState().account,
  // session.ts imports this module too. A dynamic import here would resolve to the bundle's entry
  // chunk, whose exports are renamed, so the function would be undefined in a production build.
  lockVault: () => lockVault(),
})
