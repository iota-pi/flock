import * as fc from 'fast-check'
import * as Automerge from '@automerge/automerge/slim'
import { FRESH_LOG_GAP_MS, SYNC_LOG_TTL_DAYS, type ItemId } from '@vault/shared'
import type { CryptoResult } from '../../keys/crypto'
import type { Keyring } from '../../keys/Keyring'
import { SYNC_TIMEOUTS } from '../../shared/syncConfig'
import { DEFAULT_SYNC_DOMAIN, type SyncDomain } from '../domain'
import { FakeVaultServer } from './FakeVaultServer'
import { createAccountKeys, createDeviceKeys, Device, installLocalStorage, rotateKey } from './syncLogHarness'

/**
 * A model-based test of the sync engine: random operations on several devices sharing one fake server,
 * then a check that everything converged without losing anything, the invariants docs/sync-design.md
 * argues in prose (S1, S2, tombstones, ack/mark ordering).
 *
 * Each edit writes its own key (`e<n>: n`), so no two edits conflict and the merged doc is known
 * without modelling Automerge's conflict rules.
 */

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const LOG_TTL = SYNC_LOG_TTL_DAYS * DAY
const DEVICE_NAMES = ['device-a', 'device-b', 'device-c', 'device-d'] as const
/**
 * How far ahead a device's wrong clock runs: well past everything the engine waits on, but within the 24 days
 * a timer can hold. The Repo times its saves by the clock, and a longer wait would make it save at once.
 */
const FAST_CLOCK_LEAD = 20 * DAY
const EDIT_KEY = /^e\d+$/
/** The settings the devices sync: the edit keys of a run, which has far fewer commands than this */
const SETTINGS_DOMAIN: SyncDomain = {
  ...DEFAULT_SYNC_DOMAIN,
  syncedMetadataKeys: Array.from({ length: 200 }, (_, i) => `e${i + 1}`),
}
/** Rounds a quiesce may take before the system counts as not converging */
const MAX_QUIESCE_ROUNDS = 8
/**
 * Longer than any run, so that a doc reaches storage only when something stores it, and a crash loses
 * every change the model counts as unstored
 */
const REPO_SAVE_DEBOUNCE_MS = 24 * HOUR
/** Past the debounced saves that run in real time, such as the log cursor's */
const IDLE_MS = 1500

/** What must be true of the system, as far as the operations so far say */
export interface Model {
  readonly deviceCount: number
  /** Every item created, in order */
  items: ItemId[]
  /** Every settings document written. Apart from `items`, because the app never edits or deletes one as an item. */
  settingsDocs: Set<ItemId>
  nextItem: number
  nextEdit: number
  /** What each device has done that it may not have stored yet, so that a crash may lose it */
  unstored: Map<number, Change[]>
  /** Edits that must survive, by item */
  durableEdits: Map<ItemId, Set<string>>
  durableCreates: Set<ItemId>
  durableDeletes: Set<ItemId>
}

type Change =
  | { kind: 'create'; itemId: ItemId }
  | { kind: 'edit'; itemId: ItemId; key: string }
  | { kind: 'delete'; itemId: ItemId }

/** The system under test: one fake server, the devices on it, and the clock they all read */
export interface World {
  server: FakeVaultServer
  /** Every key the account has */
  keys: Keyring
  /** Items whose snapshot was replaced by one that lacks some of it, by a build that sends base versions */
  lossyReplacements: string[]
  /** Checks still running on the snapshots uploaded */
  replacementChecks: Promise<void>[]
  /** Each device's active tab, the only one whose engine runs */
  devices: Device[]
  /** Added to real time, to jump the clock forward */
  clockOffset: number
  /** How far ahead of the server's clock the devices' is, while one whose clock is wrong runs */
  deviceClockLead: number
}

type SyncCommand = fc.AsyncCommand<Model, World>

// Read once, before any test spies on `Date.now`
const realStart = Date.now()
const perfStart = performance.now()

/** Time runs on as it really does, plus every jump the world has made */
function now(world: World): number {
  return realStart + (performance.now() - perfStart) + world.clockOffset
}

/** Waits for the work an operation left running in the background (writes, fire-and-forget calls) */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 0))
  }
}

/** Runs an operation as `device`, with the server answering it only if the device is online */
async function as<T>(world: World, device: Device, operation: () => Promise<T>): Promise<T> {
  world.server.isDown = !device.isOnline
  try {
    const result = await operation()
    await settle()
    return result
  } finally {
    world.server.isDown = false
  }
}

function deviceName(index: number): string {
  return DEVICE_NAMES[index]
}

function record(model: Model, device: number, change: Change): void {
  const list = model.unstored.get(device) ?? []
  list.push(change)
  model.unstored.set(device, list)
}

/** The device's changes (to `itemIds`, or all of them) are in its storage now, so nothing may lose them */
function markStored(model: Model, device: number, itemIds?: ItemId[]): void {
  const isStored = (change: Change) => !itemIds || itemIds.includes(change.itemId)
  const changes = model.unstored.get(device) ?? []
  for (const change of changes.filter(isStored)) {
    if (change.kind === 'create') model.durableCreates.add(change.itemId)
    if (change.kind === 'delete') model.durableDeletes.add(change.itemId)
    if (change.kind === 'edit') {
      const keys = model.durableEdits.get(change.itemId) ?? new Set()
      keys.add(change.key)
      model.durableEdits.set(change.itemId, keys)
    }
  }
  const rest = changes.filter(change => !isStored(change))
  if (rest.length > 0) {
    model.unstored.set(device, rest)
  } else {
    model.unstored.delete(device)
  }
}

