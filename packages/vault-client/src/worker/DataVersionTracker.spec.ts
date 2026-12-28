import { DataVersionTracker, readDeviceDataVersion } from './DataVersionTracker'
import { IDBFactory } from 'fake-indexeddb'
import { createSyncMetadataStore, SYNC_METADATA_KEYS } from '../shared/syncMetadataStorage'
import type { KeyValueStore } from '../utils/KeyValueStore'

let syncMetadata: KeyValueStore

function storeDeviceVersion(version: number): Promise<void> {
  return syncMetadata.write({ put: { [SYNC_METADATA_KEYS.DEVICE_DATA_VERSION]: version } })
}

function createTracker(dataVersion = 2, blockers: string[] = []) {
  const raiseAccountDataVersion = vi.fn(async () => ({ dataVersion: blockers.length > 0 ? 1 : dataVersion, blockers }))
  const tracker = new DataVersionTracker({ syncMetadata, dataVersion, raiseAccountDataVersion })
  return { tracker, raiseAccountDataVersion }
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory())
  syncMetadata = createSyncMetadataStore('acct')
})

describe('DataVersionTracker', () => {
  it('reads an unrecorded device version as 0', async () => {
    await expect(readDeviceDataVersion(syncMetadata)).resolves.toBe(0)
  })

  it('starts a device with no local data at the current version', async () => {
    const { tracker } = createTracker()

    await tracker.onStart(false)

    await expect(readDeviceDataVersion(syncMetadata)).resolves.toBe(2)
  })

  it('waits for a sync without failures before recording a device with local data', async () => {
    const { tracker } = createTracker()

    await tracker.onStart(true)
    await expect(readDeviceDataVersion(syncMetadata)).resolves.toBe(0)

    await tracker.onSyncedWithoutFailures()
    await expect(readDeviceDataVersion(syncMetadata)).resolves.toBe(2)
  })

  it('never lowers the device version', async () => {
    await storeDeviceVersion(3)
    const { tracker } = createTracker(2)

    await tracker.onSyncedWithoutFailures()

    await expect(readDeviceDataVersion(syncMetadata)).resolves.toBe(3)
  })

  it('records no more than the device has reached', async () => {
    let reached = 2
    const tracker = new DataVersionTracker({
      syncMetadata,
      dataVersion: 3,
      raiseAccountDataVersion: vi.fn(),
      maxDeviceVersion: () => reached,
    })

    await tracker.onStart(false)
    await expect(readDeviceDataVersion(syncMetadata)).resolves.toBe(2)

    reached = Number.POSITIVE_INFINITY
    await tracker.onSyncedWithoutFailures()
    await expect(readDeviceDataVersion(syncMetadata)).resolves.toBe(3)
  })

  it('waits for a cap that has to look something up', async () => {
    const tracker = new DataVersionTracker({
      syncMetadata,
      dataVersion: 4,
      raiseAccountDataVersion: vi.fn(),
      maxDeviceVersion: async () => 3,
    })

    await tracker.onStart(false)

    await expect(readDeviceDataVersion(syncMetadata)).resolves.toBe(3)
  })

  it('records a level reached since the last sync when the status is checked', async () => {
    await storeDeviceVersion(3)
    let reached = 3
    const tracker = new DataVersionTracker({
      syncMetadata,
      dataVersion: 4,
      raiseAccountDataVersion: vi.fn(async () => ({ dataVersion: 4, blockers: [] })),
      maxDeviceVersion: () => reached,
    })
    await tracker.onSyncedWithoutFailures()

    reached = Number.POSITIVE_INFINITY
    const status = await tracker.checkStatus()

    expect(status.device).toBe(4)
  })

  it('records nothing at a status check before a sync without failures', async () => {
    await storeDeviceVersion(3)
    const tracker = new DataVersionTracker({
      syncMetadata,
      dataVersion: 4,
      raiseAccountDataVersion: vi.fn(async () => ({ dataVersion: 4, blockers: [] })),
    })

    const status = await tracker.checkStatus()

    expect(status.device).toBe(3)
  })

  it('does nothing for an app without a data version', async () => {
    const { tracker, raiseAccountDataVersion } = createTracker(0)

    await tracker.onStart(false)
    await tracker.onSyncedWithoutFailures()

    expect(await syncMetadata.count()).toBe(0)
    expect(raiseAccountDataVersion).not.toHaveBeenCalled()
  })

  it('reports the device level and the account level the server raised it to', async () => {
    await storeDeviceVersion(2)
    const { tracker, raiseAccountDataVersion } = createTracker(2, ['legacyCipherItems'])

    await expect(tracker.checkStatus()).resolves.toEqual({
      device: 2,
      account: 1,
      blockers: ['legacyCipherItems'],
    })
    expect(raiseAccountDataVersion).toHaveBeenCalledTimes(1)
  })
})
