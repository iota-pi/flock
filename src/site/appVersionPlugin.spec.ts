import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stampAppVersion } from './appVersionPlugin'

const PAGE = '<head><meta name="app-version" content="" /></head>'
const BUILD = {
  'index.html': PAGE,
  'migrate/index.html': PAGE,
  '_headers': "/*\n  Content-Security-Policy: default-src 'self'; connect-src 'self'\n",
  'assets/main-abc.js': 'run()',
  'assets/main-abc.js.map': '{"sourcesContent":["run()"]}',
}

describe('stampAppVersion', () => {
  const dirs: string[] = []

  function writeBuild(files: Record<string, string> = {}): string {
    const dir = mkdtempSync(join(tmpdir(), 'flock-app-version-'))
    dirs.push(dir)
    for (const [name, contents] of Object.entries({ ...BUILD, ...files })) {
      mkdirSync(dirname(join(dir, name)), { recursive: true })
      writeFileSync(join(dir, name), contents)
    }
    return dir
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes the version into both pages', () => {
    const dir = writeBuild()
    const version = stampAppVersion(dir)
    expect(version).toMatch(/^[0-9a-f]{12}$/)
    for (const page of ['index.html', 'migrate/index.html']) {
      expect(readFileSync(join(dir, page), 'utf8')).toBe(`<head><meta name="app-version" content="${version}" /></head>`)
    }
  })

  it('gives builds with the same files the same version', () => {
    expect(stampAppVersion(writeBuild())).toBe(stampAppVersion(writeBuild()))
  })

  it('ignores source maps', () => {
    const changed = writeBuild({ 'assets/main-abc.js.map': '{"sourcesContent":["run() // now"]}' })
    expect(stampAppVersion(changed)).toBe(stampAppVersion(writeBuild()))
  })

  it.each([
    ['a script', { 'assets/main-abc.js': 'walk()' }],
    ['a new file', { 'assets/extra.js': '' }],
    ['the headers', { '_headers': `${BUILD._headers}  X-Frame-Options: DENY\n` }],
    ['the migration page', { 'migrate/index.html': `${PAGE}<body></body>` }],
  ])('changes the version when %s changes', (_name, files) => {
    expect(stampAppVersion(writeBuild(files))).not.toBe(stampAppVersion(writeBuild()))
  })

  it('refuses a page with nowhere to put the version', () => {
    expect(() => stampAppVersion(writeBuild({ 'migrate/index.html': '<head></head>' }))).toThrow('migrate/index.html')
  })
})
