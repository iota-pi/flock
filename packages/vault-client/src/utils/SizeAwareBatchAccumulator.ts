import { MAX_ITEM_SIZE_BYTES } from '@vault/shared'

export interface SizeAwareBatchAccumulatorOptions {
  maxBatchBytes?: number
}

/** Most snapshots the server takes in one `putSnapshots` request */
export const MAX_BATCH_COUNT = 25
export const DEFAULT_MAX_BATCH_BYTES = MAX_ITEM_SIZE_BYTES

export class SizeAwareBatchAccumulator<T> {
  private currentBatch: T[] = []
  private currentBatchBytes = 0
  public readonly maxBatchBytes: number

  constructor(options: SizeAwareBatchAccumulatorOptions = {}) {
    this.maxBatchBytes = options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES
  }

  get items(): readonly T[] {
    return this.currentBatch
  }

  get size(): number {
    return this.currentBatch.length
  }

  get isEmpty(): boolean {
    return this.currentBatch.length === 0
  }

  wouldExceed(size: number): boolean {
    const wouldExceedCount = this.currentBatch.length >= MAX_BATCH_COUNT
    const wouldExceedBytes = this.currentBatchBytes + Math.max(0, size) > this.maxBatchBytes
    return wouldExceedCount || wouldExceedBytes
  }

  push(item: T, size: number): void {
    this.currentBatch.push(item)
    this.currentBatchBytes += Math.max(0, size)
  }

  drain(): T[] {
    const batch = this.currentBatch
    this.currentBatch = []
    this.currentBatchBytes = 0
    return batch
  }

  clear(): void {
    this.currentBatch = []
    this.currentBatchBytes = 0
  }
}
