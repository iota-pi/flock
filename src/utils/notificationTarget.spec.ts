import { canShowReminderInApp, getNotificationTarget } from './notificationTarget'

const origin = 'https://flock.example'

describe('getNotificationTarget', () => {
  it('keeps paths on this origin', () => {
    expect(getNotificationTarget('/', origin)).toBe('/')
    expect(getNotificationTarget('/people?id=1#notes', origin)).toBe('/people?id=1#notes')
  })

  it('opens the home page for anything else', () => {
    expect(getNotificationTarget(undefined, origin)).toBe('/')
    expect(getNotificationTarget(42, origin)).toBe('/')
    expect(getNotificationTarget('', origin)).toBe('/')
    expect(getNotificationTarget('https://elsewhere.example/login', origin)).toBe('/')
    expect(getNotificationTarget('https://flock.example/people', origin)).toBe('/')
    expect(getNotificationTarget('//elsewhere.example/login', origin)).toBe('/')
    expect(getNotificationTarget('/\\elsewhere.example/login', origin)).toBe('/')
    expect(getNotificationTarget('javascript:alert(1)', origin)).toBe('/')
    expect(getNotificationTarget('people', origin)).toBe('/')
  })

  it('never opens the migration app', () => {
    expect(getNotificationTarget('/migrate/', origin)).toBe('/')
    expect(getNotificationTarget('/migrate', origin)).toBe('/')
    expect(getNotificationTarget('/migrated-notes', origin)).toBe('/migrated-notes')
  })
})

describe('canShowReminderInApp', () => {
  const client = { url: `${origin}/people`, focused: true, visibilityState: 'visible' } as const

  it('is true for a visible, focused window of the app', () => {
    expect(canShowReminderInApp(client)).toBe(true)
    expect(canShowReminderInApp({ ...client, focused: false })).toBe(false)
    expect(canShowReminderInApp({ ...client, visibilityState: 'hidden' })).toBe(false)
  })

  it('is false for the migration app', () => {
    expect(canShowReminderInApp({ ...client, url: `${origin}/migrate/?from=1` })).toBe(false)
    expect(canShowReminderInApp({ ...client, url: `${origin}/migrate` })).toBe(false)
  })
})