/**
 * Runs an operation as the device (see `as`), and counts the changes to each item whose mark
 * it cleared as stored: a push clears a mark only once the item's doc is stored, since nothing would
 * bring an acknowledged change back to the device after that
 */
async function asDevice<T>(model: Model, world: World, device: number, operation: (active: Device) => Promise<T>): Promise<T> {
  const active = world.devices[device]
  const before = await active.pending()
  const result = await as(world, active, () => operation(active))
  const after = new Set(await active.pending())
  markStored(model, device, before.filter(itemId => !after.has(itemId)))
  return result
}

/** The items the device has changed but may not have stored */
function unstoredItems(model: Model, device: number): ItemId[] {
  return Array.from(new Set((model.unstored.get(device) ?? []).map(change => change.itemId)))
}

/**
 * Checks each live snapshot the server lets replace another, except from an old build: it must hold
 * everything the one it replaces does, whatever the device was missing. Deletes replace anything.
 */
function watchReplacements(world: World): void {
  const { server } = world
  const putSnapshots = server.putSnapshots.bind(server)
  vi.spyOn(server, 'putSnapshots').mockImplementation(input => {
    const before = new Map(Array.from(server.items, ([itemId, { snapshot }]) => [itemId as string, snapshot]))
    const response = putSnapshots(input)
    if (server.ignoresBaseVersions) return response
    const stored = new Set<string>(response.results.map(({ itemId }) => itemId))
    for (const { itemId, snapshot, deleted } of input.snapshots) {
      const replaced = before.get(itemId)
      if (stored.has(itemId) && snapshot && !deleted && replaced) {
        world.replacementChecks.push(checkReplacement(world, itemId, [replaced, snapshot]))
      }
    }
    return response
  })
}

async function checkReplacement(world: World, itemId: string, payloads: CryptoResult[]): Promise<void> {
  const [older, newer] = await Promise.all(payloads.map(async payload => (
    Automerge.load(await world.keys.decryptBytes(payload, itemId))
  )))
  if (!Automerge.hasHeads(newer, Automerge.getHeads(older))) world.lossyReplacements.push(itemId)
}

// ---------------------------------------------------------------------------------------------------
// Commands

abstract class DeviceCommand implements SyncCommand {
  constructor(readonly device: number) {}

  check(model: Readonly<Model>): boolean {
    return this.device < model.deviceCount
  }

  abstract run(model: Model, world: World): Promise<void>
  abstract toString(): string
}

/** Picks an item by an index that shrinks well whatever the number of items */
function pickItem(model: Readonly<Model>, index: number): ItemId {
  return model.items[index % model.items.length]
}

export class Create extends DeviceCommand {
  async run(model: Model, world: World): Promise<void> {
    const device = world.devices[this.device]
    const itemId = `item-${model.nextItem}` as ItemId
    model.nextItem += 1
    await as(world, device, () => device.create(itemId))
    model.items.push(itemId)
    record(model, this.device, { kind: 'create', itemId })
  }

  toString(): string {
    return `create(${deviceName(this.device)})`
  }
}

export class Edit extends DeviceCommand {
  constructor(device: number, readonly item: number) {
    super(device)
  }

  check(model: Readonly<Model>): boolean {
    return super.check(model) && model.items.length > 0
  }

  async run(model: Model, world: World): Promise<void> {
    const device = world.devices[this.device]
    const itemId = pickItem(model, this.item)
    // Only an item the device holds, and hasn't deleted, can be edited
    if (!(await device.liveIds()).includes(itemId)) return
    const key = `e${model.nextEdit}`
    model.nextEdit += 1
    await as(world, device, () => device.edit(itemId, { [key]: model.nextEdit }))
    record(model, this.device, { kind: 'edit', itemId, key })
  }

  toString(): string {
    return `edit(${deviceName(this.device)}, item#${this.item})`
  }
}

/**
 * Changes an account setting, which counts as stored once the change returns. The harness's devices
 * have their own account IDs, so each has its own settings document, which the others sync as an item.
 */
export class ChangeSetting extends DeviceCommand {
  async run(model: Model, world: World): Promise<void> {
    const device = world.devices[this.device]
    const itemId = device.settingsId
    const key = `e${model.nextEdit}`
    model.nextEdit += 1
    await as(world, device, () => device.changeSettings({ [key]: model.nextEdit }))
    model.settingsDocs.add(itemId)
    record(model, this.device, { kind: 'create', itemId })
    record(model, this.device, { kind: 'edit', itemId, key })
    markStored(model, this.device, [itemId])
  }

  toString(): string {
    return `changeSetting(${deviceName(this.device)})`
  }
}

export class Delete extends DeviceCommand {
  constructor(device: number, readonly item: number) {
    super(device)
  }

  check(model: Readonly<Model>): boolean {
    return super.check(model) && model.items.length > 0
  }

  async run(model: Model, world: World): Promise<void> {
    const device = world.devices[this.device]
    const itemId = pickItem(model, this.item)
    if (!(await device.liveIds()).includes(itemId)) return
    await as(world, device, () => device.edit(itemId, { deleted: true }))
    record(model, this.device, { kind: 'delete', itemId })
  }

  toString(): string {
    return `delete(${deviceName(this.device)}, item#${this.item})`
  }
}

export class Poll extends DeviceCommand {
  async run(model: Model, world: World): Promise<void> {
    await asDevice(model, world, this.device, device => device.poll())
  }

  toString(): string {
    return `poll(${deviceName(this.device)})`
  }
}

export class UploadSnapshots extends DeviceCommand {
  async run(model: Model, world: World): Promise<void> {
    await asDevice(model, world, this.device, device => device.uploadSnapshots())
  }

  toString(): string {
    return `uploadSnapshots(${deviceName(this.device)})`
  }
}

