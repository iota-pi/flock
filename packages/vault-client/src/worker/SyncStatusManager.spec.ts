import { SyncStatusManager } from './SyncStatusManager'
import { ClientEventHub } from './SyncEventHub'
import { SyncSessionState } from './SyncSessionState'

describe('SyncStatusManager', () => {
  let clientEventHub: ClientEventHub
  let statusManager: SyncStatusManager
  let session: SyncSessionState

  /** Changes the session's online state and tells the manager, as the worker does */
  function setOnline(isOnline: boolean): void {
    session.setOnline(isOnline)
    statusManager.onOnlineStateChange()
  }
  let emittedStatuses: string[]

  /** Reports the first status, as loading the session does, and forgets it */
  function startSession(): void {
    statusManager.setDegradedPull(false)
    emittedStatuses = []
  }

  beforeEach(() => {
    clientEventHub = new ClientEventHub()
    emittedStatuses = []
    clientEventHub.subscribe(event => {
      if (event.type === 'statusChange') {
        emittedStatuses.push(event.status)
      }
    })
    session = new SyncSessionState()
    statusManager = new SyncStatusManager(clientEventHub, session)
  })

  it('starts offline, and reports its first status at the first update', () => {
    expect(statusManager['status']).toBe('offline')

    statusManager.setDegradedPull(false)

    expect(emittedStatuses).toEqual(['idle'])
  })

  it('handles online and offline transitions', () => {
    startSession()

    setOnline(false)
    expect(statusManager['status']).toBe('offline')
    expect(emittedStatuses).toEqual(['offline'])

    setOnline(true)
    expect(statusManager['status']).toBe('idle')
    expect(emittedStatuses).toEqual(['offline', 'idle'])
  })

  it('tracks in-flight requests and sets status to syncing', () => {
    startSession()

    statusManager.startRequest()
    expect(statusManager['status']).toBe('syncing')
    expect(emittedStatuses).toEqual(['syncing'])

    statusManager.startRequest()
    expect(statusManager['status']).toBe('syncing')
    expect(emittedStatuses).toEqual(['syncing']) // No duplicate emission

    statusManager.finishRequest()
    expect(statusManager['status']).toBe('syncing')

    statusManager.finishRequest()
    expect(statusManager['status']).toBe('idle')
    expect(emittedStatuses).toEqual(['syncing', 'idle'])
  })

  it('resumes syncing on reconnecting while a request is still pending', () => {
    startSession()

    statusManager.startRequest()
    setOnline(false)
    expect(statusManager['status']).toBe('offline')

    setOnline(true)
    expect(statusManager['status']).toBe('syncing')

    statusManager.finishRequest()
    expect(statusManager['status']).toBe('idle')
  })

  it('transitions to degraded on poll failure and recovers on success', () => {
    startSession()

    statusManager.handlePollResult('failure')
    expect(statusManager['status']).toBe('degraded')
    expect(emittedStatuses).toEqual(['degraded'])

    // When a request starts during degraded state, it shows syncing
    statusManager.startRequest()
    expect(statusManager['status']).toBe('syncing')
    expect(emittedStatuses).toEqual(['degraded', 'syncing'])

    // When request finishes, it returns to degraded because last poll was a failure
    statusManager.finishRequest()
    expect(statusManager['status']).toBe('degraded')
    expect(emittedStatuses).toEqual(['degraded', 'syncing', 'degraded'])

    // On poll success, it recovers to idle
    statusManager.handlePollResult('success')
    expect(statusManager['status']).toBe('idle')
    expect(emittedStatuses).toEqual(['degraded', 'syncing', 'degraded', 'idle'])
  })

  it('transitions to degraded on quota exceeded', () => {
    startSession()

    statusManager.setQuotaExceeded(true)
    expect(statusManager['status']).toBe('degraded')
    expect(emittedStatuses).toEqual(['degraded'])

    statusManager.setQuotaExceeded(false)
    expect(statusManager['status']).toBe('idle')
    expect(emittedStatuses).toEqual(['degraded', 'idle'])
  })

  it('transitions to degraded on pull retry state active', () => {
    startSession()

    statusManager.setDegradedPull(true)
    expect(statusManager['status']).toBe('degraded')
    expect(emittedStatuses).toEqual(['degraded'])

    statusManager.setDegradedPull(false)
    expect(statusManager['status']).toBe('idle')
    expect(emittedStatuses).toEqual(['degraded', 'idle'])
  })

  it('transitions to offline on auth-failure outcome', () => {
    startSession()

    statusManager.handlePollResult('auth-failure')
    expect(statusManager['status']).toBe('offline')
    expect(emittedStatuses).toEqual(['offline'])

    statusManager.handlePollResult('success')
    expect(statusManager['status']).toBe('idle')
    expect(emittedStatuses).toEqual(['offline', 'idle'])
  })

  it('ignores no-poll outcomes', () => {
    startSession()

    statusManager.handlePollResult('no-poll')
    expect(statusManager['status']).toBe('idle')
    expect(emittedStatuses).toEqual([])
  })

  it('is degraded after a snapshot failure until the next successful poll', () => {
    startSession()

    statusManager.setSnapshotFailed()
    expect(statusManager['status']).toBe('degraded')

    statusManager.handlePollResult('success')
    expect(statusManager['status']).toBe('idle')
    expect(emittedStatuses).toEqual(['degraded', 'idle'])
  })
})
