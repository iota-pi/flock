import type { KeyProvider } from '../../keys/Keyring'
import type { LegacyHooks, SyncDomain } from '../domain'
import type { SyncApiClient } from '../SyncApiClient'
import type { ClientEventHub } from '../SyncEventHub'
import type { SyncSessionState } from '../SyncSessionState'
import type { SyncSignals } from '../SyncSignals'
import type { KeyValueStore } from '../../utils/KeyValueStore'

/**
 * What every layer of a session's components is built with. `SyncWorkerContext` builds the layers in
 * the order data flows through them, and each takes the components it needs from earlier ones as its
 * `deps`. The events that point back up that order go through `signals`.
 */
export interface LayerContext {
  accountId: string
  /** The session's connection to the account's sync metadata, which the context closes */
  syncMetadata: KeyValueStore
  session: SyncSessionState
  clientEventHub: ClientEventHub
  apiClient: SyncApiClient
  /** The account's data keys */
  keys: KeyProvider
  domain: SyncDomain
  /** The migration app's legacy hooks, or none */
  legacy: LegacyHooks
  signals: SyncSignals
  /** Asks the main thread to refresh the keyring, for every component that meets an unknown key version */
  onKeyVersionMissing: (kver: string) => void
}
