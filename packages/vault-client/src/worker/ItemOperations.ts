import type { MutationFailure, VaultDoc } from '../shared/types'
import type { SyncDomainHooks } from './domain'
import type { ClientEventHub } from './SyncEventHub'
import type { AutomergeDocStore, AutomergeIndexManager } from './docStore'
import type { StoredDoc } from './docStore/AutomergeDocStore'
import { generateItemId, settingsDocId, type ItemId } from '@vault/shared'
import { canSyncNewDoc } from './utils/canSyncNewDoc'
import { applyItemUpdatesToDraft, mutateDraftToMatchSnapshot } from './utils/crdtReconcile'
import type { RecoveryManager } from './RecoveryManager'
import { KeyedSingleFlightGuard } from '../utils/SingleFlightGuard'
import { createLogger } from '../utils/logger'
import { errorMessage } from '../utils/errorMessage'
import { isQuotaError } from '../utils/storageQuota'

const log = createLogger('ItemOperations')

export interface ItemOperationsDeps {
  accountId: string
  docStore: AutomergeDocStore
  /** Whether the item's sealed local records failed to decrypt this session */
  isLocallyUnreadable: (itemId: ItemId) => boolean
  indexManager: AutomergeIndexManager
  eventHub: ClientEventHub
  /** Marks the item pending, resolving once the mark is stored, or rejecting if it can't be */
  markDocumentDirty: (itemId: ItemId) => Promise<void>
  /** Clears the item's pending mark, if it has one, because nothing will push what it stands for */
  forgetPendingChanges: (itemId: ItemId) => Promise<void>
  /**
   * Has the item's snapshot replace the server's at the next poll, even if it was waiting for that one
   * to merge. Resolves once what the item owes is stored, or rejects if it can't be.
   */
  replaceServerSnapshot: (itemId: ItemId) => Promise<void>
  /** Whether the server's snapshot may hold what the local doc lacks (`ItemSyncState.isHeld`) */
  isHeld: (itemId: ItemId) => boolean
  recoveryManager: RecoveryManager
  hooks?: SyncDomainHooks
  mergedTextFields?: readonly string[]
}

export interface StoreItemsOptions {
  markDirty?: boolean
}

class DocumentCreateRefusedError extends Error {}

/** `refusedDeleted`: the doc is a tombstone and the change would have edited it (deletes are terminal) */
type DocumentChangeResult = 'applied' | 'failed' | 'refusedDeleted'

/**
 * Drops `deleted` from a change set unless it deletes the item. Whole-object edits carry `deleted: false`
 * or `undefined`, which would otherwise write over a concurrent remote delete when the docs merge.
 */
function withoutUndelete(itemOrChanges: Partial<VaultDoc>): Partial<VaultDoc> {
  if (!('deleted' in itemOrChanges) || itemOrChanges.deleted === true) {
    return itemOrChanges
  }
  const { deleted: _deleted, ...rest } = itemOrChanges
  return rest
}

/** Gives a doc created by a recovery action the ID of the item it belongs to */
function ensureDocId(doc: StoredDoc, itemId: ItemId): void {
  if (typeof doc.id !== 'string' || doc.id.length === 0) {
    doc.id = itemId
  }
}

export class ItemOperations {
  private readonly recreateGuard = new KeyedSingleFlightGuard<ItemId, ItemId>()

  constructor(private deps: ItemOperationsDeps) {}

  private async applyDocumentChange(
    id: ItemId,
    itemOrChanges: Partial<VaultDoc>,
    options?: { createIfMissing?: boolean; knownToExist?: boolean },
  ): Promise<DocumentChangeResult> {
    const changes = withoutUndelete(itemOrChanges)
    let refusedDeleted = false
    const updated = await this.deps.docStore.changeDocument(
      id,
      doc => {
        // Checked inside the change, so a delete landing after any earlier read still wins
        if (doc.deleted === true && changes.deleted !== true) {
          refusedDeleted = true
          return
        }
        applyItemUpdatesToDraft(doc, changes, this.deps.mergedTextFields)
      },
      options,
    )
    if (!updated) return 'failed'
    return refusedDeleted ? 'refusedDeleted' : 'applied'
  }

