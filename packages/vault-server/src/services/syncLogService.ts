import type { z } from 'zod'
import type { PollLogSchema } from '@vault/shared'
import type { LogPushResult, SyncLogPage, VaultDriver } from '../drivers/vaultDriver'
import type { AccountQuotas } from '../quotas'

export type PollLogInput = z.infer<typeof PollLogSchema>

/** The driver methods the sync service uses */
export type SyncRepository = Pick<VaultDriver, 'appendLog' | 'readLog'>

export interface PollLogResult extends SyncLogPage {
  pushResults: LogPushResult[]
  /** The server's clock, read after the log, so a client can tell how old a row is */
  serverNow: number
}

/**
 * Appends the client's messages to the account's log, then reads the log after `after`. A push past
 * the daily log quota throws `QuotaExceededError`, failing the whole request, so the client defers its
 * outbound writes and keeps reading the log with empty pushes. A push over one transaction throws
 * `PushTooLargeError`, so the client splits it.
 */
export async function pollLog(
  vault: SyncRepository,
  input: PollLogInput,
  { logBytesPerDay }: Pick<AccountQuotas, 'logBytesPerDay'>,
): Promise<PollLogResult> {
  const pushResults = input.push.length > 0
    ? await vault.appendLog({ account: input.account, messages: input.push, maxBytesPerDay: logBytesPerDay })
    : []
  const page = await vault.readLog({ account: input.account, after: input.after })
  return { pushResults, ...page, serverNow: Date.now() }
}
