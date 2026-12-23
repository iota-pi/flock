import { getAppRelease, getAppVersion } from './appVersion'

function setVersionTag(content: string): void {
  const meta = document.createElement('meta')
  meta.name = 'app-version'
  meta.content = content
  document.head.append(meta)
}

describe('app version', () => {
  afterEach(() => {
    document.querySelector('meta[name="app-version"]')?.remove()
  })

  it('reads the version the build put in the page', () => {
    setVersionTag('9c7ae1fc0123')
    expect(getAppRelease()).toBe('9c7ae1fc0123')
    expect(getAppVersion()).toBe('9c7ae1fc0123')
  })

  it('names a page that was not built', () => {
    expect(getAppRelease()).toBeUndefined()
    expect(getAppVersion()).toBe('development')

    setVersionTag('')
    expect(getAppRelease()).toBeUndefined()
    expect(getAppVersion()).toBe('development')
  })
})
