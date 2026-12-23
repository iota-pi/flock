import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname } from 'node:path'
import { withConnectSources } from '../../src/deployments'
import { handleSiteRequest } from '../../src/site/router'
import type { Build } from './builds'

const CONTENT_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
}

type HeaderRule = { path: string, headers: [name: string, value: string][] }

/**
 * Reads public/_headers. The app may only connect to this site, and nothing is reported, so that a test
 * never reaches production or its Sentry project.
 */
function parseHeaders(file: string): HeaderRule[] {
  const rules: HeaderRule[] = []
  for (const line of withConnectSources(file, { environment: 'test', vaultEndpoint: 'http://localhost' }).split(/\r?\n/)) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    if (!/^\s/.test(line)) {
      rules.push({ path: line.trim(), headers: [] })
      continue
    }
    const [, name, value] = line.trim().match(/^([\w-]+):\s*(.*)$/) ?? []
    if (!name) throw new Error(`Can't read this line of _headers: ${line}`)
    if (name === 'Reporting-Endpoints') continue
    rules.at(-1)?.headers.push([name, value.replace(/;\s*report-(uri|to)\s[^;]*/g, '')])
  }
  return rules
}

function matchesRule(rule: HeaderRule, path: string): boolean {
  return rule.path.endsWith('*') ? path.startsWith(rule.path.slice(0, -1)) : path === rule.path
}

/** Answers for a build's files as Cloudflare does: unknown paths get the app shell with status 200 */
function fetchAsset(build: Build, missing: ReadonlySet<string>, request: Request): Response {
  const { pathname } = new URL(request.url)
  const headers = new Headers({ 'Cache-Control': 'public, max-age=0, must-revalidate' })
  for (const rule of parseHeaders(build.files.get('/_headers')!.toString('utf8'))) {
    if (!matchesRule(rule, pathname)) continue
    for (const [name, value] of rule.headers) headers.set(name, value)
  }
  if (pathname.endsWith('/index.html')) {
    headers.set('Location', pathname.slice(0, -'index.html'.length))
    return new Response(null, { status: 307, headers })
  }

  let path = pathname.endsWith('/') ? `${pathname}index.html` : pathname
  if (!build.files.has(path) || missing.has(path)) path = '/index.html'
  headers.set('Content-Type', CONTENT_TYPES[extname(path)] ?? 'application/octet-stream')
  return new Response(new Uint8Array(build.files.get(path)!), { headers })
}

export type SiteServer = {
  url: string,
  /** Replaces the site's files with this version's, apart from any `missing` ones, as a deploy does */
  deploy: (build: Build, options?: { missing?: string[] }) => void,
  /** Paths that were asked for and not found since the last deploy */
  notFound: () => string[],
  close: () => Promise<void>,
}

/** Serves one version at a time, through the same Worker code as the real site (src/site/router.ts) */
export async function startSiteServer(initial: Build): Promise<SiteServer> {
  let build = initial
  let missing: ReadonlySet<string> = new Set()
  let notFound: string[] = []

  const server = createServer((req, res) => {
    const url = new URL(req.url!, `http://${req.headers.host}`)
    const assets = { fetch: async (request: Request) => fetchAsset(build, missing, request) }
    void handleSiteRequest(new Request(url, { method: req.method }), { ASSETS: assets }).then(async response => {
      if (response.status === 404) notFound.push(url.pathname)
      res.writeHead(response.status, Object.fromEntries(response.headers))
      res.end(req.method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()))
    }).catch(error => {
      console.error(error)
      res.writeHead(500).end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    // Any free port, on this machine only
    server.listen(0, 'localhost', resolve)
  })

  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    deploy(next, options = {}) {
      build = next
      missing = new Set(options.missing)
      notFound = []
    },
    notFound: () => notFound,
    close: () => new Promise((resolve, reject) => {
      server.close(error => { if (error) reject(error); else resolve() })
      server.closeAllConnections()
    }),
  }
}
