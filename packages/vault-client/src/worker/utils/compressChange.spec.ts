import * as Automerge from '@automerge/automerge/slim'
import { compressChange } from './compressChange'

type Doc = Record<string, unknown>

function fromBase64(encoded: string): Uint8Array {
  return Uint8Array.from(atob(encoded), char => char.charCodeAt(0))
}

/** Text that deflates to a little over half its length */
function hexText(length: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), byte => (byte % 16).toString(16)).join('')
}

/** A doc, and the one change that sets `value` on it */
function changeSetting(value: unknown) {
  const base = Automerge.from<Doc>({ title: 'first' })
  const doc = Automerge.change(base, draft => { draft.value = value })
  const [change] = Automerge.getChangesSince(doc, Automerge.getHeads(base))
  return { base, doc, change }
}

describe('compressChange', () => {
  // Compressed lengths that take two and three bytes to encode
  it.each([
    [2, hexText(5_000)],
    [3, hexText(40_000)],
  ])('makes a change smaller, which Automerge reads as the same change (%i-byte length)', async (lengthBytes, value) => {
    const { base, doc, change } = changeSetting(value)

    const compressed = await compressChange(change)

    expect(compressed.byteLength).toBeLessThan(change.byteLength * 0.7)
    // After the 9-byte header, every byte of the length but its last has its top bit set
    expect(compressed.subarray(9).findIndex(byte => byte < 0x80) + 1).toBe(lengthBytes)
    const loaded = Automerge.loadIncremental(Automerge.load<Doc>(Automerge.save(base)), compressed)
    expect(loaded).toEqual(doc)
    expect(Automerge.getHeads(loaded)).toEqual(Automerge.getHeads(doc))
  })

  it('leaves a small change, one that doesn\'t compress and bytes that aren\'t a change as they are', async () => {
    const small = changeSetting('a'.repeat(100)).change
    const random = changeSetting(crypto.getRandomValues(new Uint8Array(4096))).change
    const other = new Uint8Array(4096)

    expect(await compressChange(small)).toBe(small)
    expect(await compressChange(random)).toBe(random)
    expect(await compressChange(other)).toBe(other)
  })

  it('leaves a compressed change as it is', async () => {
    const compressed = await compressChange(changeSetting('text '.repeat(4000)).change)

    expect(await compressChange(compressed)).toBe(compressed)
  })

  it('returns the change as it is when the browser can\'t deflate', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal('CompressionStream', class { constructor() { throw new TypeError('Unsupported format') } })
    const { change } = changeSetting('text '.repeat(4000))

    expect(await compressChange(change)).toBe(change)
  })

  // Rows like this one are in accounts' logs, so an Automerge upgrade mustn't stop reading them
  it('writes changes that a later Automerge must still load', () => {
    const base = 'hW9Kg/InQn0AhAIBEKqqqqqqqqqqqqqqqqqqqqoBAYVzO28ZFUEOVNiJZGFaf/R9D8+8KRJn1zuZkmZyjAcHAQIDAhMEIwJAA0MCVgIMAQUCBxEJEw0VECEDIwo0A0IFVgVfR4ABAwIAAgF+BokOAgB+AAF/AAIHAAKNDgAAAgUBiA4HAAMEAAABhw4AAAJ+AAIDAX57CIYOAX4Fbm90ZXMFdGl0bGUAjQ6PDgB+B3oFAX8Chw4BAo0OAgSNDgECAI0OFkvLLCouCclIVSgszUzOVkgqyi/PU0jLr1DIKs0tKFbIL0stUijJSFXISayqVEjJT9dTGFU8GhqjaWM0p4wWBaMFY8XwqiYAjw4AAQ=='
    const compressedChange = 'hW9KgwGFczsCrAFjnLTcLXLiou+68mHSe4Jiys8pnEti2XsgZ6Vxy1evRcrzLAVWoQEmdgYGBi5GViZWQVZhDlEuE2Yn1jDW8A6+AmYGxg4+BhDBzsDUDmLVMXC08THWs+bll6QWM3TwMXbw1bN08DHWM3TwiYVkpCoUlmYmZyskFeWX5ymk5VcoZJXmFhQr5JelFimUZKQq5CRWVSqk5KfrKYwqHlU8qnhU8ajiUcXDTHEnHwMA'

    const loaded = Automerge.loadIncremental(Automerge.load<Doc>(fromBase64(base)), fromBase64(compressedChange))

    expect(loaded).toEqual({ title: 'first', notes: 'The quick brown fox jumps over the lazy dog. '.repeat(40) })
    expect(Automerge.getHeads(loaded)).toEqual(['0185733b6f1915410e54d88964615a7ff47d0fcfbc291267d73b999266728c07'])
  })
})
