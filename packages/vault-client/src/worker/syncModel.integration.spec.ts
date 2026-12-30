import * as fc from 'fast-check'
import { FRESH_LOG_GAP_MS, SYNC_LOG_TTL_DAYS, type ItemId } from '@vault/shared'
import { fence } from './__test__/crashFence'
import { Device } from './__test__/syncLogHarness'
import { SYNC_TIMEOUTS } from '../shared/syncConfig'
import {
  AdvanceClock,
  assertConverged,
  ChangeSetting,
  commandArbitrary,
  Crash,
  Create,
  createWorld,
  DamageSnapshot,
  Delete,
  destroyWorld,
  Edit,
  FailStateSave,
  Idle,
  LoseResponse,
  Poll,
  PollWithFailedDocWrites,
  PollWithHiddenRow,
  quiesce,
  ReadDamagedRow,
  Recover,
  LoseRow,
  ManifestSync,
  ManifestSyncWithFailedFetch,
  ManifestSyncWithFastClock,
  ExpireLog,
  SetOnline,
  SetQuota,
  ReplaceFromServer,
  ReplaceWithFailedFetch,
  ReceiveKeys,
  Reencrypt,
  RotateKey,
  runScenario,
  SwitchTab,
  UploadSnapshots,
  type Model,
  type World,
} from './__test__/syncModel'

const DAY = 24 * 60 * 60 * 1000
/** Past the puller's debounce on saving the log cursor */
const LOG_CURSOR_SAVE_DELAY_MS = 1500

/**
 * Random operations on several devices sharing one server, then a check that they converged and lost
 * nothing (see `__test__/syncModel.ts`). A failure prints the seed and path that replay it, and the
 * shrunk list of operations.
 *
 * - `SYNC_MODEL_SEED`, `SYNC_MODEL_PATH` and `SYNC_MODEL_REPLAY_PATH` (the `replayPath` in the
 *   counterexample) replay a reported failure.
 * - `SYNC_MODEL_RUNS` runs more (or fewer) random scenarios.
 * - `SYNC_MODEL_TIME_LIMIT_MS` limits the whole property, both its runs and any shrinking. Reaching it
 *   fails the property, so the default grows with the number of runs.
 *
 * CI runs this file in its own job (`yarn test:sync-model`) with the fixed seed below, so a PR only
 * fails on scenarios that already passed on master. The nightly Sync Model Exploration workflow
 * tries a random seed with many more runs.
 */
const DEVICES = 3
const SEED = Number(process.env.SYNC_MODEL_SEED ?? 0x5eed)
const PATH = process.env.SYNC_MODEL_PATH
const REPLAY_PATH = process.env.SYNC_MODEL_REPLAY_PATH
const RUNS = Number(process.env.SYNC_MODEL_RUNS ?? 20)
/**
 * A scenario takes about a second on a CI runner, so healthy runs finish well inside this. Shrinking
 * re-runs whole scenarios, so it stops here too, and reports the smallest failure it has.
 */
const TIME_LIMIT = Number(process.env.SYNC_MODEL_TIME_LIMIT_MS ?? 2 * 60 * 1000 + RUNS * 5 * 1000)
/** Only a backstop, since fast-check stops at the limit above and says what it found */
const TIMEOUT = TIME_LIMIT + 60 * 1000

