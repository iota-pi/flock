import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { FLOCK_DATA_VERSION } from '../../shared/flockDataVersion'
import { handler } from '.'

describe('migration handler', () => {
  it.each(['noSuchMigration', 'constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'rejects %s, which is not a migration',
    async migrationName => {
      await expect(handler({ migrationName })).rejects.toThrow(`Unknown migration ${migrationName}`)
    },
  )

  it.each(['backupAuthToken', 'hashAuthToken', 'installHashAuthToken', 'cleanUpAuthToken', 'addModifiedTime'])(
    'no longer offers the retired migration %s',
    async migrationName => {
      await expect(handler({ migrationName })).rejects.toThrow(`Unknown migration ${migrationName}`)
    },
  )

  it('counts the accounts whose active data key is still v1', async () => {
    // Stubbed, as other suites write to the accounts table while this runs
    const accounts = [undefined, 1, 2, 3].map((keyringVersion, index) => ({
      account: `acct-${index}`,
      salt: 'salt',
      dataVersion: FLOCK_DATA_VERSION,
      ...(keyringVersion !== undefined ? { keyringVersion } : {}),
    }))
    vi.spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async () => ({ Items: accounts }))
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})

    await handler({ migrationName: 'countAccountsByDataVersion' })

    expect(info).toHaveBeenCalledWith('2 accounts have keyringVersion 1 or none')
  })
})
