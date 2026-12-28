import { SYNC_METADATA_KEYS } from '../../shared/syncMetadataStorage'
import type { KeyValueStore } from '../../utils/KeyValueStore'

/** When this device last completed a sync with the server, shared by the account's tabs */
export class LastSyncedStore {
  constructor(private readonly store: KeyValueStore) {}

  async load(): Promise<number | null> {
    const stored = await this.store.get<unknown>(SYNC_METADATA_KEYS.LAST_SYNCED_AT)
    return typeof stored === 'number' && Number.isFinite(stored) ? stored : null
  }

  async save(timestamp: number): Promise<void> {
    await this.store.write({ put: { [SYNC_METADATA_KEYS.LAST_SYNCED_AT]: timestamp } })
  }
}