describe('sync model', () => {
  /** The property's latest scenario. At the time limit, fast-check stops waiting for it but it runs on. */
  let latestScenario: Promise<unknown> = Promise.resolve()

  // Tests share the clock and storage, so a scenario still running would break the tests after it. A hook
  // waits, not the test, so that a scenario that hangs can't hide what the property reported.
  afterEach(async () => {
    await latestScenario
  }, 60_000)

  it('converges, losing nothing a device stored, whatever the devices do', { timeout: TIMEOUT }, async () => {
    const commands = fc.commands([commandArbitrary(DEVICES)], { maxCommands: 60, size: 'max', replayPath: REPLAY_PATH })
    // Each scenario checks itself, and throws (failing the property) if anything didn't converge
    await expect(fc.assert(
      fc.asyncProperty(commands, scenario => {
        const run = runScenario(DEVICES, scenario)
        latestScenario = run.catch(() => {})
        return run
      }),
      {
        seed: SEED,
        path: PATH,
        numRuns: RUNS,
        plugins: [fc.interruptAfterTimeLimit(TIME_LIMIT, { failOnInterrupt: true })],
      },
    )).resolves.toBeUndefined()
  })

  it('converges through tab switches, a lost response and failed saves', { timeout: 60_000 }, async () => {
    // Every command the random runs pick from only rarely, in one fixed scenario. It checks itself.
    await expect(runScenario(2, [
      new Create(0),
      new Poll(0),
      new Edit(0, 0),
      new SwitchTab(0, true),
      new Create(0),
      new LoseResponse(),
      new Poll(0),
      new FailStateSave(0),
      new Poll(0),
      new Edit(0, 1),
      new SwitchTab(0, false),
      new Edit(0, 0),
      new Poll(0),
      new UploadSnapshots(0),
      new Poll(1),
      new Edit(1, 1),
      new SwitchTab(1, true),
      new Crash(1, 'none', 0),
      new Poll(1),
      new Edit(0, 0),
      new PollWithFailedDocWrites(0, 'poll'),
      new Crash(0, 'none', 0),
      new PollWithFailedDocWrites(1, 'manifestSync'),
      new Idle(),
      new Crash(1, 'none', 0),
    ])).resolves.toBeUndefined()
  })

  it('converges when rows come into view after later ones', { timeout: 60_000 }, async () => {
    await expect(runScenario(2, [
      new Create(0),
      new Poll(0),
      new Poll(1),
      // Between another device's two rows, before this device's own push, then after a crash
      new PollWithHiddenRow(1, 0, 0),
      new Edit(1, 0),
      new PollWithHiddenRow(1, 0, 3),
      new Crash(1, 'none', 0),
      new PollWithHiddenRow(1, 0, 1),
      new UploadSnapshots(1),
      new Poll(1),
      new Poll(0),
    ])).resolves.toBeUndefined()
  })

  // Replacing the copy fetched only the snapshot, and the log cursor had moved past the edit's row
  it('keeps an edit only the log holds when its item is replaced from the server', { timeout: 60_000 }, async () => {
    await expect(runScenario(2, [
      new Create(0),
      new Poll(0),
      new UploadSnapshots(0),
      new Edit(0, 0),
      new Poll(0),
      new ReplaceFromServer(0, 0),
      new Poll(1),
      new ReplaceFromServer(1, 0),
    ])).resolves.toBeUndefined()
  })

  // The log restored the item without B's lost row, and the same poll uploaded that over the snapshot
  it.each(['nothing', 'restart', 'crash'] as const)(
    'keeps what only the snapshot holds when an item is replaced but its fetch fails, then %s',
    { timeout: 60_000 },
    async then => {
      await expect(runScenario(2, [
        new Create(0),
        new Poll(0),
        new Poll(1),
        new Edit(1, 0),
        new Poll(1),
        new UploadSnapshots(1),
        new Poll(0),
        new Edit(0, 0),
        new Poll(0),
        new LoseRow(1),
        new ReplaceWithFailedFetch(0, 0, then),
      ])).resolves.toBeUndefined()
    },
  )

  // Catch-up counted as done without B's snapshot, and the device's next upload replaced it
  it('keeps what only the snapshot holds when catch-up can\'t fetch it', { timeout: 60_000 }, async () => {
    await expect(runScenario(2, [
      new Create(0),
      new Poll(0),
      new UploadSnapshots(0),
      new Poll(1),
      new SetOnline(0, false),
      new Edit(1, 0),
      new Poll(1),
      new UploadSnapshots(1),
      new ExpireLog(),
      new SetOnline(0, true),
      new ManifestSyncWithFailedFetch(0, 0),
    ])).resolves.toBeUndefined()
  })

  // The device's snapshot lacked the change in the row it couldn't open, and replaced the one that had it
  it('keeps a change under a key the device gets late', { timeout: 60_000 }, async () => {
    await expect(runScenario(2, [
      new Create(0),
      new Poll(0),
      new UploadSnapshots(0),
      new Poll(1),
      new RotateKey(0),
      new Edit(0, 0),
      new Poll(0),
      new UploadSnapshots(0),
      new Edit(1, 0),
      new Poll(1),
      new UploadSnapshots(1),
      new Poll(1),
      new Crash(1, 'none', 0),
      new UploadSnapshots(1),
      new ReceiveKeys(1),
      new Poll(1),
    ])).resolves.toBeUndefined()
  })

  it('re-encrypts every snapshot, whatever happens during the run', { timeout: 60_000 }, async () => {
    await expect(runScenario(2, [
      new Create(0),
      new Create(1),
      new Create(0),
      new Poll(0),
      new Poll(1),
      new Poll(0),
      new UploadSnapshots(0),
      new Reencrypt(0, true),
      // The other device doesn't have the new key yet
      new Reencrypt(0, true, 'never', { when: 'upload', device: 1, change: 'edit', item: 0 }),
      new Reencrypt(1, false),
      new ReceiveKeys(1),
      new Reencrypt(1, true, 'never', { when: 'poll', device: 0, change: 'delete', item: 1 }),
      new Reencrypt(1, true, 'never', { when: 'upload', device: 1, change: 'edit', item: 0 }),
      new Reencrypt(0, false, 'never', { when: 'upload', device: 1, change: 'rotateKey', item: 2 }),
      new SetOnline(0, false),
      new Reencrypt(0, false),
    ])).resolves.toBeUndefined()
  })

  it.each(['disconnect', 'crash'] as const)(
    'finishes a re-encryption after a %s part way through its upload',
    { timeout: 60_000 },
    async stop => {
      await expect(runScenario(2, [
        new Create(0),
        new Create(0),
        new Create(0),
        new UploadSnapshots(0),
        new Poll(1),
        new Reencrypt(0, true, stop, { when: 'upload', device: 1, change: 'edit', item: 2 }),
        new Reencrypt(0, false),
        new Reencrypt(0, true, stop),
      ])).resolves.toBeUndefined()
    },
  )

  it('re-encrypts an item once its snapshot has merged, when it couldn\'t during the run', { timeout: 60_000 }, async () => {
    await expect(runScenario(2, [
      new Create(0),
      new Create(0),
      new Poll(0),
      new UploadSnapshots(0),
      new Poll(1),
      // The server refuses the run's snapshot of the item, since it now has the other device's
      new Reencrypt(0, true, 'never', { when: 'upload', device: 1, change: 'edit', item: 0, isUnfetchable: true }),
    ])).resolves.toBeUndefined()
  })

  // The time of that sync was trusted, so nothing but the log ran until real time caught up with it
  it('keeps running manifest syncs after a clock that was ahead is put right', { timeout: 60_000 }, async () => {
    await expect(runScenario(2, [
      new Create(0),
      new Poll(0),
      new Poll(1),
      new Edit(1, 0),
      new Poll(1),
      new ManifestSyncWithFastClock(0),
      new Edit(0, 0),
      new Poll(0),
    ])).resolves.toBeUndefined()
  })

  // A crash lost an acknowledged edit from its author's doc, whose log cursor had moved past the row
  it('keeps an acknowledged edit through a crash', { timeout: 60_000 }, async () => {
    await expect(runScenario(1, [
      new Create(0),
      new Poll(0),
      new Edit(0, 0),
      new Poll(0),
      new Idle(),
      new Crash(0, 'none', 0),
    ])).resolves.toBeUndefined()
  })

  // The startup audit left quarantined items out, so nothing uploaded what this one owed
  it('uploads an edit to a quarantined item after a restart', { timeout: 60_000 }, async () => {
    await expect(runScenario(2, [
      new Create(0),
      new Poll(0),
      new Poll(1),
      new ReadDamagedRow(1, 0, 0, 0, 'merged'),
      new Recover('editAndRestart', 0),
    ])).resolves.toBeUndefined()
  })

  it('uploads an edit over a damaged snapshot after a restart', { timeout: 60_000 }, async () => {
    await expect(runScenario(2, [
      new Create(0),
      new Poll(0),
      new Poll(1),
      new ReadDamagedRow(1, 0, 0, 0, 'unseen'),
      new DamageSnapshot(0),
      new ManifestSync(1),
      new Recover('editAndRestart', 0),
    ])).resolves.toBeUndefined()
  })

  // "Overwrite with local cache" counted whatever version it learnt of next as the one the user gave up on
  it('merges a snapshot the user hadn\'t been told of when overwriting', { timeout: 60_000 }, async () => {
    await expect(runScenario(2, [
      new Create(0),
      new Poll(0),
      new Poll(1),
      new ReadDamagedRow(1, 0, 0, 0, 'unseen'),
      new Recover('overwrite', 0),
      new UploadSnapshots(1),
      new Poll(1),
    ])).resolves.toBeUndefined()
  })

  // Found by the property (seed 1). The device uploads during the overwrite itself, over the version the
  // user gave up on, and the model wrongly called that a loss
  it('lets a device upload during an overwrite of the version it was told of', { timeout: 60_000 }, async () => {
    await expect(runScenario(3, [
      new Create(2),
      new ReadDamagedRow(0, 2, 25, 25, 'unseen', 'editAndRestart'),
      new ManifestSyncWithFailedFetch(0, 4),
      new Recover('overwrite', 11),
    ])).resolves.toBeUndefined()
  })

  // Nothing cleared the entry once the item was deleted
  it('clears the quarantine of an item another device deleted, from a manifest', { timeout: 60_000 }, async () => {
    await expect(runScenario(2, [
      new Create(0),
      new UploadSnapshots(0),
      new SetQuota('log', true),
      new Delete(0, 0),
      new Poll(1),
      new ReplaceWithFailedFetch(1, 0, 'crash'),
      new AdvanceClock(SYNC_TIMEOUTS.manifestSyncInterval),
    ])).resolves.toBeUndefined()
  })

  // Its item was never fetched, so the device didn't learn of the delete and told the user after a day
  it('fetches the item of a row that waited for its key and then lacks earlier changes', { timeout: 60_000 }, async () => {
    await expect(runScenario(2, [
      new Create(0),
      new RotateKey(0),
      new Poll(0),
      new Delete(0, 0),
      new ExpireLog(),
      new ManifestSync(0),
      new Poll(1),
      new AdvanceClock(3 * DAY),
      new Poll(1),
    ])).resolves.toBeUndefined()
  })

  describe('regressions', () => {
    let world: World | undefined
    const observers: Device[] = []

    afterEach(async () => {
      if (world) await destroyWorld(world, observers.splice(0))
      world = undefined
    })

    /** Device A creates an item and syncs, then the log expires, so only the snapshot holds it */
    async function snapshotOnlyItem() {
      const setup = await createWorld(1)
      world = setup.real
      const [a] = world.devices
      const itemId = await a.create('item-1')
      await a.sync()
      world.server.expireLog()
      world.clockOffset += FRESH_LOG_GAP_MS
      const b = await new Device('device-b', world.server, world.keys).start()
      world.devices.push(b)
      return { setup, a, b, itemId }
    }

    it('stores a hydrated doc before recording its base version', async () => {
      const { setup, a, b, itemId } = await snapshotOnlyItem()
      // B catches up from the snapshot, and dies just after hydration records its version
      const state = b.services.itemSyncState
      const recordMerged = state.recordMerged.bind(state)
      const spy = vi.spyOn(state, 'recordMerged').mockImplementation(async merged => {
        await recordMerged(merged)
        fence(b.name)
      })
      await b.poll()
      expect(spy).toHaveBeenCalledWith([expect.objectContaining({ itemId, version: 1 })])
      await b.crash()
      await b.start()
      // The doc reached storage first
      expect(await b.liveIds()).toEqual([itemId])
      expect(await b.heads(itemId)).toEqual(await a.heads(itemId))

      await quiesce(world!, setup.model)
      await assertConverged(world!, setup.model, observers)
    })

    it('fetches a hydrated snapshot again after a crash before its doc was stored', async () => {
      const { setup, a, b, itemId } = await snapshotOnlyItem()
      // B catches up from the snapshot, and dies as hydration starts to store the doc
      const docStore = b.services.docStore
      const flushToStorage = docStore.flushToStorage.bind(docStore)
      const spy = vi.spyOn(docStore, 'flushToStorage').mockImplementation(async ids => {
        if (ids.includes(itemId)) fence(b.name)
        await flushToStorage(ids)
      })
      await b.poll()
      expect(spy).toHaveBeenCalledWith([itemId])
      await b.crash()
      await b.start()
      // Nothing says B has the item, so the next manifest sync fetches it
      expect(await b.heads(itemId)).toBeNull()
      expect(b.services.itemSyncState.getBaseVersion(itemId)).toBe(0)

      await quiesce(world!, setup.model)
      expect(await b.heads(itemId)).toEqual(await a.heads(itemId))
      await assertConverged(world!, setup.model, observers)
    })

    /** Two devices that both hold one item, which the model knows A stored */
    async function sharedItem() {
      const setup = await createWorld(2)
      world = setup.real
      const [a, b] = world.devices
      const itemId = await a.create('item-1')
      await a.sync()
      await b.sync()
      setup.model.items.push(itemId)
      setup.model.durableCreates.add(itemId)
      return { setup, world, a, b, itemId }
    }

    function recordStoredEdit(model: Model, itemId: ItemId, key: string): void {
      model.durableEdits.set(itemId, new Set([...(model.durableEdits.get(itemId) ?? []), key]))
    }

    it('never moves server heads back to a stale snapshot it hydrates', async () => {
      const { setup, world: w, a, b, itemId } = await sharedItem()
      await a.edit(itemId, { e1: 1 })
      await a.poll()
      await a.uploadSnapshots()
      recordStoredEdit(setup.model, itemId, 'e1')
      const pushedHeads = a.services.itemSyncState.getServerHeads(itemId)
      expect(pushedHeads).toEqual(await a.heads(itemId))

      // B, on a build that sends no base versions, uploads a later snapshot that lacks A's edit, and A
      // merges it before pulling B's row
      w.server.hiddenSeqs.add(w.server.head)
      try {
        await b.edit(itemId, { e2: 2 })
        await b.poll()
        await w.server.withoutBaseVersions(() => b.uploadSnapshots())
        recordStoredEdit(setup.model, itemId, 'e2')
        w.server.hiddenSeqs.add(w.server.head)
        await a.manifestSync()
      } finally {
        w.server.hiddenSeqs.clear()
      }
      expect(await a.read(itemId)).toMatchObject({ e1: 1, e2: 2 })

      // A's server heads cover its edit and the snapshot, so it has nothing to send again
      expect([...a.services.itemSyncState.getServerHeads(itemId)].sort()).toEqual([...(await a.heads(itemId))!].sort())
      const pollLog = vi.spyOn(w.server, 'pollLog')
      await a.poll()
      expect(pollLog.mock.calls.flatMap(([input]) => input.push)).toEqual([])

      await quiesce(w, setup.model)
      await assertConverged(w, setup.model, observers)
    })

    it('stores pulled docs before the log cursor moves past them', async () => {
      const { setup, world: w, a, b, itemId } = await sharedItem()
      await a.edit(itemId, { e1: 1 })
      await a.poll()
      recordStoredEdit(setup.model, itemId, 'e1')

      // B's doc store fails (a full disk, say) while it pulls the edit and its cursor save comes due
      const saveDoc = vi.spyOn(b.services.docStorage, 'save').mockRejectedValue(new Error('disk full'))
      await b.poll()
      expect(await b.read(itemId)).toMatchObject({ e1: 1 })
      await new Promise(resolve => setTimeout(resolve, LOG_CURSOR_SAVE_DELAY_MS))
      expect(saveDoc).toHaveBeenCalled()
      await b.crash()
      await b.start()

      // The cursor stayed before the row, so the next poll pulls it again
      expect(b.services.puller.cursor).toBeLessThan(w.server.head)
      await b.poll()
      expect(await b.heads(itemId)).toEqual(await a.heads(itemId))

      await quiesce(w, setup.model)
      await assertConverged(w, setup.model, observers)
    })

    it('keeps a lost row\'s manifest sync due, failing polls, until one fetches the manifest', async () => {
      const { setup, world: w, a, b, itemId } = await sharedItem()
      await a.edit(itemId, { e1: 1 })
      await a.poll()
      await a.edit(itemId, { e2: 2 })
      await a.poll()
      recordStoredEdit(setup.model, itemId, 'e1')
      recordStoredEdit(setup.model, itemId, 'e2')
      w.server.loseRow(w.server.head - 1)
      // The row after the gap is old enough that the missing one can't still be in flight
      w.clockOffset += FRESH_LOG_GAP_MS

      const fetchManifest = vi.spyOn(w.server, 'fetchManifest').mockImplementation(() => {
        throw new Error('manifest unavailable')
      })
      const recoveryDue = () => b.services.manifestSyncManager.getDueAt(0) === 0
      expect(await b.poll()).toBe('failure')
      expect(recoveryDue()).toBe(true)
      expect(await b.poll()).toBe('failure')
      expect(recoveryDue()).toBe(true)

      fetchManifest.mockRestore()
      expect(await b.poll()).toBe('success')
      expect(recoveryDue()).toBe(false)

      await quiesce(w, setup.model)
      await assertConverged(w, setup.model, observers)
    })

    it('never resurrects an item when a late snapshot races its pulled delete', async () => {
      const { setup, world: w, a, b, itemId } = await sharedItem()
      await a.edit(itemId, { e1: 1 })
      await b.edit(itemId, { deleted: true })
      await b.sync()
      setup.model.durableDeletes.add(itemId)

      // A pushes its edit and uploads its live snapshot before it can see the delete
      const deleteSeq = w.server.head
      w.server.hiddenSeqs.add(deleteSeq)
      await a.poll()
      await a.uploadSnapshots()
      w.server.hiddenSeqs.clear()

      await quiesce(w, setup.model)
      expect(await a.liveIds()).not.toContain(itemId)
      expect(await b.liveIds()).not.toContain(itemId)
      await assertConverged(w, setup.model, observers)
    })

    // Found by the property (seed 24301, path 12:3:4:4:7:9:14:19:20:14:14, replay path AAArA///B:qH).
    // A parks C's delete row, whose create row expired, and the server's tombstone has no snapshot to
    // supply it, so the ItemReconciler must drop the row once the item is a tombstone, not quarantine it.
    it('quarantines nothing when an item\'s create row expires before its delete is pushed', async () => {
      const setup = await createWorld(3)
      world = setup.real
      const [a, , c] = world.devices
      const itemId = await c.create('item-1')
      setup.model.items.push(itemId)
      await c.poll()
      await c.edit(itemId, { deleted: true })
      world.clockOffset += SYNC_LOG_TTL_DAYS * DAY
      world.server.expireLog()
      await a.poll()

      await quiesce(world, setup.model)
      expect(await a.quarantined()).toEqual([])
      await assertConverged(world, setup.model, observers)
    })

    // Found by the property (seed 24301, path 10:4:4:2:4:4:23:28:30:5:17:1:4:7:7, replay path
    // 5AFABA/OABA//u:VrD). Creating an item stored its index entry at once but left its doc to a
    // later save, so a crash in between left C listing an item it had no doc for.
    it('never indexes a created item whose doc a crash lost', async () => {
      const setup = await createWorld(3)
      world = setup.real
      const [a, , c] = world.devices
      const itemId = await c.create('item-1')
      await c.crash()
      await c.start()
      // The create counts as stored once it returns, so the item survives the crash
      expect(await c.liveIds()).toEqual([itemId])
      expect(await c.heads(itemId)).not.toBeNull()
      setup.model.items.push(itemId)
      setup.model.durableCreates.add(itemId)
      await a.poll()

      await quiesce(world, setup.model)
      expect(await a.liveIds()).toEqual([itemId])
      await assertConverged(world, setup.model, observers)
    })

    // The first settings write creates the settings document. Its index entry and pending mark were
    // stored at once but the doc was left to a later save, so a crash in between left a listed doc
    // with no data, which was quarantined, and the setting was lost.
    it('keeps the first settings change through a crash', { timeout: 60_000 }, async () => {
      await expect(runScenario(2, [
        new ChangeSetting(0),
        new Crash(0, 'none', 0),
      ])).resolves.toBeUndefined()
    })

    it('never indexes a settings document that a crash kept from storage', async () => {
      const setup = await createWorld(1)
      world = setup.real
      const [a] = world.devices
      const docStore = a.services.docStore
      const flushToStorage = docStore.flushToStorage.bind(docStore)
      const spy = vi.spyOn(docStore, 'flushToStorage').mockImplementation(async ids => {
        fence(a.name)
        await flushToStorage(ids)
      })
      await a.changeSettings({ e1: 1 })
      expect(spy).toHaveBeenCalledWith([a.settingsId])
      await a.crash()
      await a.start()
      expect(await a.liveIds()).toEqual([])
      // Marked first, so that no doc is stored without one. The push finds nothing to send, and clears the mark.
      expect(await a.pending()).toEqual([a.settingsId])
      await a.poll()
      expect(await a.pending()).toEqual([])

      await quiesce(world, setup.model)
      await assertConverged(world, setup.model, observers)
    })

    // Found by the property (seed 31337, path 12:10:11:21, replay path BAABCACB//x:Vd). Deleting an
    // item stored its tombstone in the index at once but left the doc's delete to a later save,
    // so a frozen tab's close left C with a tombstone over a live doc. Every manifest sync then
    // uploaded that live doc, since the server's copy wasn't deleted, and nothing ever settled.
    it('never tombstones an item whose delete a crash lost', async () => {
      const setup = await createWorld(3)
      world = setup.real
      const [a, , c] = world.devices
      const itemId = await c.create('item-1')
      setup.model.items.push(itemId)
      setup.model.durableCreates.add(itemId)
      await c.edit(itemId, { deleted: true })
      await c.takeOver({ clean: false })
      // The delete counts as stored once it returns, so the item stays deleted through the crash
      expect(await c.liveIds()).toEqual([])
      expect(await c.read(itemId)).toMatchObject({ deleted: true })
      setup.model.durableDeletes.add(itemId)
      await a.poll()

      await quiesce(world, setup.model)
      expect(await a.liveIds()).toEqual([])
      await assertConverged(world, setup.model, observers)
    })

    // Found by the property with deletes weighted up (seed 1, path 0:3:3:4:6:7:14:8:8:6:5:5, replay
    // path FjB/s:a). Deleting an item stored its index tombstone at once but left the doc's delete to
    // a later save, so a crash in between left a tombstone over a live doc. Manifest sync
    // then pushed a live snapshot every round, and the server's version climbed for good.
    it('converges when a crash follows a delete', { timeout: 60_000 }, async () => {
      await expect(runScenario(3, [
        new Create(0),
        new Delete(0, 0),
        new Crash(0, 'none', 0),
        new Create(0),
      ])).resolves.toBeUndefined()
    })

    // Found by the nightly exploration (seed 435864965, path 88:4:6:6:7, replay path CABBFAm:VB).
    // Saving an acknowledged push's server heads failed, and so did the one debounced retry, so the
    // device kept the item's pending mark for good: every push found nothing to send but unsaved heads.
    it('clears a pending mark once its server heads save, after two failed saves', { timeout: 60_000 }, async () => {
      await expect(runScenario(3, [
        new FailStateSave(0),
        new Create(0),
        new FailStateSave(0),
      ])).resolves.toBeUndefined()
    })

    // A device whose build tombstoned the index before storing the delete may already hold a
    // tombstone over a live doc. Such a build is below level 4, so the device goes through the
    // migration app, where the tombstone, which is terminal, makes the delete reach the server.
    it('deletes a live doc the index has tombstoned', async () => {
      const setup = await createWorld(3)
      world = setup.real
      const [a, b] = world.devices
      const itemId = await a.create('item-1')
      setup.model.items.push(itemId)
      await a.sync()
      await b.poll()
      await a.services.indexManager.removeItemIds([itemId])
      expect(await a.read(itemId)).not.toMatchObject({ deleted: true })
      setup.model.durableDeletes.add(itemId)
      await a.rewindToOldBuild()
      await a.start()

      await quiesce(world, setup.model)
      expect(await a.read(itemId)).toMatchObject({ deleted: true })
      expect(await b.liveIds()).toEqual([])
      await assertConverged(world, setup.model, observers)
    })

    it('keeps an edit whose author never returns, once the log has expired', async () => {
      const { setup, world: w, a, b, itemId } = await sharedItem()
      await a.edit(itemId, { e1: 1 })
      await a.poll()
      await a.stop()
      w.devices = [b]
      await b.poll()
      expect(await b.read(itemId)).toMatchObject({ e1: 1 })
      recordStoredEdit(setup.model, itemId, 'e1')

      // Only B holds the edit once the log has gone, so B must upload it after the author's grace
      w.clockOffset += SYNC_LOG_TTL_DAYS * DAY
      w.server.expireLog()
      await quiesce(w, setup.model)
      expect(w.server.items.get(itemId)?.version).toBeGreaterThan(1)
      // Including an observer that syncs from snapshots alone
      await assertConverged(w, setup.model, observers)
    })
  })
})
