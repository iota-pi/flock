import { IDBObjectStore } from 'fake-indexeddb'

/**
 * Stops a device's writes reaching its local storage, as they stop when its tab dies. Every per-account
 * IndexedDB database's name has the account ID appended, so a write belongs to a fenced device when its
 * database name contains that device's account ID. Device names must not
 * contain one another.
 */
const fenced = new Set<string>()

function isFenced(databaseName: string): boolean {
  for (const accountId of fenced) {
    if (databaseName.includes(accountId)) return true
  }
  return false
}

const WRITE_METHODS = ['put', 'add', 'delete', 'clear'] as const

/** Installs the fence on the realm's fake IndexedDB */
export function installCrashFence(): void {
  fenced.clear()
  const proto = IDBObjectStore.prototype as unknown as Record<string, (...args: unknown[]) => unknown>
  for (const method of WRITE_METHODS) {
    // Installed once per test: `restoreMocks` takes the spies off between tests
    if (vi.isMockFunction(proto[method])) continue
    const original = proto[method]
    vi.spyOn(proto, method).mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
      if (isFenced(this.transaction.db.name)) {
        throw new DOMException('The device crashed', 'AbortError')
      }
      return original.apply(this, args)
    })
  }
}

/** From now on, the device's writes are lost */
export function fence(accountId: string): void {
  if (!vi.isMockFunction(IDBObjectStore.prototype.put)) throw new Error('installCrashFence first')
  fenced.add(accountId)
}

/** The device's storage is as it was when it was fenced, and takes writes again */
export function unfence(accountId: string): void {
  fenced.delete(accountId)
}
