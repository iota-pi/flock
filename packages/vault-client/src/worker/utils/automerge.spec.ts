import { interpretAsDocumentId, stringifyAutomergeUrl, type BinaryDocumentId } from '@automerge/automerge-repo/slim'
import * as Automerge from '@automerge/automerge/slim'
import bs58check from 'bs58check'
import { assert, property, string } from 'fast-check'
import type { ItemId } from '@vault/shared'
import {
  frontierOf,
  toDocumentIdFromItemId,
  toVaultItemIdFromAutomergeId,
  type DocumentId,
} from './automerge'

describe('automerge utils', () => {
  describe('document IDs', () => {
    // Every stored doc is found by its ID, so changing one loses the doc
    it.each([
      ['item-1', '6vdUPCqaKfLU2g'],
      ['test-item-123', '26SWwmmhWa9ggDfK4tanEsPn'],
      ['V1StGXR8_Z5jdHi6B-myT', 'bgZgmEqk4zHbFzrvXTcubxoP3tqBuFSYE4'],
      ['3f2a9c1e-7b64-4d0e-9f53-0c8d1b7a2e46', '3Z8Jz7aYUjuVnSVrzWqWBirVfpgn3DxanzaaxP6uhzn3wkVarZhLK4y'],
      ['settings-account-1', 'YKYuMDt6AtMx5fVeD1ZXXUk4KoFQik'],
      ['Zoë 🐑', '8XtqWuT8zT8C6xCXrM'],
      ['\0\0a', '11C33fie4'],
      ['', '3QJmnh'],
    ])('stores %j under %s', (itemId, documentId) => {
      expect(toDocumentIdFromItemId(itemId as ItemId)).toBe(documentId)
      expect(toVaultItemIdFromAutomergeId(documentId as DocumentId)).toBe(itemId)
    })

    it('gives the IDs that automerge-repo does, which older builds stored docs under', () => {
      assert(property(string({ unit: 'binary' }), itemId => {
        const binary = new TextEncoder().encode(itemId) as BinaryDocumentId
        expect(toDocumentIdFromItemId(itemId as ItemId)).toBe(interpretAsDocumentId(stringifyAutomergeUrl(binary)))
      }))
    })

    it('returns IDs it did not encode as they are', () => {
      const notUtf8 = bs58check.encode(new Uint8Array([0xff, 0xfe, 0xfd]))
      for (const id of ['', 'unknown-id', 'abc-xyz', notUtf8]) {
        expect(toVaultItemIdFromAutomergeId(id as DocumentId)).toBe(id)
      }
    })
  })

  describe('frontierOf', () => {
    /** A root change, then two branches from it on different actors, merged into one doc */
    function divergentHistories() {
      const root = Automerge.change(Automerge.init<Record<string, number>>({ actor: 'aa' }), doc => { doc.root = 1 })
      let left = Automerge.change(Automerge.clone(root), doc => { doc.left = 1 })
      const leftMid = Automerge.getHeads(left)
      left = Automerge.change(left, doc => { doc.left = 2 })
      const right = Automerge.change(Automerge.clone(root, { actor: 'bb' }), doc => { doc.right = 1 })
      const merged = Automerge.merge(Automerge.clone(left), right)
      return {
        merged,
        root: Automerge.getHeads(root),
        leftMid,
        left: Automerge.getHeads(left),
        right: Automerge.getHeads(right),
      }
    }

    it('keeps the heads of both branches', () => {
      const { merged, left, right } = divergentHistories()

      expect(frontierOf(merged, [...left, ...right]).sort()).toEqual([...left, ...right].sort())
      expect(frontierOf(merged, [...left, ...right]).sort()).toEqual(Automerge.getHeads(merged).sort())
    })

    it('drops heads that are ancestors of another, in either order', () => {
      const { merged, root, leftMid, left, right } = divergentHistories()

      expect(frontierOf(merged, [...root, ...left])).toEqual(left)
      expect(frontierOf(merged, [...left, ...leftMid, ...root])).toEqual(left)
      expect(frontierOf(merged, [...leftMid, ...right, ...left, ...root]).sort()).toEqual([...left, ...right].sort())
    })

    it('never claims more than it was given', () => {
      const { merged, leftMid, right } = divergentHistories()

      // The branch tip after leftMid is in the doc, but not in the set
      expect(frontierOf(merged, [...leftMid, ...right]).sort()).toEqual([...leftMid, ...right].sort())
    })

    it('drops duplicates and heads the doc lacks', () => {
      const { merged, left } = divergentHistories()
      const unknown = Automerge.getHeads(Automerge.change(Automerge.init<Record<string, number>>(), doc => { doc.x = 1 }))

      expect(frontierOf(merged, [...left, ...left, ...unknown])).toEqual(left)
      expect(frontierOf(merged, [])).toEqual([])
    })
  })
})
