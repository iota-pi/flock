import { AES_GCM_TAG_BYTES } from '@vault/shared'

/** The length of `size` bytes once encrypted, as base64 */
export function encryptedLength(size: number): number {
  return Math.ceil((size + AES_GCM_TAG_BYTES) / 3) * 4
}
