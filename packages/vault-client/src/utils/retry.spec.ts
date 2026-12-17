import { AbortError } from './abort'
import { applyJitter, executeWithRetry } from './retry'

describe('applyJitter', () => {
  const options = { factor: 0.25, maxJitterMs: 15000 }

  it('returns the original delay if the jitter window is zero or negative', () => {
    expect(applyJitter(0, { ...options, randomFn: () => 0 })).toBe(0)
    expect(applyJitter(-100, { ...options, randomFn: () => 0 })).toBe(-100)
  })

  it('spreads delays evenly either side of the target', () => {
    // The window is min(15000, 60000 * 0.25) = 15000, so the offset runs from -7500 to 7500
    expect(applyJitter(60000, { ...options, randomFn: () => 0 })).toBe(52500)
    expect(applyJitter(60000, { ...options, randomFn: () => 0.5 })).toBe(60000)
    expect(applyJitter(60000, { ...options, randomFn: () => 0.999999 })).toBe(67500)
  })

  it('caps the window at maxJitterMs', () => {
    expect(applyJitter(300000, { ...options, randomFn: () => 0 })).toBe(292500)
  })

  it('never returns a negative delay', () => {
    expect(applyJitter(10, { factor: 4, maxJitterMs: 100, randomFn: () => 0 })).toBe(0)
  })
})

describe('executeWithRetry', () => {
  const shouldRetry = vi.fn<(error: unknown) => boolean>()
  const onRetry = vi.fn<(error: unknown, attempt: number) => void>()

  beforeEach(() => {
    shouldRetry.mockReset().mockReturnValue(true)
    onRetry.mockReset()
  })

  it('returns the first result without retrying', async () => {
    const op = vi.fn().mockResolvedValue('success')

    await expect(executeWithRetry(op, { delays: [0, 0], shouldRetry, onRetry })).resolves.toBe('success')

    expect(op).toHaveBeenCalledTimes(1)
    expect(onRetry).not.toHaveBeenCalled()
  })

  it('retries failures and returns a later result', async () => {
    const first = new Error('fail 1')
    const second = new Error('fail 2')
    const op = vi.fn().mockRejectedValueOnce(first).mockRejectedValueOnce(second).mockResolvedValueOnce('success')

    await expect(executeWithRetry(op, { delays: [0, 0], shouldRetry, onRetry })).resolves.toBe('success')

    expect(op).toHaveBeenCalledTimes(3)
    expect(onRetry.mock.calls).toEqual([[first, 1], [second, 2]])
  })

  it('waits for each delay in turn', async () => {
    vi.useFakeTimers()
    try {
      const op = vi.fn().mockRejectedValueOnce(new Error('fail 1')).mockRejectedValueOnce(new Error('fail 2')).mockResolvedValue('success')
      const result = executeWithRetry(op, { delays: [100, 500], shouldRetry, onRetry })

      await vi.advanceTimersByTimeAsync(99)
      expect(op).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(op).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(499)
      expect(op).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(op).toHaveBeenCalledTimes(3)
      await expect(result).resolves.toBe('success')
    } finally {
      vi.useRealTimers()
    }
  })

  it('throws the last error once the delays run out', async () => {
    let attempts = 0
    const op = vi.fn(async () => {
      attempts += 1
      throw new Error(`Attempt ${attempts} failed`)
    })

    await expect(executeWithRetry(op, { delays: [0, 0], shouldRetry, onRetry })).rejects.toThrow('Attempt 3 failed')

    expect(op).toHaveBeenCalledTimes(3)
  })

  it('stops at once if shouldRetry returns false', async () => {
    const error = new Error('Fatal error')
    const op = vi.fn().mockRejectedValue(error)
    shouldRetry.mockReturnValue(false)

    await expect(executeWithRetry(op, { delays: [0, 0], shouldRetry, onRetry })).rejects.toBe(error)

    expect(op).toHaveBeenCalledTimes(1)
    expect(shouldRetry).toHaveBeenCalledExactlyOnceWith(error)
  })

  it('never retries an abort', async () => {
    const op = vi.fn().mockRejectedValue(new AbortError())

    await expect(executeWithRetry(op, { delays: [0], shouldRetry, onRetry })).rejects.toThrow(AbortError)

    expect(op).toHaveBeenCalledTimes(1)
    expect(shouldRetry).not.toHaveBeenCalled()
  })
})
