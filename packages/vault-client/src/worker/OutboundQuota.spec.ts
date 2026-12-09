import { OutboundQuota } from './OutboundQuota'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'

describe('OutboundQuota', () => {
  const RETRY = SYNC_TIMEOUTS.outboundQuotaRetry

  it('is not deferred until a write is refused', () => {
    const quota = new OutboundQuota()
    expect(quota.isDeferred(0)).toBe(false)
    expect(quota.deferredUntil(0)).toBe(0)
  })

  it('defers outbound writes for the retry delay after a refusal', () => {
    const quota = new OutboundQuota()
    quota.defer(1000)
    expect(quota.isDeferred(1000 + RETRY - 1)).toBe(true)
    expect(quota.deferredUntil(1000 + RETRY - 1)).toBe(1000 + RETRY)
    expect(quota.isDeferred(1000 + RETRY)).toBe(false)
    expect(quota.deferredUntil(1000 + RETRY)).toBe(0)
  })

  it('never shortens a deferral', () => {
    const quota = new OutboundQuota()
    quota.defer(5000)
    quota.defer(1000)
    expect(quota.deferredUntil(1000)).toBe(5000 + RETRY)
  })

  it('ends the deferral when lifted', () => {
    const quota = new OutboundQuota()
    quota.defer(0)
    quota.lift()
    expect(quota.isDeferred(0)).toBe(false)
  })
})
