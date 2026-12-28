import { SYNC_METADATA_KEYS } from '../../shared/syncMetadataStorage'
import type { KeyValueStore } from '../../utils/KeyValueStore'

/** Where this device has reached in the account's log */
export interface LogPosition {
  /** The highest seq processed */
  cursor: number
  /** The server's clock at the last pull that reached the end of the log, if there has been one */
  lastPullAt: number | null
}

const { LOG_CURSOR, LOG_LAST_PULL_AT } = SYNC_METADATA_KEYS

/** Keeps both values in step: a rewound cursor with the old pull time would count as caught up */
export class LogCursorStore {
  constructor(private readonly store: KeyValueStore) {}

  async load(): Promise<LogPosition> {
    const [cursor, lastPullAt] = await this.store.getMany([LOG_CURSOR, LOG_LAST_PULL_AT]) as (number | undefined)[]
    return { cursor: cursor ?? 0, lastPullAt: lastPullAt ?? null }
  }

  async save({ cursor, lastPullAt }: LogPosition): Promise<void> {
    await this.store.write(lastPullAt === null
      ? { put: { [LOG_CURSOR]: cursor }, delete: [LOG_LAST_PULL_AT] }
      : { put: { [LOG_CURSOR]: cursor, [LOG_LAST_PULL_AT]: lastPullAt } })
  }
}
