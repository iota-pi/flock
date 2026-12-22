import * as Automerge from '@automerge/automerge/slim'
import { MAX_INCREMENTAL_MESSAGE_BYTES, MAX_ITEM_SIZE_BYTES } from '@vault/shared'
import { createAccountKeys } from '../__test__/syncLogHarness'
import { seededRandom } from '../__test__/testUtils'
import { estimateSnapshotSize } from '../SnapshotBuilder'
import { encryptSnapshotHeads } from '../snapshotHeads'
import { canSyncNewDoc } from './canSyncNewDoc'
import { compressChange } from './compressChange'
import type { ItemId } from '@vault/shared'

const ITEM_ID = 'item-1' as ItemId

/** Random printable ASCII, which hardly compresses */
function ascii(length: number, random: () => number): string {
  return Array.from({ length }, () => String.fromCharCode(32 + Math.floor(95 * random()))).join('')
}

/** What a new doc with this content would upload: its largest compressed change, and its snapshot */
async function uploadSizes(content: Record<string, unknown>) {
  const doc = Automerge.change(Automerge.init<Record<string, unknown>>(), draft => { Object.assign(draft, content) })
  const changes = await Promise.all(Automerge.getAllChanges(doc).map(compressChange))
  const keys = await createAccountKeys()
  return {
    row: Math.max(...changes.map(change => change.byteLength)),
    snapshot: estimateSnapshotSize({
      itemId: ITEM_ID,
      snapshot: await keys.encryptBytes(Automerge.save(doc), ITEM_ID),
      heads: await encryptSnapshotHeads(keys, ITEM_ID, Automerge.getHeads(doc)),
    }),
  }
}

function canSync(content: Record<string, unknown>): Promise<boolean> {
  return canSyncNewDoc(draft => { Object.assign(draft, content) })
}

describe('canSyncNewDoc', () => {
  it('accepts content just under both limits, and refuses it just over', async () => {
    const under = { text: ascii(321_000, seededRandom(1)) }
    const sizes = await uploadSizes(under)
    expect(sizes.snapshot).toBeLessThanOrEqual(MAX_ITEM_SIZE_BYTES)
    expect(sizes.snapshot).toBeGreaterThan(MAX_ITEM_SIZE_BYTES - 4096)
    expect(sizes.row).toBeLessThanOrEqual(MAX_INCREMENTAL_MESSAGE_BYTES)
    expect(await canSync(under)).toBe(true)

    expect(await canSync({ text: ascii(325_000, seededRandom(1)) })).toBe(false)
  })

  it('accepts long content that compresses well', async () => {
    expect(await canSync({ text: 'again and again '.repeat(30_000) })).toBe(true)
  })

  it('refuses a change too large for a log row, though its snapshot would fit', async () => {
    const random = seededRandom(1)
    const content = { members: Array.from({ length: 11_150 }, () => ascii(21, random)) }
    const sizes = await uploadSizes(content)
    expect(sizes.snapshot).toBeLessThanOrEqual(MAX_ITEM_SIZE_BYTES)
    expect(sizes.row).toBeGreaterThan(MAX_INCREMENTAL_MESSAGE_BYTES)

    expect(await canSync(content)).toBe(false)
  })
})
