import * as appVersion from './appVersion'
import { recordUpdate, takeUpdateNotice } from './updateNotice'
import { spyOnExports } from '../utils/testUtils'

describe('update notice', () => {
  let release: string | undefined

  beforeEach(() => {
    release = 'old'
    spyOnExports(appVersion, { getAppRelease: () => release })
    sessionStorage.clear()
  })

  afterEach(() => {
    sessionStorage.clear()
  })

  it('is given once, after the version has changed', () => {
    recordUpdate('forced')
    release = 'new'
    expect(takeUpdateNotice()).toBe('forced')
    expect(takeUpdateNotice()).toBeNull()
  })

  it('is not given if the reload brought back the same version, nor later', () => {
    recordUpdate('updated')
    expect(takeUpdateNotice()).toBeNull()
    release = 'new'
    expect(takeUpdateNotice()).toBeNull()
  })

  it('is not given on a first visit, or without versions to compare', () => {
    expect(takeUpdateNotice()).toBeNull()
    release = undefined
    recordUpdate('updated')
    release = 'new'
    expect(takeUpdateNotice()).toBeNull()
  })

  it('does without session storage', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Denied') })
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Denied') })
    expect(() => recordUpdate('updated')).not.toThrow()
    expect(takeUpdateNotice()).toBeNull()
  })
})
