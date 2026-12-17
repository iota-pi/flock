/**
 * SingleFlightGuard (TaskDeduplicator) guarantees that only one instance of an
 * asynchronous operation is in flight at any given time. Concurrent invocations
 * coalesce onto the single running promise rather than kicking off duplicate work.
 */
export class SingleFlightGuard<T = void> {
  private running: Promise<T> | null = null

  /**
   * Whether an operation is currently in flight.
   */
  get isRunning(): boolean {
    return this.running !== null
  }

  /**
   * Executes an async operation, or returns the in-flight promise if one is already running.
   *
   * @param fn The async operation to execute.
   */
  async run(fn: () => Promise<T>): Promise<T> {
    if (this.running) {
      return this.running
    }

    let promise: Promise<T>
    try {
      promise = fn()
    } catch (syncErr) {
      return Promise.reject(syncErr)
    }

    this.running = promise

    try {
      return await promise
    } finally {
      if (this.running === promise) {
        this.running = null
      }
    }
  }

  /**
   * Safely awaits any active in-flight promise.
   * Suppresses errors from the in-flight task to ensure teardowns / shutdowns do not crash.
   * Returns the resolved value if successful, or undefined if rejected or idle.
   */
  async waitForRunning(): Promise<T | undefined> {
    if (this.running) {
      try {
        return await this.running
      } catch {
        return undefined
      }
    }
    return undefined
  }

  /**
   * Resets the running state reference without aborting the underlying promise.
   * Useful when giving up the active tab, clearing accounts, or tearing down state.
   */
  clear(): void {
    this.running = null
  }
}

/**
 * KeyedSingleFlightGuard guarantees that only one instance of an asynchronous
 * operation for a given key is in flight at any given time. Concurrent invocations
 * with the same key coalesce onto the single running promise.
 */
export class KeyedSingleFlightGuard<K, T = void> {
  private running = new Map<K, Promise<T>>()

  /**
   * The active in-flight promise for the key, or undefined if idle.
   */
  getPromise(key: K): Promise<T> | undefined {
    return this.running.get(key)
  }

  /**
   * Executes an async operation for a key, or returns the in-flight promise if one is already running.
   *
   * @param key The partition key for the operation.
   * @param fn The async operation to execute.
   */
  async run(key: K, fn: () => Promise<T>): Promise<T> {
    const existing = this.running.get(key)
    if (existing) {
      return existing
    }

    let promise: Promise<T>
    try {
      promise = fn()
    } catch (syncErr) {
      return Promise.reject(syncErr)
    }

    this.running.set(key, promise)

    try {
      return await promise
    } finally {
      if (this.running.get(key) === promise) {
        this.running.delete(key)
      }
    }
  }

  /**
   * Resets running state reference(s) without aborting the underlying promises.
   * If a key is passed, clears only that key. Otherwise clears all keys.
   */
  clear(key?: K): void {
    if (key !== undefined) {
      this.running.delete(key)
    } else {
      this.running.clear()
    }
  }
}

