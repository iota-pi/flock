import { createMockVault } from './testUtils'

describe('testUtils', () => {
  describe('createMockVault', () => {
    it('provides sensible default behaviors for crypto methods', async () => {
      const vault = createMockVault()

      expect(vault.hasVaultKey('1')).toBe(true)
      expect(await vault.waitForKeyVersion('1')).toBe(true)

      const decryptedBytes = await vault.decryptBytes({ cipher: new Uint8Array([5, 6, 7]) })
      expect(decryptedBytes).toEqual(new Uint8Array([5, 6, 7]))

      const decryptedString = await vault.decryptBytes({ cipher: 'test-cipher' })
      expect(decryptedString).toBe('test-cipher')

      const encrypted = await vault.encryptBytes(new Uint8Array([1, 2]))
      expect(encrypted).toEqual({
        iv: 'mock-iv',
        cipher: 'mock-cipher-2',
        kver: '1',
      })

      const decryptedObj = await vault.decryptObject({ cipher: JSON.stringify({ hello: 'world' }) })
      expect(decryptedObj).toEqual({ hello: 'world' })
    })

    it('resets mocks with reset()', async () => {
      const vault = createMockVault()
      vault.hasVaultKey.mockReturnValue(false)
      expect(vault.hasVaultKey('1')).toBe(false)

      vault.reset()
      expect(vault.hasVaultKey('1')).toBe(true)
    })
  })

})
