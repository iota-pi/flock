import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

export type Build = {
  /** What the page's app-version tag says */
  version: string,
  /** The file that only this version has, as a URL path */
  ownFile: string,
  /** Every file of the build, by URL path */
  files: Map<string, Buffer>,
}

function replaceOnce(text: string, pattern: RegExp, replacement: string): string {
  const matches = text.match(new RegExp(pattern, 'g'))?.length ?? 0
  if (matches !== 1) {
    throw new Error(`Expected one match for ${pattern} in the build, but found ${matches}. Has the build's output changed?`)
  }
  // A function, so that `$` in the replacement means nothing
  return text.replace(pattern, () => replacement)
}

/** Reads the production build in `dir` (from `vite build`), leaving out source maps, as the deploy does */
export function readBuild(dir: string): Map<string, Buffer> {
  const names = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.name.endsWith('.map'))
    .map(entry => join(entry.parentPath, entry.name))
  return new Map(names.map(name => [`/${relative(dir, name).replaceAll('\\', '/')}`, readFileSync(name)]))
}

/**
 * Makes a new version of the app out of a finished build, which is much quicker than building again. It
 * changes what a real change to the client would: the page has a new version and loads a script that no
 * other version has, and the service worker's precache list names that script and the page's new
 * revision. So the browser sees a new service worker, which has a new file to fetch as it installs.
 */
export function makeVersion(base: Map<string, Buffer>, name: string): Build {
  const read = (path: string) => {
    const contents = base.get(path)
    if (!contents) throw new Error(`The build has no ${path}`)
    return contents.toString('utf8')
  }
  const version = `version-${name}`
  const ownFile = `/assets/only-in-${name}.js`

  let page = replaceOnce(
    read('/index.html'),
    /<meta name="app-version" content="[0-9a-f]{12}" \/>/,
    `<meta name="app-version" content="${version}" />`,
  )
  page = replaceOnce(page, /<\/head>/, `<script type="module" crossorigin src="${ownFile}"></script></head>`)

  const revision = createHash('md5').update(page).digest('hex')
  const serviceWorker = replaceOnce(
    read('/service-worker.js'),
    /\{"revision":"[0-9a-f]{32}","url":"index\.html"\}/,
    `{"revision":"${revision}","url":"index.html"},{"revision":null,"url":"${ownFile.slice(1)}"}`,
  )

  const files = new Map(base)
  files.set('/index.html', Buffer.from(page))
  files.set('/service-worker.js', Buffer.from(serviceWorker))
  files.set(ownFile, Buffer.from(`document.documentElement.dataset.loadedVersion = '${version}'\n`))
  return { version, ownFile, files }
}