  private async emitTrueState(id: ItemId): Promise<void> {
    try {
      const trueState = await this.deps.docStore.getAutomergeItem(id)
      const item = trueState?.deleted === true ? null : trueState
      this.deps.eventHub.emit({ type: 'itemUpdated', id, item })
    } catch {
      // Doc retrieval failure fallback
    }
  }

  private async handleMutationFailure(
    id: ItemId,
    failure: MutationFailure,
    error: string,
    syncTrueState = true,
  ): Promise<void> {
    this.deps.eventHub.emit({ type: 'mutationFailed', ...failure, error })
    if (syncTrueState) {
      await this.emitTrueState(id)
    }
  }

  /**
   * Stores an edit already made to the item's doc, before anyone is told it worked. The mark goes first:
   * a doc stored without one, as a crash between the two would leave it, is an edit nothing pushes.
   *
   * If the doc can't be stored, the edit and its mark stay in memory, so it's still pushed, and stored with
   * the next save. This throws then, except when storage is full, which the user is told about anyway
   * (`StorageRecoveryService`), as for a mark. Resolves with whether the doc was stored.
   */
  private async storeEdit(id: ItemId): Promise<boolean> {
    await this.deps.markDocumentDirty(id)
    try {
      await this.deps.docStore.flushToStorage([id])
      return true
    } catch (error) {
      if (!isQuotaError(error)) throw error
      log.warn(`Failed to store an edit to ${id} while storage is full`, error)
      return false
    }
  }

  async mutateItem(id: ItemId, changes: Partial<VaultDoc>): Promise<void> {
    try {
      const result = await this.applyDocumentChange(id, changes, { knownToExist: true })
      if (result === 'applied') {
        const isStored = await this.storeEdit(id)
        if (changes.deleted === true) {
          // The index mustn't record the delete before the doc does: a crash would leave a tombstone over a
          // live doc, whose snapshot every manifest sync would push to undo a deletion it doesn't hold.
          if (!isStored) throw new Error(`Failed to store the deletion of ${id} while storage is full`)
          await this.deps.indexManager.removeItemIds([id])
        }
      } else if (result === 'refusedDeleted') {
        await this.handleMutationFailure(id, { mutationType: 'edit', reason: 'deleted' }, `Cannot edit deleted item ${id}`)
      } else {
        await this.handleMutationFailure(id, { mutationType: 'edit' }, `Failed to update document ${id}`)
      }
    } catch (err) {
      await this.handleMutationFailure(id, { mutationType: 'edit' }, errorMessage(err))
    }
  }

  /**
   * Creates and indexes a document, throwing on any failure.
   * `documentCreated` on the thrown error distinguishes a refused change from an exception.
   */
  private async createDocumentOrThrow(item: VaultDoc): Promise<void> {
    const result = await this.applyDocumentChange(item.id, item, {
      createIfMissing: true,
      knownToExist: false,
    })
    if (result !== 'applied') {
      throw new DocumentCreateRefusedError(`Failed to create document ${item.id}`)
    }
    // The doc must be in storage before the index lists it. Otherwise a crash between
    // the two leaves an indexed item with no doc, which can never be pushed (rule 1).
    await this.deps.docStore.flushToStorage([item.id])
    await this.deps.indexManager.addItemIds([item.id])
    await this.deps.markDocumentDirty(item.id)
  }

  async createItem(item: VaultDoc): Promise<void> {
    try {
      await this.createDocumentOrThrow(item)
    } catch (err) {
      const refused = err instanceof DocumentCreateRefusedError
      await this.handleMutationFailure(item.id, { mutationType: 'create' }, errorMessage(err), refused)
    }
  }

  /**
   * Stores items the user changed. Resolves with whether all of them were stored, having told the app
   * once if any weren't. Sync stores what it receives with `storeItems`, whose failures aren't the user's.
   */
  async saveItems(items: VaultDoc[]): Promise<boolean> {
    const failedCount = (await this.storeItems(items)).length
    if (failedCount === 0) return true
    this.deps.eventHub.emit({
      type: 'mutationFailed',
      mutationType: 'store',
      error: `Failed to store ${failedCount} of ${items.length} items`,
    })
    return false
  }