export class ManifestSync extends DeviceCommand {
  async run(model: Model, world: World): Promise<void> {
    const device = world.devices[this.device]
    try {
      await asDevice(model, world, this.device, active => active.manifestSync())
    } catch (error) {
      // A device that knows no items yet has no local data to fall back on, so it throws offline
      if (device.isOnline) throw error
    }
  }

  toString(): string {
    return `manifestSync(${deviceName(this.device)})`
  }
}

/** Stores what the device changed, as the Repo's throttled save eventually does */
export class Store extends DeviceCommand {
  async run(model: Model, world: World): Promise<void> {
    const device = world.devices[this.device]
    await device.flushDocs(unstoredItems(model, this.device))
    markStored(model, this.device)
  }

  toString(): string {
    return `store(${deviceName(this.device)})`
  }
}

export class SetOnline extends DeviceCommand {
  constructor(device: number, readonly isOnline: boolean) {
    super(device)
  }

  async run(_model: Model, world: World): Promise<void> {
    world.devices[this.device].setOnline(this.isOnline)
  }

  toString(): string {
    return `${this.isOnline ? 'online' : 'offline'}(${deviceName(this.device)})`
  }
}

/** Closes the app and opens it again, which stores everything first */
export class Restart extends DeviceCommand {
  async run(model: Model, world: World): Promise<void> {
    const device = world.devices[this.device]
    const isOnline = device.isOnline
    await device.restart()
    device.setOnline(isOnline)
    markStored(model, this.device)
  }

  toString(): string {
    return `restart(${deviceName(this.device)})`
  }
}

/**
 * Opens the app as the migration app does for a device that synced before the log: it forgets its
 * server heads and log cursor and marks every item pending (`resetSyncState`), keeping its docs
 */
export class ResetSync extends DeviceCommand {
  async run(model: Model, world: World): Promise<void> {
    const device = world.devices[this.device]
    const isOnline = device.isOnline
    await device.rewindToOldBuild()
    await device.start()
    device.setOnline(isOnline)
    markStored(model, this.device)
  }

  toString(): string {
    return `resetSync(${deviceName(this.device)})`
  }
}

/**
 * Whether the server's snapshot of the item, if it has one, and the rows still in the log hold everything `device` has
 * of it. If not, replacing the device's copy may lose what only it held: an edit it hadn't pushed, or
 * one whose row was lost or expired before a snapshot had it.
 */
async function isHeldByServer(world: World, device: Device, itemId: ItemId): Promise<boolean> {
  const heads = await device.heads(itemId)
  const snapshot = world.server.items.get(itemId)?.snapshot
  if (!heads) return false
  let doc = snapshot
    ? Automerge.load<Record<string, unknown>>(await world.keys.decryptBytes(snapshot, itemId))
    : Automerge.init<Record<string, unknown>>()
  for (const row of world.server.rows.filter(({ itemId: id }) => id === itemId)) {
    doc = Automerge.loadIncremental(doc, await world.keys.decryptBytes(row.encryptedMessage, itemId))
  }
  return Automerge.hasHeads(doc, heads)
}

/**
 * The user replaces the device's copy of an item with the server's, which must bring back everything
 * the server holds, in its snapshot or in the log. A healthy copy stands in for an unreadable one, and
 * the item is left alone where the app would warn of a real loss (see `isHeldByServer`).
 */
export class ReplaceFromServer extends DeviceCommand {
  constructor(device: number, readonly item: number) {
    super(device)
  }

  check(model: Readonly<Model>): boolean {
    return super.check(model) && model.items.length > 0
  }

  async run(model: Model, world: World): Promise<void> {
    const device = world.devices[this.device]
    const itemId = pickItem(model, this.item)
    if (!device.isOnline || !(await device.liveIds()).includes(itemId)) return
    if (!await isHeldByServer(world, device, itemId)) return
    const heads = await device.heads(itemId)
    // Past any fresh gap, before which the server would end the page, and with no response lost on the way, so that
    // this one attempt has to restore the item
    world.clockOffset += FRESH_LOG_GAP_MS
    world.server.loseNextResponse = false
    await device.receiveKeys(world.keys)
    // An unreadable copy never loads, so the device starts again with the doc not in memory
    await device.restart()
    markStored(model, this.device)
    await asDevice(model, world, this.device, active => active.replaceFromServer(itemId))
    const doc = await device.readDoc(itemId)
    if (!doc || !Automerge.hasHeads(doc, heads!)) {
      throw new Error(`Replacing ${itemId} on ${device.name} lost changes the server holds`)
    }
  }

  toString(): string {
    return `replaceFromServer(${deviceName(this.device)}, item#${this.item})`
  }
}

/** The server's snapshot of the item, if it has one */
async function readSnapshot(world: World, itemId: ItemId): Promise<Automerge.Doc<Record<string, unknown>> | undefined> {
  const snapshot = world.server.items.get(itemId)?.snapshot
  return snapshot && Automerge.load<Record<string, unknown>>(await world.keys.decryptBytes(snapshot, itemId))
}

/**
 * The user replaces an item whose snapshot can't be fetched, which fails nothing else. The log may
 * restore the item without what only that snapshot holds, so the device must upload nothing less over it,
 * even after a restart and another edit. Once the fetch works, the device has it all again.
 */
export class ReplaceWithFailedFetch extends DeviceCommand {
  constructor(device: number, readonly item: number, readonly then: 'nothing' | 'restart' | 'crash') {
    super(device)
  }

  check(model: Readonly<Model>): boolean {
    return super.check(model) && model.items.length > 0
  }

