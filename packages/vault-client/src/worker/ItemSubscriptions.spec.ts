import type { ItemId } from '@vault/shared'
import type { StoredDoc } from './docStore'
import { ItemSubscriptions } from './ItemSubscriptions'
import type { LocalDocHandle, LocalDocs } from './LocalDocs'
import { toDocumentIdFromItemId } from './utils/automerge'

const id = (value: string) => value as ItemId

describe('ItemSubscriptions', () => {
  const doc: StoredDoc = { title: 'stored' }

  function setup() {
    const handle = { doc: () => doc } as LocalDocHandle
    const find = vi.fn<LocalDocs['find']>().mockResolvedValue(handle)
    const get = vi.fn<LocalDocs['get']>()
    const onChange = vi.fn<(itemId: ItemId, doc: StoredDoc) => void>()
    const subscriptions = new ItemSubscriptions(() => ({ find, get }), onChange)
    return { subscriptions, find, get, onChange, handle }
  }

  it('passes on an item\'s doc once when it is subscribed to, and then on every change', async () => {
    const { subscriptions, find, onChange } = setup()

    subscriptions.subscribe([id('a'), id('a')])
    subscriptions.subscribe([id('a')])
    await vi.waitFor(() => expect(onChange).toHaveBeenCalled())
    expect(find).toHaveBeenCalledExactlyOnceWith(toDocumentIdFromItemId(id('a')))
    expect(onChange.mock.calls).toEqual([['a', doc]])

    const changed = { title: 'changed' }
    subscriptions.handleChange(id('a'), changed)
    expect(onChange).toHaveBeenCalledTimes(2)
    expect(onChange).toHaveBeenLastCalledWith('a', changed)
  })

  it('ignores changes to items that are not, or no longer, subscribed to', async () => {
    const { subscriptions, onChange } = setup()
    subscriptions.subscribe([id('a'), id('b'), id('c')])
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(3))
    onChange.mockClear()
    const changed = () => {
      onChange.mockClear()
      for (const itemId of ['a', 'b', 'c', 'other']) subscriptions.handleChange(id(itemId), doc)
      return onChange.mock.calls.map(([itemId]) => itemId)
    }

    expect(changed()).toEqual(['a', 'b', 'c'])
    subscriptions.unsubscribe(id('a'))
    expect(subscriptions.has(id('a'))).toBe(false)
    expect(changed()).toEqual(['b', 'c'])
    subscriptions.update([id('c')])
    expect(changed()).toEqual(['c'])
    subscriptions.clear()
    expect(changed()).toEqual([])
  })

  it('passes on nothing for a doc found after the item was unsubscribed', async () => {
    const { subscriptions, find, onChange } = setup()
    subscriptions.subscribe([id('a')])
    subscriptions.unsubscribe(id('a'))

    await find.mock.results[0].value
    await Promise.resolve()

    expect(onChange).not.toHaveBeenCalled()
  })

  it('subscribes again after finding the doc failed', async () => {
    const { subscriptions, find, onChange } = setup()
    find.mockRejectedValueOnce(new Error('Document unavailable'))

    subscriptions.subscribe([id('a')])
    await vi.waitFor(() => expect(subscriptions.has(id('a'))).toBe(false))

    subscriptions.subscribe([id('a')])
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
  })

  it('stays subscribed to an item whose doc arrived while finding it failed', async () => {
    const { subscriptions, find, get, onChange, handle } = setup()
    const found = Promise.withResolvers<LocalDocHandle>()
    find.mockReturnValueOnce(found.promise)
    subscriptions.subscribe([id('a')])

    get.mockReturnValue(handle)
    subscriptions.handleChange(id('a'), doc)
    found.reject(new Error('Document unavailable'))
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(subscriptions.has(id('a'))).toBe(true)
  })

  it('stays subscribed when onChange throws, without failing the edit', async () => {
    const { subscriptions, onChange } = setup()
    onChange.mockImplementation(() => {
      throw new Error('decode failed')
    })

    subscriptions.subscribe([id('a')])
    await vi.waitFor(() => expect(onChange).toHaveBeenCalled())

    expect(() => subscriptions.handleChange(id('a'), doc)).not.toThrow()
    expect(onChange).toHaveBeenCalledTimes(2)
  })
})