  /** Resolves with the items that couldn't be stored */
  async storeItems(items: VaultDoc[], options: StoreItemsOptions = {}): Promise<ItemId[]> {
    const { markDirty = true } = options
    const failedItems: VaultDoc[] = []
    const succeededActiveIds: ItemId[] = []
    const succeededDeletedIds: ItemId[] = []
    const existingIds = new Set(await this.deps.indexManager.listItemIds())

    for (const item of items) {
      try {
        // A live object never undeletes an existing tombstone; that counts as a failure
        const result = await this.applyDocumentChange(item.id, item, {
          createIfMissing: true,
          knownToExist: existingIds.has(item.id),
        })
        if (result === 'applied') {
          if (markDirty) {
            await this.deps.markDocumentDirty(item.id)
          }
          if (item.deleted) {
            succeededDeletedIds.push(item.id)
          } else {
            succeededActiveIds.push(item.id)
          }
        } else {
          failedItems.push(item)
        }
      } catch {
        failedItems.push(item)
      }
    }

    // As in `createDocumentOrThrow`, the docs reach storage before the index records them
    try {
      await this.deps.docStore.flushToStorage([...succeededActiveIds, ...succeededDeletedIds])
    } catch (error) {
      log.error('Failed to store docs; leaving them out of the index', { error })
      failedItems.push(...items.filter(item => (
        succeededActiveIds.includes(item.id) || succeededDeletedIds.includes(item.id)
      )))
      succeededActiveIds.length = 0
      succeededDeletedIds.length = 0
    }

    if (succeededDeletedIds.length > 0) {
      await this.deps.indexManager.removeItemIds(succeededDeletedIds)
    }

    if (succeededActiveIds.length > 0) {
      await this.deps.indexManager.addItemIds(succeededActiveIds)
    }

    for (const item of failedItems) {
      await this.emitTrueState(item.id)
    }
    return failedItems.map(item => item.id)
  }

  /**
   * Applies deletes the server already has, and clears the items' quarantines, since a deleted item has
   * nothing left to recover. Resolves with the items it couldn't delete, which are still indexed and
   * have to be tried again.
   *
   * A doc that can't take the delete, because it won't decrypt or has no local data, is left as it is
   * and only the index records the delete. That's safe without the doc's own delete, which otherwise
   * has to be stored first, only because the server has the tombstone: manifest sync pushes nothing
   * over it, should the doc become readable again.
   */
  async applyServerDeletes(itemIds: ItemId[]): Promise<ItemId[]> {
    if (itemIds.length === 0) return []
    const notStored = await this.storeItems(itemIds.map(id => ({ id, deleted: true })), { markDirty: false })
    const failed: ItemId[] = []
    const unopenable: ItemId[] = []
    for (const itemId of notStored) {
      const canOpen = !this.deps.isLocallyUnreadable(itemId) && await this.deps.docStore.hasDataInStorage(itemId)
      ;(canOpen ? failed : unopenable).push(itemId)
    }

    for (const itemId of unopenable) {
      // Before the index, so that a crash between them leaves the item indexed, and all of this is done again.
      // A mark left behind would show as stuck, and push a live doc's changes if it became readable.
      await this.deps.forgetPendingChanges(itemId)
    }
    if (unopenable.length > 0) {
      log.warn('Deleting items from the index only, as their local copies can\'t be opened', { itemIds: unopenable })
      await this.deps.indexManager.removeItemIds(unopenable)
    }

    const { recoveryManager } = this.deps
    for (const itemId of unopenable) {
      // Waits its turn after a report made just now, by the attempt to open the doc
      await recoveryManager.unquarantine(itemId)
    }
    const notStoredIds = new Set(notStored)
    await recoveryManager.resolveQuarantines(itemIds.filter(id => !notStoredIds.has(id)), () => true)
    return failed
  }