  async run(model: Model, world: World): Promise<void> {
    const device = world.devices[this.device]
    const itemId = pickItem(model, this.item)
    if (!device.isOnline || !(await device.liveIds()).includes(itemId)) return
    const snapshot = await readSnapshot(world, itemId)
    if (!snapshot || !await isHeldByServer(world, device, itemId)) return
    const before = Automerge.getHeads(snapshot)
    const heads = (await device.heads(itemId))!
    world.clockOffset += FRESH_LOG_GAP_MS
    world.server.loseNextResponse = false
    await device.receiveKeys(world.keys)
    await device.restart()
    markStored(model, this.device)

    world.server.unfetchable = itemId
    try {
      const isReplaced = await as(world, device, () => device.replaceFromServer(itemId).then(() => true, () => false))
      if (isReplaced) throw new Error(`Replacing ${itemId} on ${device.name} succeeded without its snapshot`)
      if (this.then === 'restart') await device.restart()
      if (this.then === 'crash') {
        await device.crash()
        await device.start()
      }
      if (await device.heads(itemId)) {
        const key = `e${model.nextEdit}`
        model.nextEdit += 1
        await as(world, device, () => device.edit(itemId, { [key]: model.nextEdit }))
        await device.flushDocs([itemId])
        record(model, this.device, { kind: 'edit', itemId, key })
        markStored(model, this.device)
      }
      await as(world, device, () => device.uploadSnapshots())
      // The log may have restored all the snapshot holds, and then the device may replace it with more
      const after = await readSnapshot(world, itemId)
      if (!after || !Automerge.hasHeads(after, before)) {
        throw new Error(`${device.name} replaced the server's snapshot of ${itemId} with one that lacks some of it`)
      }
    } finally {
      world.server.unfetchable = null
    }

    await as(world, device, () => device.manifestSync())
    const doc = await device.readDoc(itemId)
    if (!doc || !Automerge.hasHeads(doc, heads)) {
      throw new Error(`${device.name} never got back what the server holds of ${itemId}`)
    }
  }

  toString(): string {
    return `replaceWithFailedFetch(${deviceName(this.device)}, item#${this.item}, then ${this.then})`
  }
}

/**
 * A manifest sync (maybe catch-up's) can't fetch one item's snapshot, and the user edits the item. The
 * sync showed the device that snapshot, so the device must upload nothing less over it. Quiescing then
 * checks that the device gets it once the fetch works.
 */
export class ManifestSyncWithFailedFetch extends DeviceCommand {
  constructor(device: number, readonly item: number) {
    super(device)
  }

  check(model: Readonly<Model>): boolean {
    return super.check(model) && model.items.length > 0
  }

  async run(model: Model, world: World): Promise<void> {
    const device = world.devices[this.device]
    const itemId = pickItem(model, this.item)
    if (!device.isOnline) return
    world.server.unfetchable = itemId
    try {
      const { manifestSyncManager } = device.services
      const previous = manifestSyncManager.lastResult
      manifestSyncManager.request('now')
      await asDevice(model, world, this.device, active => active.poll())
      // A sync that failed as a whole, as with a lost response, hasn't shown the device the snapshot
      if (manifestSyncManager.lastResult === previous) return
      // Read only now, since the sync first uploads the device's own snapshot
      const snapshot = await readSnapshot(world, itemId)
      if ((await device.liveIds()).includes(itemId)) {
        const key = `e${model.nextEdit}`
        model.nextEdit += 1
        await as(world, device, () => device.edit(itemId, { [key]: model.nextEdit }))
        record(model, this.device, { kind: 'edit', itemId, key })
      }
      await asDevice(model, world, this.device, active => active.uploadSnapshots())
      if (!snapshot || world.server.items.get(itemId)?.deleted) return
      const after = await readSnapshot(world, itemId)
      if (!after || !Automerge.hasHeads(after, Automerge.getHeads(snapshot))) {
        throw new Error(`${device.name} replaced a snapshot of ${itemId} it couldn't fetch with one that lacks some of it`)
      }
    } finally {
      world.server.unfetchable = null
    }
  }

  toString(): string {
    return `manifestSyncWithFailedFetch(${deviceName(this.device)}, item#${this.item})`
  }
}

/**
 * The device runs a manifest sync while its clock is far ahead, and the clock is then put right. The
 * times it recorded meanwhile mustn't hold off its next periodic manifest sync.
 */
export class ManifestSyncWithFastClock extends DeviceCommand {
  async run(model: Model, world: World): Promise<void> {
    const device = world.devices[this.device]
    if (!device.isOnline) return
    world.deviceClockLead = FAST_CLOCK_LEAD
    try {
      await asDevice(model, world, this.device, active => active.manifestSync())
    } finally {
      world.deviceClockLead = 0
    }
    const dueAt = device.services.manifestSyncManager.getDueAt()
    if (dueAt !== undefined && dueAt > Date.now() + SYNC_TIMEOUTS.manifestSyncInterval) {
      throw new Error(`${device.name} won't run a manifest sync until its clock catches up`)
    }
    await asDevice(model, world, this.device, active => active.poll())
  }

  toString(): string {
    return `manifestSyncWithFastClock(${deviceName(this.device)})`
  }
}

type InFlight = 'none' | 'poll' | 'upload' | 'manifestSync'

async function startOperation(device: Device, operation: InFlight): Promise<void> {
  switch (operation) {
    case 'poll': await device.poll(); break
    case 'upload': await device.uploadSnapshots(); break
    case 'manifestSync': await device.manifestSync(); break
    case 'none': break
  }
}

/** The tab dies, maybe in the middle of an operation, and the app is opened again */
export class Crash extends DeviceCommand {
  constructor(device: number, readonly during: InFlight, readonly ticks: number) {
    super(device)
  }

