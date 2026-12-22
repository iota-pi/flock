import * as Automerge from '@automerge/automerge/slim'
import { MAX_INCREMENTAL_MESSAGE_BYTES, MAX_ITEM_SIZE_BYTES } from '@vault/shared'
import { compressChange } from './compressChange'
import { encryptedLength } from './encryptedLength'

/**
 * Room under the snapshot limit for what `estimateSnapshotSize` counts besides the ciphertext: the item's
 * ID, the IVs, the encrypted heads (one hash for a new doc) and the envelope
 */
const SNAPSHOT_OVERHEAD = 1024

/**
 * Whether a new doc with this content could sync, found by building one in memory and measuring what
 * would be uploaded. The content's length says little: a Chinese character is one UTF-16 unit but three
 * bytes, and both uploads are compressed.
 *
 * Both have to fit. A change too large for a log row is never pushed, and an item whose changes aren't in
 * the log gets no snapshot either (S1), so no other device would ever see it. A snapshot that's too large
 * leaves the log's rows as the only copy, which expire. Neither check covers the other: they're
 * compressed differently, so a change can come out about 1 KB larger than its doc, or smaller.
 */
export async function canSyncNewDoc(fill: (draft: Record<string, unknown>) => void): Promise<boolean> {
  const doc = Automerge.change(Automerge.init<Record<string, unknown>>(), fill)
  if (encryptedLength(Automerge.save(doc).byteLength) + SNAPSHOT_OVERHEAD > MAX_ITEM_SIZE_BYTES) return false
  const changes = await Promise.all(Automerge.getAllChanges(doc).map(compressChange))
  return changes.every(change => change.byteLength <= MAX_INCREMENTAL_MESSAGE_BYTES)
}