  /** The settings document has a fixed ID, so deleting or recreating it would lose it for good */
  private assertNotSettingsDoc(itemId: ItemId, action: string): void {
    if (itemId === settingsDocId(this.deps.accountId)) {
      throw new Error(`Cannot ${action} the account settings document.`)
    }
  }

  // --- Document-level Recovery Operations ---

  /**
   * Finishes a recovery action once the item's doc is right: adds the item to the index and has its
   * snapshot replace the server's, or for a deleted item removes it from the index, then pushes the
   * item and releases it from quarantine.
   */
  private async releaseRecoveredItem(itemId: ItemId, index: 'add' | 'remove'): Promise<void> {
    // The doc reaches storage before the index records it, as in `createDocumentOrThrow`
    await this.deps.docStore.flushToStorage([itemId])
    if (index === 'add') {
      await this.deps.indexManager.addItemIds([itemId])
      // Not left to the push's acknowledgement: with nothing to push, there is none. Stored before the
      // quarantine clears, or a crash between the two would leave nothing to fix the server's copy.
      await this.deps.replaceServerSnapshot(itemId)
    } else {
      await this.deps.indexManager.removeItemIds([itemId])
    }
    await this.deps.markDocumentDirty(itemId)
    await this.deps.recoveryManager.unquarantine(itemId)
  }

  /**
   * Replaces the server's copy of an item with this device's, whatever the server's holds: the user chose
   * to. Throws, leaving the item quarantined, if the upload it then owes can't be stored.
   */
  async forceOverwriteRecoveryItem(itemId: ItemId): Promise<void> {
    const localItem = await this.deps.docStore.getAutomergeItem(itemId)
    if (!localItem) {
      throw new Error(`No local item found for ${itemId}. Force delete is available instead.`)
    }
    if (this.deps.docStore.codec.isCorrupt(localItem)) {
      throw new Error(`Cannot overwrite with corrupt local item ${itemId}. Force delete is available instead.`)
    }
    // Deletes are terminal (rule 2), so what replaces the server's copy is the tombstone
    if (localItem.deleted === true) {
      await this.releaseRecoveredItem(itemId, 'remove')
      return
    }

    const localSnapshot = JSON.parse(JSON.stringify(localItem)) as Record<string, unknown>

    const overwritten = await this.deps.docStore.changeDocument(
      itemId,
      doc => {
        mutateDraftToMatchSnapshot(doc, localSnapshot, this.deps.mergedTextFields)
        ensureDocId(doc, itemId)
      },
      { createIfMissing: true },
    )
    // Leave the item quarantined and untouched, so the user can still choose another recovery action
    if (!overwritten) {
      throw new Error(`Could not open the local copy of ${itemId} to overwrite the server item.`)
    }

    await this.releaseRecoveredItem(itemId, 'add')
  }

  async forceDeleteRecoveryItem(itemId: ItemId): Promise<void> {
    this.assertNotSettingsDoc(itemId, 'delete')

    const markedDeleted = await this.deps.docStore.changeDocument(
      itemId,
      doc => {
        ensureDocId(doc, itemId)
        doc.deleted = true
      },
      { createIfMissing: true },
    )
    // Without the tombstone the delete never reaches the server, so hiding the item here would only
    // drop it from this device. Leave it quarantined and indexed instead.
    if (!markedDeleted) {
      throw new Error(
        `Could not delete ${itemId} because this device's copy of it could not be opened. ` +
          'Replace it from the server first, then try again.',
      )
    }

    await this.releaseRecoveredItem(itemId, 'remove')
  }

  /**
   * Replaces an oversized item with a fresh copy (new id, no edit history) and soft-deletes the old one.
   * The old item is only touched once the new document exists and is indexed, so a failure leaves it
   * intact (and quarantined) and the call is safe to retry. If the source is already deleted, a previous
   * recreation is finalised instead: no new copy is made and the old id is returned.
   */
  async recreateOversizedItem(oldItemId: ItemId): Promise<ItemId> {
    return this.recreateGuard.run(oldItemId, () => this.performRecreateOversizedItem(oldItemId))
  }

