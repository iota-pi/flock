import { createRequire } from 'node:module'
import type {} from 'localforage'

const nodeRequire = createRequire(import.meta.url)

/** A new copy of localforage, as in a new worker. It keeps the `indexedDB` it finds when it loads. */
export function loadLocalForage(): LocalForage {
  const path = nodeRequire.resolve('localforage')
  delete nodeRequire.cache[path]
  const loaded = nodeRequire(path) as LocalForage
  delete nodeRequire.cache[path]
  return loaded
}
