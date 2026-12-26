import type { DocStorageChecker } from '../docStore/AutomergeDocStore'
import type { DocChunkStorage } from '../LocalDocs'

/** Doc storage in memory, for specs that don't depend on how it's kept on disk */
export class MemoryDocStorage implements DocChunkStorage, DocStorageChecker {
  private readonly chunks = new Map<string, { key: string[]; data: Uint8Array }>()

  async save(key: string[], data: Uint8Array): Promise<void> {
    this.chunks.set(key.join('/'), { key, data })
  }

  async remove(key: string[]): Promise<void> {
    this.chunks.delete(key.join('/'))
  }

  async loadRange(
    prefix: string[],
    isWanted: (key: string[]) => boolean = () => true,
  ): Promise<{ key: string[]; data: Uint8Array }[]> {
    return this.list(prefix).filter(({ key }) => isWanted(key))
  }

  async removeRange(prefix: string[]): Promise<void> {
    for (const { key } of this.list(prefix)) this.chunks.delete(key.join('/'))
  }

  async has(prefix: string[]): Promise<boolean> {
    return this.list(prefix).length > 0
  }

  /** The keys of every chunk stored */
  keys(): string[] {
    return Array.from(this.chunks.keys())
  }

  private list(prefix: string[]): { key: string[]; data: Uint8Array }[] {
    return Array.from(this.chunks.values()).filter(({ key }) => prefix.every((part, index) => key[index] === part))
  }
}
