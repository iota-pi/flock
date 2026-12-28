import { concatenate } from './concatenate'

describe('concatenate', () => {
  it('joins the parts in order, copying only what each views of its buffer', () => {
    const view = new Uint8Array([9, 3, 4, 9]).subarray(1, 3)
    expect(concatenate([new Uint8Array([1, 2]), new Uint8Array(), view])).toEqual(new Uint8Array([1, 2, 3, 4]))
  })

  it('returns an empty array for no parts', () => {
    expect(concatenate([])).toEqual(new Uint8Array())
  })
})
