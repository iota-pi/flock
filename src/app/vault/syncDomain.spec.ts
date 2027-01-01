import { flockItemCodec, flockSyncDomain, flockSyncHooks } from './syncDomain'
import { getBlankGroup, getBlankPerson, type Item } from '../../state/items'
import type { ErrorItem } from '../../shared/schemas/items'
import type { ItemId } from '@vault/shared'

describe('flockItemCodec', () => {
  it('decodes a valid item', () => {
    const person = getBlankPerson('person-1' as ItemId, false)
    const decoded = flockItemCodec.decode(person.id, { ...person, name: 'Alice' }) as Item

    expect(decoded.type).toBe('person')
    expect(decoded.name).toBe('Alice')
    expect(flockItemCodec.isCorrupt(decoded)).toBe(false)
  })

  it('drops isNew from stored documents', () => {
    const person = getBlankPerson('person-1' as ItemId, true)
    const decoded = flockItemCodec.decode(person.id, person) as Item

    expect(decoded.isNew).toBeUndefined()
  })

  it('self-heals a topic containing leftover group fields', () => {
    const rawSnapshot = {
      id: 'converted-topic-1',
      type: 'topic',
      name: 'Global Topic',
      description: 'Formerly a group',
      created: 10000,
      archived: false,
      prayerFrequency: 'none',
      notes: [],
      prayedFor: [],
      members: ['member-1'],
      memberPrayerFrequency: 'daily',
      memberPrayerTarget: 'all',
    }

    const normalized = flockItemCodec.decode('converted-topic-1' as ItemId, rawSnapshot) as Item
    expect(normalized.type).toBe('topic')
    expect(normalized.name).toBe('Global Topic')
    expect((normalized as Record<string, unknown>).members).toBeUndefined()
    expect((normalized as Record<string, unknown>).memberPrayerFrequency).toBeUndefined()
    expect((normalized as Record<string, unknown>).memberPrayerTarget).toBeUndefined()
  })

  it('removes duplicate group members, keeping the first occurrence of each', () => {
    const group = { ...getBlankGroup('group-1' as ItemId, false), members: ['b', 'a', 'b', 'c', 'a'] as ItemId[] }
    const decoded = flockItemCodec.decode(group.id, group) as Item

    expect((decoded as Record<string, unknown>).members).toEqual(['b', 'a', 'c'])
  })

  it('drops an invalid follow-up without losing any notes', () => {
    const note = { id: 'n1', text: 'Surgery', archived: false, time: 1 }
    const plain = { ...note, id: 'n2' }
    const person = {
      ...getBlankPerson('person-1' as ItemId, false),
      notes: [{ ...note, followUpDate: '2027-02-31', followUpDone: 'yes' }, plain],
    }
    const decoded = flockItemCodec.decode(person.id, person) as Item

    expect(decoded.notes).toEqual([note, plain])
    // Automerge refuses undefined values, so a note without a follow-up mustn't gain the keys
    expect(Object.keys(decoded.notes[1])).toEqual(Object.keys(plain))
  })

  it('keeps occasions of a kind this version does not know', () => {
    const occasions = [{ id: 'o1', kind: 'graduation', date: '2020-12-01', repeats: 'monthly', extra: 1 }]
    const person = { ...getBlankPerson('person-1' as ItemId, false), occasions }

    expect((flockItemCodec.decode(person.id, person) as Item).occasions).toEqual(occasions)
  })

  it('accepts an item without occasions, without adding the key', () => {
    const { occasions: _occasions, ...person } = getBlankPerson('person-1' as ItemId, false)
    const decoded = flockItemCodec.decode(person.id, person) as Item

    expect(flockItemCodec.isCorrupt(decoded)).toBe(false)
    expect(decoded).not.toHaveProperty('occasions')
  })

  it('turns an unparseable document into a corrupt error item that keeps the raw snapshot', () => {
    const raw = { id: 'bad-1', type: 'group', name: 42 }
    const decoded = flockItemCodec.decode('bad-1' as ItemId, raw) as ErrorItem

    expect(decoded.type).toBe('error')
    expect(decoded.originalType).toBe('group')
    expect(decoded.rawSnapshot).toEqual(raw)
    expect(flockItemCodec.isCorrupt(decoded)).toBe(true)
  })
})

describe('flockSyncHooks', () => {
  it('repoints group members from the old id to the new id', () => {
    const group = { ...getBlankGroup('group-1' as ItemId, false), members: ['old' as ItemId, 'other' as ItemId] }

    expect(flockSyncHooks.remapReferences!(group, 'old' as ItemId, 'new' as ItemId)).toEqual({
      members: ['new', 'other'],
    })
  })

  it('does not duplicate a member when the group already contains the new id', () => {
    const group = {
      ...getBlankGroup('group-1' as ItemId, false),
      members: ['old' as ItemId, 'new' as ItemId, 'other' as ItemId],
    }

    expect(flockSyncHooks.remapReferences!(group, 'old' as ItemId, 'new' as ItemId)).toEqual({
      members: ['new', 'other'],
    })
  })

  it('leaves items that do not reference the old id alone', () => {
    const group = { ...getBlankGroup('group-1' as ItemId, false), members: ['other' as ItemId] }
    const person = getBlankPerson('person-1' as ItemId, false)

    expect(flockSyncHooks.remapReferences!(group, 'old' as ItemId, 'new' as ItemId)).toBeNull()
    expect(flockSyncHooks.remapReferences!(person, 'old' as ItemId, 'new' as ItemId)).toBeNull()
  })

  it('resets the creation time of recreated items', () => {
    const person = { ...getBlankPerson('person-1' as ItemId, false), created: 1 }

    const recreated = flockSyncHooks.prepareRecreatedDoc!(person) as Item

    expect(recreated.created).toBeGreaterThan(1)
    expect(recreated.id).toBe('person-1')
  })
})

describe('flockSyncDomain', () => {
  it('merges only long free text, so names and enums stay whole', () => {
    expect(flockSyncDomain.mergedTextFields).toEqual(['description', 'text'])
  })
})
