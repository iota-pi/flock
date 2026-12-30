import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import * as Automerge from '@automerge/automerge/slim'
import type { ItemId } from '@vault/shared'
import { importKeyring, Keyring } from '../../keys/Keyring'
import { generateVaultKey } from '../../keys/crypto'
import { ItemSubscriptions } from '../ItemSubscriptions'
import { ClientEventHub } from '../SyncEventHub'
import { SyncOrchestrator } from '../SyncOrchestrator'
import { SyncWorkerContext, type SyncWorkerContextConfig } from '../SyncWorkerContext'
import type { ParkedEntry } from '../ItemReconciler'
import type { ManualRecoveryEntry } from '../../shared/manualRecoveryStore'
import { SYNC_LOG_STORES } from '../../shared/syncLogStorage'
import type { ReencryptResult, VaultDoc } from '../../shared/types'
import { createSyncMetadataStore, SYNC_METADATA_KEYS } from '../../shared/syncMetadataStorage'
import type { KeyValueStore } from '../../utils/KeyValueStore'
import { importItemSyncRecords } from '../stores/itemSyncRecords'
import { toDocumentIdFromItemId } from '../utils/automerge'
import { fence, installCrashFence, unfence } from './crashFence'
import { createSyncApiClient, type VaultServerBackend } from './vaultServers'

/** A new account's keyring, which starts at v2 (v1 is left for keys that may be password-derived) */
export async function createAccountKeys(): Promise<Keyring> {
  const keyring = new Keyring()
  keyring.replace(new Map([['2', await generateVaultKey()]]), '2')
  return keyring
}

/**
 * One device's own copy of the account's keys, which gets a rotated key only from `deliverKeys`. Until
 * then the key counts as missing at once, rather than after the real wait for it.
 */
class DeviceKeyring extends Keyring {
  override async waitForKey(kver: string): Promise<boolean> {
    this.noteKeyVersion(kver)
    return this.hasKey(kver)
  }
}

export async function createDeviceKeys(accountKeys: Keyring): Promise<Keyring> {
  const keyring = new DeviceKeyring()
  await deliverKeys(accountKeys, keyring)
  return keyring
}

/** Gives a device's keyring every key the account has */
async function deliverKeys(accountKeys: Keyring, deviceKeys: Keyring): Promise<void> {
  const { keys, activeVersion } = await importKeyring(await accountKeys.export())
  deviceKeys.merge(keys, activeVersion)
}

/** Makes a new data key the active one, as `rotateVaultKey` does, returning its version */
export async function rotateKey(keys: Keyring): Promise<string> {
  const version = String(Number(keys.activeVersion) + 1)
  keys.addKey(version, await generateVaultKey())
  keys.setActiveVersion(version)
  return version
}

/** A copy of an encrypted payload that no longer decrypts, as if it was damaged in storage */
export function damagePayload<T extends { cipher: string }>(payload: T): T {
  const { cipher } = payload
  return { ...payload, cipher: `${cipher[0] === 'A' ? 'B' : 'A'}${cipher.slice(1)}` }
}

/**
 * Gives a test its own local storage, in which devices are kept apart by their names. Device names
 * must not contain one another, since a crash fences storage by name.
 */
export function installLocalStorage(): void {
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('IDBKeyRange', IDBKeyRange)
  installCrashFence()
  // Polls run when a test says so, so that it can decide what each device has seen. Coming back
  // online would otherwise start one alongside the test's own, and both would push the same change.
  vi.spyOn(SyncOrchestrator.prototype, 'start').mockResolvedValue(undefined)
  vi.spyOn(SyncOrchestrator.prototype, 'flush').mockImplementation(() => {})
  vi.spyOn(SyncOrchestrator.prototype, 'onOnlineStateChange').mockImplementation(() => {})
}

/** The level the harness's migrating devices reset at. With no `minDataVersion`, any level runs it. */
const SYNC_RESET_TEST_LEVEL = 1

/** The level-4 hooks the migration app passes */
const MIGRATION_HOOKS = {
  syncResetDataVersion: SYNC_RESET_TEST_LEVEL,
  uploadHeadlessSnapshots: true,
  reapplyLostDeletes: true,
}

export interface DeviceOptions {
  config?: Partial<SyncWorkerContextConfig>
}

export interface StartOptions {
  /** Items whose stored copy can't be read this session, standing in for one that won't decrypt */
  unreadable?: ItemId[]
}

/**
 * A real sync engine (everything `SyncWorkerContext` builds) on its own local storage, with the real
 * API client. Devices use the name as the account ID to keep their storage apart, and the fake
 * server ignores the account.
 */
export class Device {
  context!: SyncWorkerContext
  /** Set once the device is rewound to an old build, so it starts as the migration app does */
  private isMigrating = false

  constructor(
    readonly name: string,
    private readonly server: VaultServerBackend,
    private readonly keys: Keyring,
    private readonly options: DeviceOptions = {},
  ) {}

  get services() {
    return this.context.services
  }

