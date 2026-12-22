import { createLogger } from '../../utils/logger'

const log = createLogger('compressChange')

/**
 * Automerge's binary format: every chunk starts with these bytes, then a 4-byte checksum, its type, and
 * the length of its contents as an unsigned LEB128. A compressed change differs from a plain one only
 * in its type, length and contents, which are deflated: its checksum is still that of the plain change.
 */
const CHUNK_MAGIC = [0x85, 0x6f, 0x4a, 0x83]
const TYPE_OFFSET = 8
const CHANGE_TYPE = 1
const COMPRESSED_CHANGE_TYPE = 2

/** Smaller changes stay as they are: a log row costs at least one 1 KB write unit however small it is */
const MIN_COMPRESSED_BYTES = 1024

function encodeLeb128(value: number): number[] {
  const encoded: number[] = []
  let rest = value
  while (rest >= 0x80) {
    encoded.push((rest % 0x80) + 0x80)
    rest = Math.floor(rest / 0x80)
  }
  encoded.push(rest)
  return encoded
}

/** Where the chunk's contents start, after its length */
function contentsOffset(chunk: Uint8Array): number {
  let offset = TYPE_OFFSET + 1
  while (chunk[offset] >= 0x80) offset += 1
  return offset + 1
}

async function deflate(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const { readable, writable } = new CompressionStream('deflate-raw')
  const writer = writable.getWriter()
  const [compressed] = await Promise.all([
    new Response(readable).arrayBuffer(),
    writer.write(bytes),
    writer.close(),
  ])
  return new Uint8Array(compressed)
}

function isPlainChange(chunk: Uint8Array): boolean {
  return CHUNK_MAGIC.every((byte, index) => chunk[index] === byte) && chunk[TYPE_OFFSET] === CHANGE_TYPE
}

/**
 * Compresses an Automerge change as Automerge's own format allows, which `loadIncremental` reads like
 * any other change, giving the same hash. Returns the change as it is if it's small, or compressing
 * it doesn't help or fails (a browser may lack `deflate-raw`), since it can always be sent that way.
 */
export async function compressChange(change: Uint8Array): Promise<Uint8Array> {
  if (change.byteLength < MIN_COMPRESSED_BYTES || !isPlainChange(change)) return change
  try {
    const contents = await deflate(change.slice(contentsOffset(change)))
    const length = encodeLeb128(contents.byteLength)
    const size = TYPE_OFFSET + 1 + length.length + contents.byteLength
    if (size >= change.byteLength) return change

    const compressed = new Uint8Array(size)
    compressed.set(change.subarray(0, TYPE_OFFSET))
    compressed[TYPE_OFFSET] = COMPRESSED_CHANGE_TYPE
    compressed.set(length, TYPE_OFFSET + 1)
    compressed.set(contents, TYPE_OFFSET + 1 + length.length)
    return compressed
  } catch (error) {
    log.warn('Failed to compress a change; sending it uncompressed', error)
    return change
  }
}
