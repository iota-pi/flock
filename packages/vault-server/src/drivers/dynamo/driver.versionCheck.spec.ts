import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { generateItemId } from '@vault/shared'
import DynamoDriver from './driver'
import { generateAccountId } from '../../util'
import { persistSnapshots } from '../../services/snapshotService'
import type { VaultItem } from '../vaultDriver'

const driver = new DynamoDriver()

function encrypted(content: string) {
  return { iv: `iv-${content}`, cipher: Buffer.from(content).toString('base64'), kver: '2', format: 2 as const }
}

/**
 * A new item, with what a test needs to write and read it. Each test makes its own rather than sharing
 * variables that a `beforeEach` sets: a test that times out runs on, and would write to the next one's item.
 */
function newItem() {
  const account = generateAccountId(10)
  const item = generateItemId()
  return {
    account,
    item,

    live(content: string): VaultItem {
      return { account, item, metadata: { iv: '' }, snapshot: encrypted(content), heads: encrypted(`${content}-heads`) }
    },

    /** The item's row as stored, or undefined */
    async readRow() {
      const { Item } = await driver.client.send(new GetCommand({
        TableName: driver.tables.items,
        Key: { account, item },
        ConsistentRead: true,
      }))
      return Item
    },

    async writeRow(attributes: Record<string, unknown>) {
      await driver.client.send(new PutCommand({ TableName: driver.tables.items, Item: { account, item, ...attributes } }))
    },
  }
}

describe('DynamoDriver version-checked writes', () => {
  beforeAll(() => {
    driver.connect()
  })

  it('leaves the row as it was when its version is newer, returning its version and heads', async () => {
    const { item, live, readRow } = newItem()
    await driver.set(live('one'))
    await driver.set(live('two'))
    const before = await readRow()

    const result = await driver.set(live('stale'), { baseVersion: 1 })

    expect(result).toEqual({
      version: 0,
      storageDelta: 0,
      conflict: { itemId: item, version: 2, heads: encrypted('two-heads') },
    })
    expect(await readRow()).toEqual(before)
  })

  it('writes over the version it was built on', async () => {
    const { live, readRow } = newItem()
    await driver.set(live('one'))

    const result = await driver.set(live('two'), { baseVersion: 1 })

    expect(result).toEqual({ version: 2, storageDelta: expect.any(Number) })
    expect((await readRow())?.heads).toEqual(encrypted('two-heads'))
  })

  it('creates an item from base version 0', async () => {
    const { live } = newItem()
    await expect(driver.set(live('one'), { baseVersion: 0 })).resolves.toMatchObject({ version: 1 })
  })

  it('overwrites any version without a base version', async () => {
    const { live, readRow } = newItem()
    await driver.set(live('one'))
    await driver.set(live('two'))

    await expect(driver.set(live('three'))).resolves.toMatchObject({ version: 3 })
    expect((await readRow())?.heads).toEqual(encrypted('three-heads'))
  })

  it('writes over a legacy row that has no version', async () => {
    const { live, readRow, writeRow } = newItem()
    await writeRow({ cipher: 'legacy', metadata: { iv: 'iv-1' } })

    const result = await driver.set(live('one'), { baseVersion: 0 })

    expect(result).toEqual({ version: 1, storageDelta: expect.any(Number) })
    expect(await readRow()).toMatchObject({ version: 1, heads: encrypted('one-heads') })
  })

  it('reports a conflict with a legacy row that has a version but no snapshot', async () => {
    const { item, live, writeRow } = newItem()
    await writeRow({ cipher: 'legacy', metadata: { iv: 'iv-1' }, version: 4 })

    const result = await driver.set(live('one'), { baseVersion: 3 })

    expect(result.conflict).toEqual({ itemId: item, version: 4 })
  })

  it.each([
    ['its metadata', { metadata: { iv: '', deleted: true } }],
    ['the legacy top-level attribute', { metadata: { iv: '' }, deleted: true }],
  ])('keeps an item deleted by %s, without a conflict', async (_name, deletion) => {
    const { live, readRow, writeRow } = newItem()
    await writeRow({ ...deletion, version: 5 })

    const result = await driver.set(live('late'), { baseVersion: 1 })

    expect(result).toEqual({ version: 6, storageDelta: expect.any(Number) })
    const row = await readRow()
    expect(row).toMatchObject({ version: 6, metadata: { deleted: true } })
    expect(row).not.toHaveProperty('snapshot')
  })

  it('deletes an item whatever version it has', async () => {
    const { live, readRow } = newItem()
    await driver.set(live('one'))
    await driver.set(live('two'))

    const result = await driver.set({ ...live('last'), metadata: { iv: '', deleted: true } }, { baseVersion: 1 })

    expect(result).toEqual({ version: 3, storageDelta: expect.any(Number) })
    expect((await readRow())?.metadata.deleted).toBe(true)
  })

  it('lets exactly one of two concurrent uploads from the same version through', async () => {
    const { item, live, readRow } = newItem()
    await driver.set(live('base'))

    const results = await Promise.all(['left', 'right'].map(async content => (
      { content, ...await driver.set(live(content), { baseVersion: 1 }) }
    )))

    const [winner, ...otherWinners] = results.filter(result => !result.conflict)
    const [loser] = results.filter(result => result.conflict)
    expect(otherWinners).toEqual([])
    expect(winner.version).toBe(2)
    // The loser is told what won, so it can tell whether it already has it
    expect(loser.conflict).toEqual({ itemId: item, version: 2, heads: encrypted(`${winner.content}-heads`) })
    expect((await readRow())?.heads).toEqual(encrypted(`${winner.content}-heads`))
  })

  it('adds nothing to the storage used, and logs only counts, for a conflict', async () => {
    const { account, item } = newItem()
    await driver.createAccount({ account, authToken: 'token', salt: 'salt', iterations: 1000 })
    const logged = (['error', 'warn', 'info', 'log'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}))
    const put = (content: string, baseVersion?: number) => persistSnapshots(driver, {
      account,
      snapshots: [{ itemId: item, snapshot: encrypted(content), baseVersion }],
    }, { usedBytes: 0, quotaBytes: 1_000_000 })
    await put('one')
    const usedBytes = (await driver.getAccountRecord({ account }))?.storageBytes

    const result = await put('a much longer snapshot than the stored one', 0)

    expect(result.conflicts).toEqual([{ itemId: item, version: 1 }])
    expect((await driver.getAccountRecord({ account }))?.storageBytes).toBe(usedBytes)
    expect(logged.flatMap(spy => spy.mock.calls)).toEqual([['{"event":"snapshotVersionCheck","checked":1,"refused":1}']])
  })
})
