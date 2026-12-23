import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { Plugin } from 'vite'
import { DEPLOYMENTS, withConnectSources } from '../deployments'

/** The pages that carry the version, each with an empty tag for it */
const PAGES = ['index.html', 'migrate/index.html']
const EMPTY_VERSION_TAG = '<meta name="app-version" content="" />'

/**
 * Works out the version of the build in `dir` from its files, writes it into the pages and returns it.
 *
 * It comes from the contents rather than the commit so that merges which don't change the client (to
 * the server or the docs, say) build exactly the same files. Then browsers find no new service worker,
 * and users get no update.
 *
 * The service worker isn't built yet, as it lists the finished pages, so a change to only its own code
 * reaches users without a new version.
 */
export function stampAppVersion(dir: string): string {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => relative(dir, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    // Source maps also hold comments and types, which don't change what runs
    .filter(name => !name.endsWith('.map'))
    .sort()

  const hash = createHash('sha256')
  const add = (name: string, contents: string | Buffer) => {
    hash.update(`${name}\0${Buffer.byteLength(contents)}\0`).update(contents)
  }
  for (const name of files) {
    add(name, readFileSync(join(dir, name)))
  }
  // Installed apps use the headers their service worker cached with the page, so new headers only reach
  // them if the page changes too. The deploy sets each site's connect-src (sst.config.ts).
  const headers = readFileSync(join(dir, '_headers'), 'utf8')
  for (const [domain, deployment] of Object.entries(DEPLOYMENTS)) {
    add(`_headers for ${domain}`, withConnectSources(headers, deployment!))
  }
  const version = hash.digest('hex').slice(0, 12)

  for (const page of PAGES) {
    const path = join(dir, page)
    const html = readFileSync(path, 'utf8')
    if (!html.includes(EMPTY_VERSION_TAG)) {
      throw new Error(`${page} has no empty app-version tag to fill in`)
    }
    writeFileSync(path, html.replace(EMPTY_VERSION_TAG, `<meta name="app-version" content="${version}" />`))
  }
  return version
}

/** Runs once the files are written, and before vite-plugin-pwa lists them for the service worker */
export function appVersionPlugin(): Plugin {
  let outDir = ''
  return {
    name: 'flock:app-version',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    writeBundle() {
      this.info(`App version: ${stampAppVersion(outDir)}`)
    },
  }
}
