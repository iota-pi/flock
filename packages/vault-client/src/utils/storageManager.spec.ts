import {
  runStorageOperation,
  registerQuotaReporter,
  resetQuotaExceededStatus,
} from './storageManager'

describe('storageManager', () => {
  beforeEach(() => {
    resetQuotaExceededStatus()
    vi.clearAllMocks()
  })

  it('executes operation normally when no error occurs', async () => {
    const result = await runStorageOperation(async () => 'success')
    expect(result).toBe('success')
  })

  it('reports quota exceeded when the operation throws QuotaExceededError', async () => {
    const reporter = vi.fn()
    const unregister = registerQuotaReporter(reporter)

    const quotaErr = new DOMException('Quota exceeded', 'QuotaExceededError')
    await expect(
      runStorageOperation(async () => {
        throw quotaErr
      })
    ).rejects.toThrow('Quota exceeded')

    expect(reporter).toHaveBeenCalledWith(expect.stringContaining('Storage quota exceeded'))
    unregister()
  })
})