  async run(model: Model, world: World): Promise<void> {
    const device = world.devices[this.device]
    const isOnline = device.isOnline
    world.server.isDown = !isOnline
    const operation = startOperation(device, this.during)
    for (let i = 0; i < this.ticks; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    await device.crash(operation)
    world.server.isDown = false
    // Whatever it hadn't stored may be lost, so nothing more is known of it
    model.unstored.delete(this.device)
    await device.start()
    device.setOnline(isOnline)
  }

  toString(): string {
    const during = this.during === 'none' ? '' : `, during ${this.during} after ${this.ticks} ticks`
    return `crash(${deviceName(this.device)}${during})`
  }
}

/**
 * The user switches to another tab of the app on the device, which takes the account over (see "One
 * active tab" in docs/sync-design.md). The old tab's engine stops, storing what it changed, unless
 * it was frozen and is closed before it handles the takeover (`clean: false`), when whatever it hadn't
 * stored may be lost. The new tab's engine starts on the same storage.
 */
export class SwitchTab extends DeviceCommand {
  constructor(device: number, readonly clean: boolean) {
    super(device)
  }

  async run(model: Model, world: World): Promise<void> {
    await world.devices[this.device].takeOver({ clean: this.clean })
    if (this.clean) {
      markStored(model, this.device)
    } else {
      model.unstored.delete(this.device)
    }
  }

  toString(): string {
    return `switchTab(${deviceName(this.device)}${this.clean ? '' : ', frozen'})`
  }
}

/** The response to the next push is lost: the server appended its rows, but the device sees a network error */
export class LoseResponse implements SyncCommand {
  check(): boolean {
    return true
  }

  async run(_model: Model, world: World): Promise<void> {
    world.server.loseNextResponse = true
  }

  toString(): string {
    return 'loseResponse()'
  }
}

/** The device's next save of its item sync records fails, as on a full disk, and the tab carries on */
export class FailStateSave extends DeviceCommand {
  async run(_model: Model, world: World): Promise<void> {
    world.devices[this.device].failNextStateSave()
  }

  toString(): string {
    return `failStateSave(${deviceName(this.device)})`
  }
}

/**
 * The device's docs can't be written to storage while it polls, as on a full disk, though its other
 * storage carries on. Afterwards writes go through again, and the tab carries on.
 */
export class PollWithFailedDocWrites extends DeviceCommand {
  constructor(device: number, readonly during: Exclude<InFlight, 'none'>) {
    super(device)
  }

  async run(model: Model, world: World): Promise<void> {
    const allowDocWrites = world.devices[this.device].failDocWrites()
    try {
      await asDevice(model, world, this.device, device => startOperation(device, this.during))
    } catch {
      // The operation may throw where a poll reports a failure, and must leave nothing behind either way
    } finally {
      allowDocWrites()
    }
  }

  toString(): string {
    return `pollWithFailedDocWrites(${deviceName(this.device)}, ${this.during})`
  }
}

export class AdvanceClock implements SyncCommand {
  constructor(readonly ms: number) {}

  check(): boolean {
    return true
  }

  async run(_model: Model, world: World): Promise<void> {
    world.clockOffset += this.ms
  }

  toString(): string {
    const name = Object.entries(SYNC_TIMEOUTS).find(([, value]) => value === this.ms)?.[0]
    return `advanceClock(${name ?? `${this.ms}ms`})`
  }
}

/** Time passes beyond the log's TTL, and the server drops the rows that have expired */
export class ExpireLog implements SyncCommand {
  check(): boolean {
    return true
  }

  async run(_model: Model, world: World): Promise<void> {
    world.clockOffset += LOG_TTL
    expireOldRows(world)
  }

  toString(): string {
    return 'expireLog()'
  }
}

function expireOldRows(world: World): void {
  const cutoff = now(world) - LOG_TTL
  const expired = world.server.rows.filter(row => row.createdAt < cutoff)
  if (expired.length > 0) {
    world.server.expireLog(Math.max(...expired.map(row => row.seq)))
  }
}

/** The server loses a row, as it would if the row never became visible */
export class LoseRow implements SyncCommand {
  constructor(readonly row: number) {}

  check(): boolean {
    return true
  }

  async run(_model: Model, world: World): Promise<void> {
    const { rows } = world.server
    if (rows.length === 0) return
    world.server.loseRow(rows[this.row % rows.length].seq)
  }

  toString(): string {
    return `loseRow(#${this.row})`
  }
}

/** The device polls while the newest row isn't visible yet, as part of a transaction may not be */
export class PollWithHiddenHead extends DeviceCommand {
  async run(_model: Model, world: World): Promise<void> {
    const device = world.devices[this.device]
    world.server.hiddenSeqs.add(world.server.head)
    try {
      await as(world, device, () => device.poll())
    } finally {
      world.server.hiddenSeqs.clear()
    }
  }

  toString(): string {
    return `pollWithHiddenHead(${deviceName(this.device)})`
  }
}

/**
 * Another device pushes two new items in one transaction, and the device polls while a row it hasn't
 * read isn't visible yet but a later one is, as when only part of a transaction is visible. The later
 * row may be one this poll pushes. The device must stop before the hidden row.
 */
export class PollWithHiddenRow extends DeviceCommand {
  constructor(device: number, readonly author: number, readonly row: number) {
    super(device)
  }

  check(model: Readonly<Model>): boolean {
    return super.check(model) && this.author < model.deviceCount && this.author !== this.device
  }