  async start(options?: StartOptions): Promise<this> {
    this.context = new SyncWorkerContext({
      accountId: this.name,
      clientEventHub: new ClientEventHub(),
      apiClient: createSyncApiClient(this.server),
      keys: this.keys,
      ...(this.isMigrating ? { legacy: MIGRATION_HOOKS } : {}),
      ...this.options.config,
    })
    await this.context.initialize()
    // Once a test's own poll has run through the orchestrator, it would schedule more by itself, such as
    // when a snapshot falls due. One could then overlap a poll the test runs directly.
    vi.spyOn(this.services.orchestrator['pollTimer'], 'schedule').mockImplementation(() => {})
    this.failReads(options?.unreadable ?? [])
    // As the worker does, so every doc is still loading when a test's next step runs
    new ItemSubscriptions(() => this.services.docs, () => {}).update(await this.liveIds())
    return this
  }

  async stop(): Promise<void> {
    await this.context.shutdown()
  }

  async restart(options?: StartOptions): Promise<void> {
    await this.stop()
    await this.start(options)
  }

  /** Fails every read of these items' docs in this session, until something removes the stored copy */
  private failReads(itemIds: ItemId[]): void {
    if (itemIds.length === 0) return
    const { docStorage: storage } = this.services
    const unreadable = new Set<string>(itemIds.map(toDocumentIdFromItemId))
    const loadRange = storage.loadRange.bind(storage)
    const removeRange = storage.removeRange.bind(storage)
    vi.spyOn(storage, 'loadRange').mockImplementation(async (key, isWanted) => {
      if (unreadable.has(key[0])) throw new Error('This copy can\'t be read')
      return loadRange(key, isWanted)
    })
    vi.spyOn(storage, 'removeRange').mockImplementation(async key => {
      await removeRange(key)
      if (key.length === 1) unreadable.delete(key[0])
    })
  }

  /**
   * Another tab of this device takes the account over (see "One active tab" in docs/sync-design.md):
   * this tab's engine stops as a displaced one does, and a new one starts on the same storage with the
   * same online state. With `clean: false`, the old tab was frozen and is closed before it handles the
   * displacement, so whatever it hadn't stored is lost, as in a crash of that tab alone.
   */
  async takeOver({ clean }: { clean: boolean }): Promise<void> {
    const isOnline = this.isOnline
    if (clean) {
      await this.stop()
    } else {
      await this.crash()
    }
    await this.start()
    this.setOnline(isOnline)
  }

  /** Makes the next save of the item sync records fail, as a full disk would, while the tab carries on */
  failNextStateSave(): void {
    vi.spyOn(this.services.itemSyncState, 'save')
      .mockRejectedValueOnce(new DOMException('The disk is full', 'QuotaExceededError'))
  }

  /**
   * Makes every write of a doc to storage fail, as a full disk does, while the device's other storage
   * carries on, so the docs hold changes only in memory.
   * Returns a function that lets the writes through again.
   */
  failDocWrites(): () => void {
    const save = vi.spyOn(this.services.docStorage, 'save')
      .mockRejectedValue(new DOMException('The disk is full', 'QuotaExceededError'))
    return () => save.mockRestore()
  }

  /**
   * Stops the device as a dying browser does: nothing it hasn't stored yet reaches its storage, including
   * whatever `inFlight` (an operation it was in the middle of) goes on to write. `start` brings it back
   * on whatever it had stored.
   */
  async crash(inFlight?: Promise<unknown>): Promise<void> {
    fence(this.name)
    try {
      await this.context.shutdown()
    } catch {
      // Its writes fail now, which is all a crash needs of it
    }
    try {
      await inFlight
    } catch {
      // As above
    } finally {
      unfence(this.name)
    }
  }

  /** Gives the device every key the account has, as the main thread does once it learns of a rotation */
  async receiveKeys(accountKeys: Keyring): Promise<void> {
    if (accountKeys === this.keys) return
    await deliverKeys(accountKeys, this.keys)
    this.context.onKeyringUpdated()
  }

  /** The key version this device encrypts under, which may not be the account's newest */
  get activeKeyVersion(): string {
    return this.keys.activeVersion
  }

  /** Rewrites the server's snapshots that are under a key older than this version, as the worker does */
  async reencrypt(belowKeyVersion: string): Promise<ReencryptResult> {
    return this.services.snapshotRewriter.request({ belowKeyVersion })
  }

  get isOnline(): boolean {
    return this.context.session.isOnline
  }

  setOnline(isOnline: boolean): void {
    this.context.setOnlineState(isOnline)
  }

  /** The item's doc, or undefined when this device has none */
  async readDoc(id: ItemId): Promise<Automerge.Doc<Record<string, unknown>> | undefined> {
    return (await this.services.docStore.findHandle(id))?.doc()
  }

  /** The heads of the item's doc, or null when this device has none */
  async heads(id: ItemId): Promise<string[] | null> {
    const doc = await this.readDoc(id)
    return doc ? Automerge.getHeads(doc) : null
  }

