import {
  getBlankPerson,
  getBlankGroup,
  getBlankItem,
  convertItem,
  isValid,
} from './items'
import type { GroupItem } from 'src/shared/schemas/items'
import type { ItemId } from '@vault/shared'

describe('items helpers', () => {
  it('creates blank person with defaults', () => {
    const p = getBlankPerson()
    expect(p.type).toBe('person')
    expect(p.prayerFrequency).toBe('none')
    expect(p.prayedFor).toBeDefined()
    expect(Array.isArray(p.prayedFor)).toBe(true)
    expect(p.isNew).toBe(true)
  })

  it('creates blank group with member defaults', () => {
    const g = getBlankGroup()
    expect(g.type).toBe('group')
    expect(Array.isArray(g.members)).toBe(true)
    expect(g.memberPrayerFrequency).toBe('none')
    expect(g.memberPrayerTarget).toBe('one')
  })

  it('getBlankItem returns correct type', () => {
    const p = getBlankItem('person')
    expect(p.type).toBe('person')
    const g = getBlankItem('group')
    expect(g.type).toBe('group')
    const t = getBlankItem('topic')
    expect(t.type).toBe('topic')
  })

  it('convertItem changes type and preserves id', () => {
    const person = getBlankPerson('person-1' as ItemId, false)
    person.name = 'Alice'
    const group = convertItem(person, 'group') as GroupItem
    expect(group.type).toBe('group')
    expect(group.id).toBe(person.id)
    expect(Array.isArray(group.members)).toBe(true)
  })

  it('convertItem explicitly sets group properties to undefined when converting group to topic/person', () => {
    const group = getBlankGroup('group-1' as ItemId, false)
    group.name = 'Bible Study'
    group.members = ['person-1' as ItemId]
    group.memberPrayerFrequency = 'weekly'
    group.memberPrayerTarget = 'all'

    const topic = convertItem(group, 'topic')
    expect(topic.type).toBe('topic')
    expect(topic.name).toBe('Bible Study')
    expect(topic.members).toBeUndefined()
    expect((topic as any).memberPrayerFrequency).toBeUndefined()
    expect((topic as any).memberPrayerTarget).toBeUndefined()

    const person = convertItem(group, 'person')
    expect(person.type).toBe('person')
    expect(person.members).toBeUndefined()
    expect((person as any).memberPrayerFrequency).toBeUndefined()
  })

  it('isValid checks name presence', () => {
    const p = getBlankPerson()
    expect(isValid(p)).toBe(false)
    p.name = 'Bob'
    expect(isValid(p)).toBe(true)
  })
})
