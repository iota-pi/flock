import * as Automerge from '@automerge/automerge/slim'
import { type AutomergeDocStore, normalizeItemSnapshot } from './AutomergeDocStore'
import { createTestDocStore } from '../__test__/testUtils'
import type { VaultDoc } from '../../shared/types'
import { passthroughCodec } from '../domain'

type NotesDoc = VaultDoc & { notes: Array<{ id: string; text: string }> }
import type { ItemId } from '@vault/shared'

describe('items operations', () => {
  let docStore: AutomergeDocStore

  beforeEach(async () => {
    docStore = createTestDocStore()
  })

  it('should create and retrieve an item successfully', async () => {
    const item: VaultDoc = {
      id: 'test-item-id' as ItemId,
      type: 'person',
      name: 'Test Prayer',
      description: 'A test prayer item',
      created: Date.now(),
      archived: false,
      prayerFrequency: 'none',
      notes: [],
      prayedFor: [],
    }

    const created = await docStore.changeDocument(
      item.id,
      (doc: any) => {
        for (const [key, value] of Object.entries(item)) {
          doc[key] = value
        }
      },
      { createIfMissing: true }
    )

    expect(created).toBe(true)

    const retrieved = await docStore.getAutomergeItem(item.id)
    expect(retrieved).toEqual(item)
  })


  it('normalizeItemSnapshot fills in a missing id and decodes with the codec', () => {
    const codec = { ...passthroughCodec, decode: vi.fn((_id: ItemId, raw: Record<string, unknown>) => ({ ...raw, decoded: true }) as unknown as VaultDoc) }

    const normalized = normalizeItemSnapshot('doc-1' as ItemId, { name: 'No id' }, codec)

    expect(codec.decode).toHaveBeenCalledWith('doc-1', { name: 'No id', id: 'doc-1' })
    expect(normalized).toEqual({ name: 'No id', id: 'doc-1', decoded: true })
    expect(normalizeItemSnapshot('doc-1' as ItemId, {}, codec)).toBeNull()
  })

  it('should cleanly import snapshot when document does not exist locally', async () => {
    const remoteDoc = Automerge.change(Automerge.init<VaultDoc>(), doc => {
      doc.id = 'imported-item-1' as ItemId
      doc.type = 'person'
      doc.name = 'Remote Prayer'
      doc.description = 'Remote Description'
      doc.created = 1000
      doc.archived = false
      doc.prayerFrequency = 'none'
      doc.notes = []
      doc.prayedFor = []
    })
    const remoteBinary = Automerge.save(remoteDoc)

    const hydrationResult = await docStore.hydrateAutomergeDocumentBinary('imported-item-1' as ItemId, remoteBinary)
    expect(hydrationResult).toEqual({
      hasLocalChanges: false,
      incomingHeads: Automerge.getHeads(remoteDoc),
    })

    const retrieved = await docStore.getAutomergeItem('imported-item-1' as ItemId)
    expect(retrieved).not.toBeNull()
    expect(retrieved?.name).toBe('Remote Prayer')
    expect(retrieved?.description).toBe('Remote Description')
  })

  it('should MERGE local CRDT history with incoming snapshot when document already exists locally', async () => {
    const baseNote = { id: 'note-base', text: 'Base Note', archived: false, time: 1000 }
    const localNote = { id: 'note-local', text: 'Local Note', archived: false, time: 2000 }
    const remoteNote = { id: 'note-remote', text: 'Remote Note', archived: false, time: 3000 }

    // 1. Initial base document
    const baseDoc = Automerge.change(Automerge.init<VaultDoc>(), doc => {
      doc.id = 'merged-item-1' as ItemId
      doc.type = 'person'
      doc.name = 'Base Name'
      doc.description = 'Base Description'
      doc.created = 1000
      doc.archived = false
      doc.prayerFrequency = 'none'
      doc.notes = [baseNote]
      doc.prayedFor = []
    })
    const baseBinary = Automerge.save(baseDoc)

    // Load base doc into local docStore
    await docStore.hydrateAutomergeDocumentBinary('merged-item-1' as ItemId, baseBinary)

    // 2. Make concurrent local edits in docStore
    await docStore.changeDocument('merged-item-1' as ItemId, (doc: any) => {
      doc.name = 'Locally Updated Name'
      doc.notes.push(localNote)
    })

    // 3. Simultaneously, remote branch makes different edits from baseDoc
    const remoteBranch = Automerge.load<NotesDoc>(baseBinary)
    const remoteUpdatedDoc = Automerge.change(remoteBranch, doc => {
      doc.description = 'Remotely Updated Description'
      doc.notes.push(remoteNote)
    })
    const remoteSnapshotBinary = Automerge.save(remoteUpdatedDoc)

    // 4. Hydrate the incoming snapshot into docStore
    const hydrationResult = await docStore.hydrateAutomergeDocumentBinary('merged-item-1' as ItemId, remoteSnapshotBinary)
    expect(hydrationResult).toEqual({
      hasLocalChanges: true,
      incomingHeads: Automerge.getHeads(remoteUpdatedDoc),
    })

    // 5. Verify that local and remote changes are both merged seamlessly
    const mergedResult = await docStore.getAutomergeItem('merged-item-1' as ItemId) as NotesDoc | null
    expect(mergedResult).not.toBeNull()
    // Local edit preserved
    expect(mergedResult?.name).toBe('Locally Updated Name')
    // Remote edit merged in
    expect(mergedResult?.description).toBe('Remotely Updated Description')
    // Both notes present in merged CRDT state
    const noteTexts = mergedResult?.notes?.map(n => n.text)
    expect(noteTexts).toContain('Local Note')
    expect(noteTexts).toContain('Remote Note')
  })

  it('should report hasLocalChanges: false when incoming snapshot is a fast-forward of existing local document without local edits', async () => {
    // 1. Initial base document
    const baseDoc = Automerge.change(Automerge.init<VaultDoc>(), doc => {
      doc.id = 'ff-item-1' as ItemId
      doc.type = 'person'
      doc.name = 'Base Name'
      doc.description = 'Base Description'
      doc.created = 1000
      doc.archived = false
      doc.prayerFrequency = 'none'
      doc.notes = []
      doc.prayedFor = []
    })
    const baseBinary = Automerge.save(baseDoc)

    // Load base doc into local docStore
    await docStore.hydrateAutomergeDocumentBinary('ff-item-1' as ItemId, baseBinary)

    // 2. Remote makes an update on top of baseDoc (no local edits made)
    const remoteDoc = Automerge.change(Automerge.load<VaultDoc>(baseBinary), doc => {
      doc.name = 'Remote Name Update'
    })
    const remoteBinary = Automerge.save(remoteDoc)

    // 3. Hydrate remote snapshot into docStore
    const result = await docStore.hydrateAutomergeDocumentBinary('ff-item-1' as ItemId, remoteBinary)

    // 4. Since local had no unique edits, hasLocalChanges must be false
    expect(result.hasLocalChanges).toBe(false)
    expect(result.incomingHeads).toEqual(Automerge.getHeads(remoteDoc))

    const retrieved = await docStore.getAutomergeItem('ff-item-1' as ItemId)
    expect(retrieved?.name).toBe('Remote Name Update')
  })
})