  async liveIds(): Promise<ItemId[]> {
    return this.services.indexManager.listItemIds()
  }

  async tombstoneIds(): Promise<ItemId[]> {
    return this.services.indexManager.listTombstoneIds()
  }

  /** Writes to storage what changed in these items' docs without the engine flushing them */
  async flushDocs(ids: ItemId[]): Promise<void> {
    await this.services.docStore.flushToStorage(ids)
  }

  /** What this device has set aside for manual recovery, as the user sees it */
  async recoveryEntries(): Promise<ManualRecoveryEntry[]> {
    return this.services.recoveryManager.listRecoveryItems()
  }

  /** The items this device has set aside for manual recovery */
  async quarantined(): Promise<ItemId[]> {
    return (await this.recoveryEntries()).map(entry => entry.itemId)
  }

  /** The log rows this device couldn't apply yet */
  async parkedRows(): Promise<ParkedEntry[]> {
    return this.services.syncLogDatabase.getAll<ParkedEntry>(SYNC_LOG_STORES.parked)
  }

  /**
   * Takes this device back to how the old build left it, whose sync state can't be trusted. It then
   * starts as the migration app does, which resets its sync state.
   */
  async rewindToOldBuild(oldHeads: [ItemId, string[]][] = []): Promise<void> {
    await this.stop()
    this.isMigrating = true
    const { FIRST_START_RESET, FIRST_START_SYNCED, WAL_CLEARED, LOG_CURSOR, LOG_LAST_PULL_AT } = SYNC_METADATA_KEYS
    await this.withSyncMetadata(store => store.write({
      delete: [FIRST_START_RESET, FIRST_START_SYNCED, WAL_CLEARED, LOG_CURSOR, LOG_LAST_PULL_AT],
    }))
    await importItemSyncRecords(this.name, oldHeads.map(([itemId, serverHeads]) => ({ itemId, serverHeads })))
  }

  async create(id: string, fields: Record<string, unknown> = {}): Promise<ItemId> {
    await this.services.itemOperations.createItem({ id, type: 'note', ...fields } as unknown as VaultDoc)
    return id as ItemId
  }

  async edit(id: ItemId, changes: Record<string, unknown>): Promise<void> {
    await this.services.itemOperations.mutateItem(id, changes as Partial<VaultDoc>)
  }

  /**
   * Edits the item so that only its snapshot holds the change, with no log row, as builds before
   * log rows were compressed delivered a change too large for one
   */
  async editInSnapshotOnly(id: ItemId, changes: Record<string, unknown>): Promise<void> {
    await this.services.docStore.changeDocument(id, draft => { Object.assign(draft, changes) })
    this.services.itemSyncState.setServerHeads(id, (await this.heads(id))!)
    this.services.snapshotSchedule.markItemDirty(id, 0)
    await this.uploadSnapshots()
  }

  /** Changes account settings, which only reach the settings document if the domain syncs their keys */
  async changeSettings(changes: Record<string, unknown>): Promise<void> {
    await this.services.accountSettings.mutate(changes)
  }

  get settingsId(): ItemId {
    return this.services.accountSettings.docId
  }

  async read(id: ItemId): Promise<Record<string, unknown> | null> {
    return this.services.docStore.getAutomergeItem(id) as Promise<Record<string, unknown> | null>
  }

  async poll(): Promise<string> {
    return this.services.poller.executePoll()
  }

  async uploadSnapshots(): Promise<void> {
    await this.services.snapshotPusher.flushPendingSnapshots()
  }

  /** A poll with a manifest sync, whenever the last one ran. If the poll fails first, the next one runs it. */
  async manifestSync(): Promise<void> {
    this.services.manifestSyncManager.request()
    await this.poll()
  }

  /** Everything a device does in a normal stretch of being online */
  async sync(): Promise<void> {
    await this.poll()
    await this.uploadSnapshots()
    await this.poll()
  }

  /** The user's "Replace from server", without leaving the orchestrator polling on its own schedule */
  async replaceFromServer(id: ItemId): Promise<void> {
    try {
      await this.services.itemRecoveryService.replaceFromServer(id)
    } finally {
      await this.services.orchestrator.shutdown()
    }
  }

  /** Where a new session would start reading the log */
  async storedLogCursor(): Promise<number | undefined> {
    return this.withSyncMetadata(store => store.get<number>(SYNC_METADATA_KEYS.LOG_CURSOR))
  }

  /** Reads or changes the device's stored sync metadata directly, over a connection of its own */
  async withSyncMetadata<T>(task: (store: KeyValueStore) => Promise<T>): Promise<T> {
    const store = createSyncMetadataStore(this.name)
    try {
      return await task(store)
    } finally {
      await store.close()
    }
  }

  async pending(): Promise<ItemId[]> {
    return this.services.itemSyncState.listPending()
  }

  /** The items whose records say this device owes the server a snapshot, whether or not it's queued */
  owedSnapshots(): ItemId[] {
    return this.services.itemSyncState.listFlagged()
  }
}