  async run(model: Model, world: World): Promise<void> {
    await new Create(this.author).run(model, world)
    await new Create(this.author).run(model, world)
    await new Poll(this.author).run(model, world)
    const device = world.devices[this.device]
    const { puller } = device.services
    // A row a minute old is visible to every read by now
    const unread = world.server.rows.filter(({ seq, createdAt }) => (
      seq > puller.cursor && now(world) - createdAt < FRESH_LOG_GAP_MS
    ))
    const isPushing = (await device.pending()).length > 0
    const hideable = isPushing ? unread : unread.slice(0, -1)
    if (hideable.length === 0) return
    const { seq } = hideable[this.row % hideable.length]
    world.server.hiddenSeqs.add(seq)
    try {
      await asDevice(model, world, this.device, active => active.poll())
    } finally {
      world.server.hiddenSeqs.clear()
    }
    if (puller.cursor >= seq) {
      throw new Error(`${device.name} read past row ${seq} before it was visible`)
    }
  }

  toString(): string {
    return `pollWithHiddenRow(${deviceName(this.device)}, author ${deviceName(this.author)}, #${this.row})`
  }
}

/** The device changes the account's data key, which the other devices don't have until they receive it */
export class RotateKey extends DeviceCommand {
  async run(_model: Model, world: World): Promise<void> {
    await rotateKey(world.keys)
    await world.devices[this.device].receiveKeys(world.keys)
  }

  toString(): string {
    return `rotateKey(${deviceName(this.device)})`
  }
}

export class ReceiveKeys extends DeviceCommand {
  async run(_model: Model, world: World): Promise<void> {
    await world.devices[this.device].receiveKeys(world.keys)
  }

  toString(): string {
    return `receiveKeys(${deviceName(this.device)})`
  }
}

/**
 * Two devices upload snapshots, the second not yet seeing the first one's newest row. With `isOldBuild`,
 * the second sends no base versions, so its snapshots replace whatever the server has.
 */
export class RaceSnapshots implements SyncCommand {
  constructor(readonly first: number, readonly second: number, readonly isOldBuild = false) {}

  check(model: Readonly<Model>): boolean {
    return this.first !== this.second && Math.max(this.first, this.second) < model.deviceCount
  }

  async run(_model: Model, world: World): Promise<void> {
    const first = world.devices[this.first]
    const second = world.devices[this.second]
    await as(world, first, () => first.uploadSnapshots())
    world.server.hiddenSeqs.add(world.server.head)
    try {
      const upload = () => as(world, second, () => second.uploadSnapshots())
      await (this.isOldBuild ? world.server.withoutBaseVersions(upload) : upload())
    } finally {
      world.server.hiddenSeqs.clear()
    }
  }

  toString(): string {
    return `raceSnapshots(${deviceName(this.first)}, ${deviceName(this.second)}${this.isOldBuild ? ', old build' : ''})`
  }
}

/**
 * The account goes over one of its quotas, or back under it, so the server turns pushes (the daily
 * log quota) or snapshot uploads (the storage quota) away. Either defers every outbound write.
 */
export class SetQuota implements SyncCommand {
  constructor(readonly quota: 'log' | 'storage', readonly isOver: boolean) {}

  check(): boolean {
    return true
  }

  async run(_model: Model, world: World): Promise<void> {
    if (this.quota === 'log') {
      world.server.isOverLogQuota = this.isOver
    } else {
      world.server.isOverStorageQuota = this.isOver
    }
  }

  toString(): string {
    return `setQuota(${this.quota}, ${this.isOver ? 'over' : 'under'})`
  }
}

/** Time passes with the app open, so the debounced saves that run in real time (the log cursor's) run */
export class Idle implements SyncCommand {
  check(): boolean {
    return true
  }

  async run(): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, IDLE_MS))
  }

  toString(): string {
    return 'idle()'
  }
}

/** The jumps the clock makes, each past a timeout the engine waits on */
const CLOCK_JUMPS = [
  FRESH_LOG_GAP_MS,
  SYNC_TIMEOUTS.snapshotDebounce,
  SYNC_TIMEOUTS.snapshotMaxWait,
  SYNC_TIMEOUTS.manifestSyncInterval,
  SYNC_TIMEOUTS.pulledChangesGrace,
]

