import { act, renderHook, waitFor } from '@testing-library/react'
import { ZxcvbnFactory } from '@zxcvbn-ts/core'
import type { ZxcvbnResult } from '@zxcvbn-ts/core'
import type { MockInstance } from 'vitest'
import { forceAppUpdate, lockThenReload } from 'src/app/appUpdate'
import * as brokenBuild from 'src/app/brokenBuild'
import * as passwordEstimator from 'src/utils/passwordEstimator'
import { usePasswordStrength } from './usePasswordStrength'

describe('usePasswordStrength', () => {
  // The hook imports these dictionaries before its first score. Loading them takes most of a second,
  // and longer under load, which would use up `waitFor`'s 1s, so load them before the tests run.
  beforeAll(async () => {
    await Promise.all([import('@zxcvbn-ts/language-common'), import('@zxcvbn-ts/language-en')])
  })

  let check: MockInstance<ZxcvbnFactory['check']>

  beforeEach(() => {
    check = vi.spyOn(ZxcvbnFactory.prototype, 'check').mockReturnValue({
      score: 4,
      feedback: { warning: '', suggestions: [] },
    } as unknown as ZxcvbnResult)
  })

  it('returns default state initially', () => {
    const { result } = renderHook(() => usePasswordStrength(''))
    expect(result.current).toMatchObject({
      score: 0,
      error: '',
      feedback: { warning: '', suggestions: [] },
      scoredPassword: '',
      accepted: false,
      pending: false,
      failure: null,
    })
  })

  it('returns default state for empty password', async () => {
    // Even if we wait, empty password shouldn't trigger zxcvbn
    const { result } = renderHook(() => usePasswordStrength(''))
    await waitFor(() => {
      expect(result.current.score).toBe(0)
    })
    expect(check).not.toHaveBeenCalled()
  })

  it('calculates score for a valid password', async () => {
    check.mockReturnValue({
      score: 3,
      feedback: { warning: '', suggestions: [] }
    } as unknown as ZxcvbnResult)

    const { result } = renderHook(() => usePasswordStrength('correct-horse-battery-staple'))

    // Initially loading/default
    expect(result.current.score).toBe(0)

    // Wait for the async effect
    await waitFor(() => {
      expect(result.current.score).toBe(3)
    })

    // Once for mainScore, once for harshScore (and StrictMode scores the first password twice)
    const scored = new Set(check.mock.calls.map(([password]) => password))
    expect(scored).toEqual(new Set(['correct-horse-battery-staple', 'rect-horse-battery-staple']))
  })

  it('returns error for short password', async () => {
    check.mockReturnValue({
      score: 4,
      feedback: { warning: '', suggestions: [] }
    } as unknown as ZxcvbnResult)
    const shortPass = 'short'
    const { result } = renderHook(() => usePasswordStrength(shortPass))

    await waitFor(() => {
      expect(result.current.error).toMatch(/at least 10 characters/)
    })
  })

  it('returns error for weak password score', async () => {
    check.mockReturnValue({
      score: 2, // Less than MIN_PASSWORD_STRENGTH (3)
      feedback: { warning: '', suggestions: [] }
    } as unknown as ZxcvbnResult)

    const { result } = renderHook(() => usePasswordStrength('weakpassword123'))

    await waitFor(() => {
      expect(result.current.error).toBe('Please choose a stronger password')
    })
  })

  it('returns error from zxcvbn feedback warning', async () => {
    check.mockReturnValue({
      score: 2,
      feedback: { warning: 'This is a common password', suggestions: [] }
    } as unknown as ZxcvbnResult)

    const { result } = renderHook(() => usePasswordStrength('password123'))

    await waitFor(() => {
      expect(result.current.error).toBe('This is a common password')
    })
  })

  it('builds the estimator only once', async () => {
    check.mockReturnValue({
      score: 4,
      feedback: { warning: '', suggestions: [] }
    } as unknown as ZxcvbnResult)

    const { result, rerender } = renderHook(({ pw }) => usePasswordStrength(pw), {
      initialProps: { pw: 'passwordOne' }
    })

    await waitFor(() => expect(result.current.score).toBe(4))

    rerender({ pw: 'passwordTwo' })
    await waitFor(
      () => expect(result.current.scoredPassword).toBe('passwordTwo'),
    )
    // Both passwords were scored by the same estimator
    const scored = new Set(check.mock.calls.map(([password]) => password))
    expect(scored).toEqual(new Set(['passwordOne', 'swordOne', 'passwordTwo', 'swordTwo']))
    expect(new Set(check.mock.contexts).size).toBe(1)
  })

  it('accepts a password only once that password has been scored', async () => {
    const { result, rerender } = renderHook(({ pw }) => usePasswordStrength(pw), {
      initialProps: { pw: 'passwordOne' },
    })
    expect(result.current).toMatchObject({ accepted: false, pending: true, failure: null, error: '' })
    await waitFor(() => expect(result.current.accepted).toBe(true))
    expect(result.current.pending).toBe(false)

    rerender({ pw: 'passwordTwo' })
    expect(result.current).toMatchObject({ accepted: false, pending: true })
    await waitFor(() => expect(result.current.accepted).toBe(true))
  })

  describe('when the dictionaries cannot be loaded', () => {
    let load: MockInstance<typeof passwordEstimator.getPasswordEstimator>
    let recover: MockInstance<typeof brokenBuild.recoverFromChunkLoadError>
    let onLine: MockInstance<() => boolean>

    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
      load = vi.spyOn(passwordEstimator, 'getPasswordEstimator')
        .mockRejectedValue(new TypeError('Failed to fetch dynamically imported module'))
      recover = vi.spyOn(brokenBuild, 'recoverFromChunkLoadError').mockResolvedValue()
    })

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    async function renderFailed(password = 'passwordOne') {
      const view = renderHook(({ pw }) => usePasswordStrength(pw), { initialProps: { pw: password } })
      await waitFor(() => expect(view.result.current.failure).not.toBeNull())
      return view
    }

    it('reports the failure and never accepts the password', async () => {
      const { result, rerender } = await renderFailed()
      expect(result.current).toMatchObject({ accepted: false, pending: false, failure: 'failed' })

      const loadsBefore = load.mock.calls.length
      rerender({ pw: 'passwordTwo' })
      expect(result.current).toMatchObject({ accepted: false, failure: 'failed' })
      expect(load).toHaveBeenCalledTimes(loadsBefore)
      expect(recover).not.toHaveBeenCalled()
    })

    it('scores the password after a retry that works', async () => {
      const { result } = await renderFailed()
      load.mockRestore()

      await act(() => result.current.retry())
      await waitFor(() => expect(result.current.accepted).toBe(true))
      expect(result.current.failure).toBeNull()
    })

    it('asks for a reload after a retry that fails, and only reloads when told to', async () => {
      const { result } = await renderFailed()
      await act(() => result.current.retry())
      expect(result.current).toMatchObject({ accepted: false, failure: 'needsReload' })
      expect(recover).not.toHaveBeenCalled()

      await act(() => result.current.reload())
      expect(recover).toHaveBeenCalledExactlyOnceWith({ showWarning: expect.any(Function), applyUpdate: forceAppUpdate, reload: lockThenReload })
    })

    it('reloads anyway if the recovery only warns', async () => {
      const reload = vi.fn()
      vi.stubGlobal('location', { ...window.location, reload })
      recover.mockImplementation(async ({ showWarning }) => showWarning('Out of date'))

      const { result } = await renderFailed()
      await act(() => result.current.reload())
      expect(reload).toHaveBeenCalledTimes(1)
    })

    it('never asks for a reload, or does one, while offline', async () => {
      onLine.mockReturnValue(false)
      const { result } = await renderFailed()
      expect(result.current.failure).toBe('offline')

      await act(() => result.current.retry())
      expect(result.current.failure).toBe('offline')

      onLine.mockReturnValue(true)
      await act(() => result.current.retry())
      expect(result.current.failure).toBe('needsReload')

      onLine.mockReturnValue(false)
      await act(() => result.current.reload())
      expect(result.current.failure).toBe('offline')
      expect(recover).not.toHaveBeenCalled()
    })
  })
})
