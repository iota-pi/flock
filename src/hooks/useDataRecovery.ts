import { useCallback, useEffect, useState } from 'react'
import type { ManualRecoveryEntry } from '@vault/client'
import { useAppStore } from '../state/store'
import { SyncBridge } from '../app/vault/syncBridge'
import type { ItemId } from '@vault/shared'
import { createLogger } from 'src/utils/logger'

const log = createLogger('useDataRecovery')


export function useDataRecovery() {
  const setMessage = useAppStore(state => state.setMessage)
  const [isRetrying, setIsRetrying] = useState<string | null>(null)
  const [recoveryItems, setRecoveryItems] = useState<ManualRecoveryEntry[]>([])

  useEffect(() => {
    // Fetch initial list
    void SyncBridge.listRecoveryItems().catch(log.error)

    // Subscribe to live updates from SyncBridge
    const unsubscribe = SyncBridge.subscribeRecoveryItems(entries => {
      setRecoveryItems(entries)
    })

    return unsubscribe
  }, [])

  const handleDismissRecoveryItem = useCallback(async (itemId: ItemId) => {
    try {
      await SyncBridge.dismissRecoveryItem(itemId)
    } catch (error: unknown) {
      setMessage({
        severity: 'error',
        message: (error as Error).message || `Failed to dismiss recovery item.`,
      })
    }
  }, [setMessage])

  const handleForceOverwriteCorruptedItem = useCallback(async (itemId: ItemId) => {
    setIsRetrying(itemId)
    try {
      await SyncBridge.forceOverwriteRecoveryItem(itemId)
      setMessage({ message: `Recovered ${itemId} using local cache.` })
    } catch (error: unknown) {
      setMessage({
        severity: 'error',
        message: (error as Error).message || `Failed to overwrite ${itemId}.`,
      })
    } finally {
      setIsRetrying(current => (current === itemId ? null : current))
    }
  }, [setMessage])

  const handleForceDeleteCorruptedItem = useCallback(async (itemId: ItemId) => {
    setIsRetrying(itemId)
    try {
      await SyncBridge.forceDeleteRecoveryItem(itemId)
      setMessage({ message: `Deleted corrupted server item ${itemId}.` })
    } catch (error: unknown) {
      setMessage({
        severity: 'error',
        message: (error as Error).message || `Failed to force delete ${itemId}.`,
      })
    } finally {
      setIsRetrying(current => (current === itemId ? null : current))
    }
  }, [setMessage])

  const handleReplaceFromServer = useCallback(async (itemId: ItemId) => {
    setIsRetrying(itemId)
    try {
      await SyncBridge.replaceFromServer(itemId)
      setMessage({ message: "Replaced this device's copy with the server's." })
    } catch (error: unknown) {
      setMessage({
        severity: 'error',
        message: (error as Error).message || `Failed to replace ${itemId}.`,
      })
    } finally {
      setIsRetrying(current => (current === itemId ? null : current))
    }
  }, [setMessage])

  const handleRetryCorruptedItem = useCallback(async (itemId: ItemId) => {
    setIsRetrying(itemId)
    try {
      await SyncBridge.retryRecoveryItem(itemId)
      setMessage({
        severity: 'info',
        message: `Retry queued for ${itemId}.`,
      })
    } catch (error: unknown) {
      setMessage({
        severity: 'error',
        message: (error as Error).message || `Failed to retry ${itemId}.`,
      })
    } finally {
      setIsRetrying(current => (current === itemId ? null : current))
    }
  }, [setMessage])

  const handleRecreateItem = useCallback(async (itemId: ItemId) => {
    setIsRetrying(itemId)
    try {
      await SyncBridge.recreateOversizedItem(itemId)
      setMessage({ message: 'Recreated item with fresh edit history. Resuming sync.' })
    } catch (error: unknown) {
      setMessage({
        severity: 'error',
        message: (error as Error).message || `Failed to recreate ${itemId}.`,
      })
    } finally {
      setIsRetrying(current => (current === itemId ? null : current))
    }
  }, [setMessage])

  return {
    recoveryItems,
    isRetrying,
    handleDismissRecoveryItem,
    handleRetryCorruptedItem,
    handleForceOverwriteCorruptedItem,
    handleForceDeleteCorruptedItem,
    handleRecreateItem,
    handleReplaceFromServer,
    handleCompactItem: handleRecreateItem,
  }
}