/** The operations a run picks from, weighted towards the everyday ones */
export function commandArbitrary(deviceCount: number): fc.Arbitrary<SyncCommand> {
  const device = fc.nat({ max: deviceCount - 1 })
  const item = fc.nat({ max: 31 })
  return fc.oneof(
    { weight: 6, arbitrary: device.map(d => new Create(d)) },
    { weight: 16, arbitrary: fc.tuple(device, item).map(([d, i]) => new Edit(d, i)) },
    { weight: 1, arbitrary: fc.tuple(device, item).map(([d, i]) => new Delete(d, i)) },
    { weight: 2, arbitrary: device.map(d => new ChangeSetting(d)) },
    { weight: 10, arbitrary: device.map(d => new Poll(d)) },
    { weight: 3, arbitrary: device.map(d => new UploadSnapshots(d)) },
    { weight: 2, arbitrary: device.map(d => new ManifestSync(d)) },
    { weight: 4, arbitrary: device.map(d => new Store(d)) },
    { weight: 1, arbitrary: device.map(d => new SetOnline(d, false)) },
    { weight: 2, arbitrary: device.map(d => new SetOnline(d, true)) },
    { weight: 1, arbitrary: device.map(d => new Restart(d)) },
    { weight: 1, arbitrary: device.map(d => new ResetSync(d)) },
    { weight: 2, arbitrary: fc.tuple(device, item).map(([d, i]) => new ReplaceFromServer(d, i)) },
    {
      weight: 2,
      arbitrary: fc.tuple(device, item, fc.constantFrom<'nothing' | 'restart' | 'crash'>('nothing', 'restart', 'crash'))
        .map(([d, i, then]) => new ReplaceWithFailedFetch(d, i, then)),
    },
    { weight: 2, arbitrary: fc.tuple(device, item).map(([d, i]) => new ManifestSyncWithFailedFetch(d, i)) },
    { weight: 1, arbitrary: device.map(d => new ManifestSyncWithFastClock(d)) },
    {
      weight: 2,
      arbitrary: fc.tuple(
        device,
        fc.constantFrom<InFlight>('none', 'poll', 'upload', 'manifestSync'),
        fc.nat({ max: 20 }),
      ).map(([d, during, ticks]) => new Crash(d, during, ticks)),
    },
    { weight: 2, arbitrary: fc.constantFrom(...CLOCK_JUMPS).map(ms => new AdvanceClock(ms)) },
    { weight: 1, arbitrary: fc.constant(new ExpireLog()) },
    { weight: 1, arbitrary: fc.nat({ max: 63 }).map(row => new LoseRow(row)) },
    { weight: 1, arbitrary: device.map(d => new PollWithHiddenHead(d)) },
    { weight: 2, arbitrary: fc.tuple(device, device, item).map(([d, author, row]) => new PollWithHiddenRow(d, author, row)) },
    { weight: 1, arbitrary: fc.tuple(device, device, fc.boolean()).map(([a, b, isOld]) => new RaceSnapshots(a, b, isOld)) },
    { weight: 1, arbitrary: device.map(d => new RotateKey(d)) },
    { weight: 1, arbitrary: device.map(d => new ReceiveKeys(d)) },
    { weight: 2, arbitrary: fc.tuple(device, fc.boolean()).map(([d, clean]) => new SwitchTab(d, clean)) },
    { weight: 1, arbitrary: fc.constant(new LoseResponse()) },
    { weight: 1, arbitrary: device.map(d => new FailStateSave(d)) },
    {
      weight: 2,
      arbitrary: fc.tuple(device, fc.constantFrom<'poll' | 'upload' | 'manifestSync'>('poll', 'upload', 'manifestSync'))
        .map(([d, during]) => new PollWithFailedDocWrites(d, during)),
    },
    { weight: 1, arbitrary: fc.constant(new Idle()) },
    {
      weight: 2,
      arbitrary: fc.tuple(fc.constantFrom<'log' | 'storage'>('log', 'storage'), fc.boolean())
        .map(([quota, isOver]) => new SetQuota(quota, isOver)),
    },
  )
}

// ---------------------------------------------------------------------------------------------------
// The world

/** A fresh server and fresh devices on fresh storage, every device online and caught up */
export async function createWorld(deviceCount: number): Promise<{ model: Model; real: World }> {
  installLocalStorage()
  const world: World = {
    server: new FakeVaultServer(),
    keys: await createAccountKeys(),
    lossyReplacements: [],
    replacementChecks: [],
    devices: [],
    clockOffset: 0,
    deviceClockLead: 0,
  }
  vi.spyOn(Date, 'now').mockImplementation(() => now(world) + world.deviceClockLead)
  world.server.clock = () => now(world)
  watchReplacements(world)
  for (let i = 0; i < deviceCount; i += 1) {
    world.devices.push(await new Device(deviceName(i), world.server, await createDeviceKeys(world.keys), {
      config: { repoSaveDebounceMs: REPO_SAVE_DEBOUNCE_MS, domain: SETTINGS_DOMAIN },
    }).start())
  }
  for (const device of world.devices) {
    await device.poll()
  }
  const model: Model = {
    deviceCount,
    items: [],
    settingsDocs: new Set(),
    nextItem: 1,
    nextEdit: 1,
    unstored: new Map(),
    durableEdits: new Map(),
    durableCreates: new Set(),
    durableDeletes: new Set(),
  }
  return { model, real: world }
}

export async function destroyWorld(world: World, observers: Device[] = []): Promise<void> {
  world.server.isDown = false
  await Promise.all([...world.devices, ...observers].map(device => (
    device.context?.session.isShutdown === false ? device.stop() : null
  )))
}

/** What the system looks like, in enough detail that two equal fingerprints mean nothing moved */
async function fingerprint(world: World, model: Model): Promise<string> {
  const ids = [...model.items, ...model.settingsDocs]
  const devices = await Promise.all(world.devices.map(async device => ({
    pending: (await device.pending()).sort(),
    heads: await Promise.all(ids.map(async id => (await device.heads(id))?.sort() ?? null)),
  })))
  const server = {
    head: world.server.head,
    items: Array.from(world.server.items.entries()).map(([id, item]) => [id, item.version, item.deleted]),
  }
  return JSON.stringify({ devices, server })
}

/** Every device does everything a device online does, until nothing changes */
async function syncRounds(world: World, model: Model, trace: string[]): Promise<void> {
  let previous = ''
  for (let round = 0; round < MAX_QUIESCE_ROUNDS; round += 1) {
    for (const device of world.devices) {
      await device.poll()
      await device.manifestSync()
      await device.uploadSnapshots()
      await device.poll()
    }
    await settle()
    world.clockOffset += HOUR
    const current = await fingerprint(world, model)
    trace.push(`quiesce round ${round + 1}`)
    if (current === previous) return
    previous = current
  }
  throw new Error(`Still changing after ${MAX_QUIESCE_ROUNDS} quiesce rounds`)
}

/**
 * Brings every device back online and lets the system settle: first until it converges, then past
 * `pulledChangesGrace` so that devices holding pulled changes no snapshot confirms upload them (S2).
 */
export async function quiesce(world: World, model: Model): Promise<void> {
  const trace: string[] = []
  world.server.isDown = false
  world.server.loseNextResponse = false
  world.server.isOverLogQuota = false
  world.server.isOverStorageQuota = false
  world.server.hiddenSeqs.clear()
  for (const device of world.devices) {
    device.setOnline(true)
    await device.receiveKeys(world.keys)
  }
  await syncRounds(world, model, trace)
  await assertAuthorsUploaded(world, model)
  world.clockOffset += SYNC_TIMEOUTS.pulledChangesGrace + HOUR
  await syncRounds(world, model, trace)
}

