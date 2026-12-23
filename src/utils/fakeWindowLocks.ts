export interface FakeWindowLocks {
  manager: Pick<LockManager, 'request' | 'query'>
  /** Holds a lock as another window would, until the returned function is called */
  hold: (name: string, clientId: string) => () => void
  /** Puts back what was in `navigator.locks` */
  restore: () => void
}

/** For tests: puts a `navigator.locks` in place that grants every request, and lists who holds what */
export function installFakeWindowLocks(): FakeWindowLocks {
  const held = new Set<LockInfo>()
  const hold = (name: string, clientId: string) => {
    const info: LockInfo = { name, clientId, mode: 'shared' }
    held.add(info)
    return () => { held.delete(info) }
  }
  const manager = {
    request: async (name: string, _options: LockOptions, callback: (lock: Lock) => unknown) => {
      const release = hold(name, 'this-window')
      try {
        return await callback({ name, mode: 'shared' })
      } finally {
        release()
      }
    },
    query: async () => ({ held: [...held], pending: [] }),
  } as unknown as FakeWindowLocks['manager']
  const original = Object.getOwnPropertyDescriptor(navigator, 'locks')
  Object.defineProperty(navigator, 'locks', { value: manager, configurable: true, writable: true })
  return {
    manager,
    hold,
    restore: () => {
      if (original) {
        Object.defineProperty(navigator, 'locks', original)
      } else {
        delete (navigator as { locks?: LockManager }).locks
      }
    },
  }
}
