import type { ItemId } from '@vault/shared'
import type { StoredDoc } from './docStore'
import type { LocalDocs } from './LocalDocs'
import { toDocumentIdFromItemId } from './utils/automerge'
import { fireAndForget } from '../utils/fireAndForget'
import { createLogger } from '../utils/logger'

const log = createLogger('ItemSubscriptions')

/** The items whose docs the app is told about: each once when it's subscribed to, then on every change */
export class ItemSubscriptions {
  private readonly subscribedIds = new Set<ItemId>()

  /**
   * @param getDocs Returns the docs that items are found in
   * @param onChange Called with a subscribed item's doc once it's found, and on every change to it
   */
  constructor(
    private readonly getDocs: () => Pick<LocalDocs, 'find' | 'get'>,
    private readonly onChange: (itemId: ItemId, doc: StoredDoc) => void,
  ) {}

  has(itemId: ItemId): boolean {
    return this.subscribedIds.has(itemId)
  }

  subscribe(itemIds: ItemId[]): void {
    const docs = this.getDocs()
    for (const id of itemIds) {
      if (this.subscribedIds.has(id)) continue
      this.subscribedIds.add(id)

      const documentId = toDocumentIdFromItemId(id)
      fireAndForget(
        docs.find(documentId).then(
          handle => this.handleChange(id, handle.doc()),
          (err: unknown) => {
            // Forgotten so a later subscribe tries again, unless the doc has arrived since
            if (!docs.get(documentId)) this.subscribedIds.delete(id)
            throw err
          },
        ),
        'ItemSubscriptions:subscribe:find',
      )
    }
  }

  /** Subscribes to every item in `itemIds` and unsubscribes from every other */
  update(itemIds: ItemId[]): void {
    this.subscribe(itemIds)

    const itemIdsSet = new Set(itemIds)
    for (const subscribedId of Array.from(this.subscribedIds)) {
      if (!itemIdsSet.has(subscribedId)) {
        this.unsubscribe(subscribedId)
      }
    }
  }

  /** Takes every change to any item's doc, and passes on those to subscribed items */
  handleChange(itemId: ItemId, doc: StoredDoc): void {
    if (!this.subscribedIds.has(itemId)) return
    try {
      this.onChange(itemId, doc)
    } catch (err) {
      log.error(`Error handling Automerge doc change for item ${itemId}:`, err)
    }
  }

  unsubscribe(itemId: ItemId): void {
    this.subscribedIds.delete(itemId)
  }

  clear(): void {
    this.subscribedIds.clear()
  }
}
