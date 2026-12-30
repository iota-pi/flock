import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { DynamoDBClient, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb'
import { getConnectionParams, resolveVaultTableNames } from './config'

describe('resolveVaultTableNames', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('prefers explicit names, then environment variables, then defaults', () => {
    vi.stubEnv('ACCOUNTS_TABLE', 'EnvAccounts')
    vi.stubEnv('ITEMS_TABLE', 'EnvItems')
    vi.stubEnv('SYNC_LOG_TABLE', '')
    vi.stubEnv('LOGIN_THROTTLE_TABLE', 'EnvLoginThrottle')

    const tables = resolveVaultTableNames(
      { accounts: 'ExplicitAccounts' },
      { accounts: 'DefaultAccounts', items: 'DefaultItems', syncLog: 'DefaultSyncLog' },
    )

    expect(tables).toEqual({
      accounts: 'ExplicitAccounts',
      items: 'EnvItems',
      syncLog: 'DefaultSyncLog',
      loginThrottle: 'EnvLoginThrottle',
    })
  })

  it('throws when a table has no name', () => {
    vi.stubEnv('SYNC_LOG_TABLE', '')
    vi.stubEnv('LOGIN_THROTTLE_TABLE', '')

    expect(() => resolveVaultTableNames({ accounts: 'A', items: 'I', loginThrottle: 'L' })).toThrow('SYNC_LOG_TABLE')
    expect(() => resolveVaultTableNames({ accounts: 'A', items: 'I', syncLog: 'S' })).toThrow('LOGIN_THROTTLE_TABLE')
  })
})

describe('getConnectionParams', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('has a request to AWS that gets no reply sent again, with the same idempotency token', async () => {
    vi.stubEnv('DYNAMODB_ENDPOINT', '')
    const received: string[] = []
    // Takes the first request and never answers it
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      received.push(Buffer.concat(chunks).toString())
      if (received.length > 1) response.end('{}')
    })
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
    const client = new DynamoDBClient(getConnectionParams({
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      region: 'local',
      credentials: { accessKeyId: 'foo', secretAccessKey: 'bar' },
    }))

    try {
      await client.send(new TransactWriteItemsCommand({
        TransactItems: [{ Put: { TableName: 'Log', Item: { account: { S: 'a' } } } }],
      }))
    } finally {
      client.destroy()
      server.closeAllConnections()
      server.close()
    }

    expect(received).toHaveLength(2)
    expect(JSON.parse(received[0]).ClientRequestToken).toEqual(expect.any(String))
    expect(received[1]).toBe(received[0])
  }, 10_000)
})