/**
 * Before `pulledChangesGrace` has passed, the server's snapshots alone already hold every durable
 * edit: its author's push was acknowledged, which queued the author's own snapshot, so no device
 * needs S2 to upload it. Checked with an observer that reads snapshots only, with the log put back
 * after it.
 */
async function assertAuthorsUploaded(world: World, model: Model): Promise<void> {
  const rows = world.server.rows
  world.server.expireLog()
  const observer = await startObserver(world, 'observer-before-grace')
  try {
    const observed = await view(observer)
    for (const [id, keys] of model.durableEdits) {
      if (!observed.live.includes(id)) continue
      expect(observed.edits.get(id), `edits to ${id} in snapshots before the grace`)
        .toEqual(expect.arrayContaining(Array.from(keys)))
    }
  } finally {
    world.server.rows = rows
    await observer.stop()
  }
}

// ---------------------------------------------------------------------------------------------------
// Assertions

interface DeviceView {
  name: string
  live: ItemId[]
  heads: Map<ItemId, string[] | null>
  edits: Map<ItemId, string[]>
  quarantined: ItemId[]
  pending: ItemId[]
}

async function view(device: Device): Promise<DeviceView> {
  const live = (await device.liveIds()).sort()
  const heads = new Map<ItemId, string[] | null>()
  const edits = new Map<ItemId, string[]>()
  for (const id of live) {
    heads.set(id, (await device.heads(id))?.sort() ?? null)
    const doc = await device.read(id)
    edits.set(id, Object.keys(doc ?? {}).filter(key => EDIT_KEY.test(key)).sort())
  }
  return {
    name: device.name,
    live,
    heads,
    edits,
    quarantined: await device.quarantined(),
    pending: await device.pending(),
  }
}

/** A new device that syncs from the server alone, as a fresh install does */
async function startObserver(world: World, name: string): Promise<Device> {
  const observer = await new Device(name, world.server, world.keys).start()
  // A gap the log can't fill must be old enough to count as lost
  world.clockOffset += FRESH_LOG_GAP_MS
  await observer.poll()
  await observer.manifestSync()
  await observer.poll()
  await settle()
  return observer
}

function expectSameAs(reference: DeviceView, other: DeviceView): void {
  const context = `${other.name} against ${reference.name}`
  expect(other.live, `${context}: live items`).toEqual(reference.live)
  for (const id of reference.live) {
    expect(other.heads.get(id), `${context}: heads of ${id}`).toEqual(reference.heads.get(id))
    expect(other.edits.get(id), `${context}: edits in ${id}`).toEqual(reference.edits.get(id))
  }
}

/**
 * Checks, after `quiesce`, that the devices converged and lost nothing they had stored, that a new
 * device gets everything from the server, with and without the log, and that nothing was quarantined.
 * Returns the observers it started, which the caller stops.
 */
export async function assertConverged(world: World, model: Model, observers: Device[]): Promise<void> {
  const views = await Promise.all(world.devices.map(view))
  const [reference] = views

  await Promise.all(world.replacementChecks)
  expect(world.lossyReplacements, 'snapshots replaced by ones that lack some of them').toEqual([])

  for (const other of views.slice(1)) expectSameAs(reference, other)

  for (const deviceView of views) {
    expect(deviceView.quarantined, `${deviceView.name}: quarantined`).toEqual([])
    expect(deviceView.pending, `${deviceView.name}: pending`).toEqual([])
  }

  for (const id of model.durableDeletes) {
    expect(reference.live, `deleted ${id} is live`).not.toContain(id)
    expect(world.server.items.get(id)?.deleted, `deleted ${id} on the server`).toBe(true)
  }
  for (const id of model.durableCreates) {
    const isLive = reference.live.includes(id)
    expect(isLive || world.server.items.get(id)?.deleted === true, `stored ${id} is lost`).toBe(true)
  }
  for (const [id, keys] of model.durableEdits) {
    if (!reference.live.includes(id)) continue
    expect(reference.edits.get(id), `stored edits to ${id}`).toEqual(expect.arrayContaining(Array.from(keys)))
  }

  // The server alone holds everything, first with its log, then from snapshots alone
  const withLog = await startObserver(world, 'observer-x')
  observers.push(withLog)
  const withLogView = await view(withLog)
  expectSameAs(reference, withLogView)
  expect(withLogView.quarantined, 'observer with the log: quarantined').toEqual([])

  world.server.expireLog()
  const fromSnapshots = await startObserver(world, 'observer-y')
  observers.push(fromSnapshots)
  const fromSnapshotsView = await view(fromSnapshots)
  expectSameAs(reference, fromSnapshotsView)
  expect(fromSnapshotsView.quarantined, 'observer from snapshots: quarantined').toEqual([])
}

/** Runs the commands on a fresh world, then quiesces and checks it */
export async function runScenario(deviceCount: number, commands: Iterable<SyncCommand>): Promise<void> {
  let world: World | undefined
  let model: Model | undefined
  const observers: Device[] = []
  try {
    // The commands change the model in place, so this one is the model as they left it
    await fc.asyncModelRun(async () => {
      const setup = await createWorld(deviceCount)
      world = setup.real
      model = setup.model
      return setup
    }, commands)
    if (!world || !model) throw new Error('No world was created')
    await quiesce(world, model)
    await assertConverged(world, model, observers)
  } finally {
    if (world) await destroyWorld(world, observers)
  }
}
