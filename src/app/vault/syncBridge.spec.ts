import { storeSink } from './syncBridge'
import { lockVault } from './session'
import { goToMigration } from '../../migrate/detection'
import { useAppStore } from '../../state/store'
import * as sessionModule from './session'
import * as detectionModule from '../../migrate/detection'
import { spyOnExports } from '../../utils/testUtils'

beforeEach(() => {
  spyOnExports(sessionModule, {
    lockVault: vi.fn().mockResolvedValue(undefined),
  })
  spyOnExports(detectionModule, {
    goToMigration: vi.fn(),
  })
})

describe('storeSink', () => {
  describe('onMutationFailed', () => {
    beforeEach(() => {
      useAppStore.setState({ message: null, isQuotaExceeded: false })
    })

    it.each([
      ['edit', /^Your change may not have been saved/],
      ['create', /^Your new item may not have been saved/],
      ['store', /^Some of your changes may not have been saved/],
      ['metadata', /^Your settings may not have been saved/],
    ] as const)('shows an error when a change of type %s fails', (mutationType, message) => {
      storeSink.onMutationFailed?.({ mutationType })

      expect(useAppStore.getState().message).toEqual({ severity: 'error', message: expect.stringMatching(message) })
    })

    it('says so when the item had been deleted, even while storage is full', () => {
      useAppStore.setState({ isQuotaExceeded: true })

      storeSink.onMutationFailed?.({ mutationType: 'edit', reason: 'deleted' })

      expect(useAppStore.getState().message?.message).toMatch(/has been deleted/)
    })

    it('leaves it to the storage full warning while that is showing', () => {
      useAppStore.setState({ isQuotaExceeded: true })

      storeSink.onMutationFailed?.({ mutationType: 'edit' })

      expect(useAppStore.getState().message).toBeNull()
    })
  })

  it('locks the vault and sends the account to the migration app when migration is required', async () => {
    useAppStore.setState({ account: 'acct-1' })

    storeSink.onMigrationRequired?.('device')

    await vi.waitFor(() => expect(goToMigration).toHaveBeenCalledWith('acct-1'))
    expect(lockVault).toHaveBeenCalledTimes(1)
    expect(vi.mocked(lockVault).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(goToMigration).mock.invocationCallOrder[0])
  })
})
