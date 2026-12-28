import DynamoDriver from '../../drivers/dynamo/driver'
import { SESSION_EXPIRY_MS } from '../../sessions'
import { generateAccountId, hashString } from '../../util'
import { accountsRouter } from './accounts'

const ARGON2ID = { algorithm: 'argon2id' as const, memoryKiB: 65536, passes: 3, parallelism: 1 }
const OLD_AUTH_TOKEN = 'old-auth-token'
const NEW_AUTH_TOKEN = 'new-auth-token'

const driver = new DynamoDriver()

function createCaller(session: string, vault: DynamoDriver = driver) {
  return accountsRouter.createCaller({ authToken: session, vault } as any)
}

/** The driver, with its next call to `method` held until `release`. `reached` resolves once the call is made. */
function holdWrite(method: 'updateAccountData' | 'addSession') {
  const reached = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const vault = new DynamoDriver()
  vault.connect()
  const write = vault[method].bind(vault) as (params: unknown) => Promise<void>
  vi.spyOn(vault, method).mockImplementationOnce((async (params: unknown) => {
    reached.resolve()
    await released.promise
    return write(params)
  }) as never)
  return { vault, reached: reached.promise, release: released.resolve }
}

/** Requests that check the password, against the account as another request changes it before they write */
describe('accountsRouter requests racing a change of credentials', () => {
  let account: string

  beforeAll(() => {
    driver.connect()
  })

  beforeEach(async () => {
    account = `${generateAccountId()}-${Date.now()}`
    const authToken = hashString(OLD_AUTH_TOKEN)
    await driver.createAccount({ account, authToken, salt: 'salt', keyring: 'v2, old password', keyringVersion: 2 })
    for (const session of ['device-a', 'device-b']) {
      await driver.addSession({ account, session, expiry: Date.now() + SESSION_EXPIRY_MS, expectedAuthToken: authToken })
    }
  })

  function changePassword(caller = createCaller('device-a'), newAuthToken = NEW_AUTH_TOKEN) {
    return caller.changePassword({
      account,
      currentAuthToken: OLD_AUTH_TOKEN,
      newAuthToken,
      newSalt: 'new-salt',
      newKdf: ARGON2ID,
      newKeyring: `v2, ${newAuthToken}`,
      keyringVersion: 2,
      expectedKeyringVersion: 2,
    })
  }

  it('refuses a rotation that would store a keyring under the old password', async () => {
    const { vault, reached, release } = holdWrite('updateAccountData')
    const rotation = createCaller('device-b', vault).updateKeyring({
      account,
      currentAuthToken: OLD_AUTH_TOKEN,
      keyring: 'v3, old password',
      keyringVersion: 3,
      expectedKeyringVersion: 2,
    })
    const outcome = rotation.catch((error: unknown) => error)
    await reached
    await changePassword()
    release()
    expect(await outcome).toMatchObject({ code: 'UNAUTHORIZED', message: 'Incorrect current password' })

    expect(await driver.getAccountRecord({ account })).toMatchObject({
      authToken: hashString(NEW_AUTH_TOKEN),
      keyring: `v2, ${NEW_AUTH_TOKEN}`,
      keyringVersion: 2,
    })
  })

  it('refuses the later of two password changes', async () => {
    const { vault, reached, release } = holdWrite('updateAccountData')
    const late = changePassword(createCaller('device-b', vault), 'other-auth-token')
    const outcome = late.catch((error: unknown) => error)
    await reached
    await changePassword()
    release()
    expect(await outcome).toMatchObject({ code: 'UNAUTHORIZED' })

    expect(await driver.getAccountRecord({ account })).toMatchObject({ authToken: hashString(NEW_AUTH_TOKEN) })
    await expect(createCaller('device-a').getKeyring({ account })).resolves.toMatchObject({ success: true })
  })

  it('refuses to delete the account with a session and password that a change has ended', async () => {
    const { vault, reached, release } = holdWrite('updateAccountData')
    const deletion = createCaller('device-b', vault).deleteItems({ account, currentAuthToken: OLD_AUTH_TOKEN })
    const outcome = deletion.catch((error: unknown) => error)
    await reached
    await changePassword()
    release()
    expect(await outcome).toMatchObject({ code: 'UNAUTHORIZED' })

    expect((await driver.getAccountRecord({ account }))?.deletingSince).toBeUndefined()
    await expect(createCaller('device-b').getKeyring({ account })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it.each([
    { change: 'a password change', run: () => changePassword() },
    {
      change: 'the start of an account deletion',
      run: () => createCaller('device-a').deleteItems({ account, currentAuthToken: OLD_AUTH_TOKEN }),
    },
  ])('gives a login checked before $change no session', async ({ run }) => {
    // Only device A is logged in, so the change leaves the sessions as they were
    await driver.removeSession({ account, session: 'device-b' })
    const { vault, reached, release } = holdWrite('addSession')
    const login = createCaller('', vault).login({ account, authToken: OLD_AUTH_TOKEN })
    const outcome = login.catch((error: unknown) => error)
    await reached
    await run()
    release()
    expect(await outcome).toMatchObject({ code: 'UNAUTHORIZED' })

    expect((await driver.getAccountRecord({ account }))?.sessions).toHaveLength(1)
  })
})
