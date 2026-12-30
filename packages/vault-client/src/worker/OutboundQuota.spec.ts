import { OutboundQuota } from './OutboundQuota'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'

describe('OutboundQuota', () => {
  const RETRY = SYNC_TIMEOUTS.outboundQuotaRetry

  it('is not deferred until a write is refused', () => {
    const quota = new OutboundQuota()
    expect(quota.isDeferred(0)).toBe(false)
  })

  it('defers outbound writes for the retry delay after a refusal', () => {
    const quota = new OutboundQuota()
    quota.defer(1000)
    expect(quota.isDeferred(1000 + RETRY - 1)).toBe(true)
    expect(quota.isDeferred(1000 + RETRY)).toBe(false)
  })

  it('never shortens a deferral', () => {
    const quota = new OutboundQuota()
    quota.defer(5000)
    quota.defer(1000)
    expect(quota.isDeferred(5000 + RETRY - 1)).toBe(true)
    expect(quota.isDeferred(5000 + RETRY)).toBe(false)
  })

  it('ends the deferral when lifted', () => {
    const quota = new OutboundQuota()
    quota.defer(0)
    quota.lift()
    expect(quota.isDeferred(0)).toBe(false)
  })
})