  private async performRecreateOversizedItem(oldItemId: ItemId): Promise<ItemId> {
    this.assertNotSettingsDoc(oldItemId, 'recreate')
    const localItem = await this.deps.docStore.getAutomergeItem(oldItemId)
    if (!localItem) {
      throw new Error(`No local item found for ${oldItemId} to recreate.`)
    }

    if (localItem.deleted === true) {
      await this.releaseRecoveredItem(oldItemId, 'remove')
      this.deps.eventHub.emit({ type: 'itemUpdated', id: oldItemId, item: null })
      return oldItemId
    }

    // The copy would lack whatever only the server's snapshot holds, and deleting the item drops that
    if (this.deps.isHeld(oldItemId)) {
      throw new Error(
        "This device hasn't merged the server's copy of this item yet, so recreating it could lose changes. Try again once sync has finished.",
      )
    }

    const newItemId = generateItemId()
    const cleanItemSnapshot = JSON.parse(JSON.stringify(localItem)) as VaultDoc
    const copiedItem: VaultDoc = {
      ...cleanItemSnapshot,
      id: newItemId,
      deleted: false,
    }
    const newItem = this.deps.hooks?.prepareRecreatedDoc?.(copiedItem) ?? copiedItem

    // Checked while nothing has changed: past here the old item is deleted on every device
    if (!await canSyncNewDoc(doc => applyItemUpdatesToDraft(doc, newItem, this.deps.mergedTextFields))) {
      throw new Error(
        'The content of this item is too large to sync. Please edit and shorten the notes or description before recreating.',
      )
    }

    // 1. Create the new clean document and register in index
    try {
      await this.createDocumentOrThrow(newItem)
    } catch (cause) {
      if (!(cause instanceof DocumentCreateRefusedError)) {
        // The document may exist without being indexed, so retire it on a best-effort basis
        try {
          await this.deps.docStore.changeDocument(
            newItemId,
            doc => {
              doc.deleted = true
            },
            { knownToExist: true },
          )
          await this.storeEdit(newItemId)
        } catch {
          // Cleanup is best-effort; the old item is untouched either way
        }
      }
      throw new Error(
        `Failed to recreate item ${oldItemId}: ${errorMessage(cause)}`,
        { cause },
      )
    }

    // 2. Repoint references from other active items to the new id
    const remapReferences = this.deps.hooks?.remapReferences
    if (remapReferences) {
      try {
        const activeItemIds = await this.deps.indexManager.listItemIds()
        for (const id of activeItemIds) {
          if (id === oldItemId || id === newItemId) continue
          const candidate = await this.deps.docStore.getAutomergeItem(id)
          const changes = candidate ? remapReferences(candidate, oldItemId, newItemId) : null
          if (!changes) continue
          const result = await this.applyDocumentChange(id, changes, { knownToExist: true })
          if (result === 'applied') {
            try {
              await this.storeEdit(id)
            } catch (error) {
              // The change stands in memory with its mark, and the other items still have to be repointed
              log.warn(`Failed to store the new reference in ${id}`, error)
            }
            const updatedItem = await this.deps.docStore.getAutomergeItem(id)
            this.deps.eventHub.emit({ type: 'itemUpdated', id, item: updatedItem })
          }
        }
      } catch (remapErr) {
        log.warn(`Error remapping references to ${oldItemId}:`, remapErr)
      }
    }

    // 3. Mark old oversized item as deleted, take it out of the index and quarantine, and push it
    const oldMarkedDeleted = await this.deps.docStore.changeDocument(
      oldItemId,
      doc => {
        doc.deleted = true
      },
      { knownToExist: true },
    )
    if (!oldMarkedDeleted) {
      throw new Error(`New item ${newItemId} was created but ${oldItemId} could not be marked deleted`)
    }
    await this.releaseRecoveredItem(oldItemId, 'remove')

    this.deps.eventHub.emit({ type: 'itemUpdated', id: oldItemId, item: null })
    this.deps.eventHub.emit({ type: 'itemUpdated', id: newItemId, item: newItem })

    return newItemId
  }
}
