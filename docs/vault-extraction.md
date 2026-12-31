# Vault Library and Backwards Compatibility

The vault (client-side encrypted, local-first, near real-time sync) is a library in three Yarn workspaces under `packages/`, so that other apps can use it. [AGENTS.md](../AGENTS.md) lists the packages, their entry points and the import rules. [sync-design.md](sync-design.md) explains the engine; its rules are the library's invariants. This file covers how Flock plugs in, and how data formats are retired.

## The library boundary

- **The library knows nothing about Flock.** Flock supplies its item schemas through a `DocCodec`, its domain through `SyncDomain` hooks (`packages/vault-client/src/worker/domain.ts`), its store and telemetry through `SyncStateSink` and `SyncTelemetry`, and its session callbacks through `configureVaultHost` (`packages/vault-client/src/client/host.ts`). The app owns the worker entry file, because the worker is loaded with a bundler-specific import.
- **The library owns Automerge.** Only `@vault/client` depends on the `@automerge/*` packages, and lint stops Flock code importing them. The engine loads Automerge's wasm itself through a Vite `?url` import, so building the library needs a bundler that understands it.
- **Storage names are configuration** (`VaultStorageNames`). **Flock's names must never change**, or users lose local docs and the cached keyring. They live on `globalThis` (under a `Symbol.for` key), because they belong to the realm and must survive tests that reset modules.
- **The main-thread client takes a sink, not event listeners,** because some handling reads state back (quota recovery checks the current status), and a sink keeps that policy in the library.
- **Keys.** The main thread keeps one `Keyring`. The sync worker owns another, loaded from `exportKeyringData`, and hands it to its components as a `KeyProvider`.
- **There's no test-utilities entry,** because it would make vitest a dependency of the package.
- **Scope:** one user, many devices. Sharing docs between accounts needs a different key model.
- **Not published yet.** That waits for a second app.

## Backwards compatibility

Format changes must not leave legacy code in the main app indefinitely. Each one is moved to a separate **migration app** for accounts and devices that stayed away too long, and deleted once nobody needs it.

### Shape

- **Hooks in the library, implementations in Flock.** The library reads and writes only current formats. Each legacy format gets a generic hook, which Flock implements in `src/migrate/legacy/`. The worker's hooks are the `LegacyHooks` fields (`packages/vault-client/src/worker/domain.ts`), which only `src/migrate/migrate.worker.ts` passes, as `SyncWorkerConfig.legacy`, so the main app builds none of that code. The main thread's are `decodeLegacySalt` and `deriveLegacyKey`. Keep the signatures stable while their level is live.
- **Migration levels.** A level is a numbered set of migrations (`src/shared/flockDataVersion.ts`). Two markers record how far migration has got, with separate minimums (`MIN_DEVICE_DATA_VERSION`, `MIN_ACCOUNT_DATA_VERSION`), because a level can change only one of them:
  - The **account level** (`dataVersion` on the account record) describes the server's data. `accounts.raiseDataVersion` asks the app's `DataVersionPolicy` (`src/vault/flockDataVersion.ts`) for blockers, checking the account's rows itself (`listItemFormats` projects each item's format without its payload), and raises the level with a condition that never lowers it. `getSecurityParams` returns it, because the app has to decide where to send the user before deriving keys. New accounts start at `FLOCK_DATA_VERSION`.
  - The **device level** (`deviceDataVersion` in the account's sync metadata, because the worker writes it and workers have no localStorage) describes local data. `DataVersionTracker` writes it after a manifest sync without failures, by which point the session has run every local migration. A device with no vault data starts at the current level.
- **Old builds.** A device that has been away loads its cached build first. Every tRPC client sends `x-vault-protocol: VAULT_PROTOCOL_VERSION`, and the server rejects mutations below `MIN_PROTOCOL_VERSION` (`src/vault/api/index.ts`, which lists what each version retired) with `PRECONDITION_FAILED`/`CLIENT_OUTDATED`. Queries stay open. Flock's handler (`src/app/vault/clientOutdated.ts`) then forces the update, at most once every five minutes before asking the user to close every Flock window. Normally a new version waits for the user to tap **Update**, because applying it reloads every open tab, which locks the vault. It applies by itself only while the page is untouched (just loaded, just locked, or on the login page with no password entered) and no other Flock window has anything to lose. A window says it has nothing to lose, by holding a shared Web Lock, while it's untouched too or displaced by another tab. Any window that doesn't say so blocks it, including the migration app and older builds, as does any other window where Web Locks are missing (`src/app/appUpdate.ts`, `src/app/idleWindows.ts`).
- **Destructive cleanups wait.** A server migration that removes data a legacy path still reads runs only once its level is retired.

### The migration app

A second page of Flock's Vite build (`migrate/index.html` → `src/migrate/main.tsx`), served at `/migrate/`. It must be same-origin, because local data is per origin; it ships in the same deploy. The service worker doesn't precache it, because few devices need it: its scripts are cached when first used, and opening it offline shows a page saying it needs a connection.

- **Its worker** runs the main app's engine and domain plus every `LegacyHooks` field.
- **Flow:** it logs in (online only), takes the account over like any tab, announces itself on the `flock-migration` BroadcastChannel (on which older builds' tabs lock), runs the levels' migrations, polls `SyncApi.checkDataVersion` until both levels reach their minimums, then clears legacy local stores, locks and returns to `/`.
- **Blockers that remain** once sync has settled (such as an item that won't decrypt, quarantined to manual recovery) are listed, with **Try again** (a full resync) and **Continue**, which defers the main app's account-level check on this device for 30 days (`deferMigration`). **Continue** isn't offered while the device is below its minimum, because nothing defers the device gate.
- **Testing by hand:** `scripts/seedLegacyAccount.ts` puts a local account back at level 0.

The main app sends data below a minimum to `/migrate/` (`goToMigration`) from four places:

- **The worker** (`SyncWorkerConfig.minDataVersion`): below it, a device with an index or with legacy local data (`hasLegacyLocalData`) doesn't start. It emits `migrationRequired`, and `initRepo` rejects with `MigrationRequiredError`. This runs first in `initialize`, because starting would record the current level for a device whose only data is in a legacy layout.
- **The snapshot fetcher:** with no `decodeLegacyItem`, a row without a snapshot is reported as `migration_required`, skipped rather than quarantined, and the sync doesn't count as complete.
- **The login page:** when `getSecurityParams` reports an account level below the minimum, or no Argon2id parameters, it routes before deriving keys (unless deferred), and also on `UnsupportedKeyDerivationError` from cached parameters during an offline login.
- **After every unlock** (`useAccountLevelCheck`): once online, because an offline login and a biometric unlock skip the login page's check.

### Retiring a level

Retire an account level (1 or 2) once `countAccountsByDataVersion` (a read-only server migration that reports accounts by level, what holds back those below, and the oldest `lastAccess` among them) shows no account below it, or the rest are accepted as abandoned. `lastAccess` is set at login and when a session is renewed. Then run the level's destructive cleanups and delete its code from the migration app. Device levels (3 and 4) can't be scanned, because the server can't see them, so they retire on a date.

**Dates.** Code for old data or builds that the server can't count retires 180 days after production first shipped the build that made it legacy. Devices that haven't opened the app since are then accepted as abandoned. Code retired together takes the latest date. The dates below count from the production deploys of 2026-12-20, 2026-12-23 and 2026-12-25. To find when a commit first shipped, look through GitHub's deployments for the Production environment (`gh api 'repos/iota-pi/flock/deployments?environment=Production'`) for the earliest whose `sha` includes the commit and whose `statuses` include `success`, and take the time of that status. Many never succeed, because a newer deploy replaces one still waiting for approval.

### Retire when

Everything the engine keeps only for older data or older builds. Add a row when you add such code, with a condition someone can check or a date (see "Dates" above). `git log -S` on a name gives the date it was added.

Paths starting `worker/`, `keys/` or `shared/` are in `packages/vault-client/src/`.

| Code | Where | Kept for | Retire when |
| --- | --- | --- | --- |
| `decodeLegacyItem` and the snapshot fetcher's legacy branch (`hydrateLegacyItem`) | `worker/SnapshotFetcher.ts` | Level 1: pre-Automerge `cipher` rows | Level 1 is retired. The fetcher's `migration_required` report goes too, once no account can have such a row. |
| `legacySettings` and `AccountSettings.migrateLegacySettings`; the server's `migration` router | `worker/AccountSettings.ts`, `src/vault/trpc/routers/migration.ts` | Level 1: plaintext settings | Level 1 is retired |
| `unboundSnapshots` in `REENCRYPTION_BLOCKERS` | `src/migrate/migration.ts` | Level 1: unbound snapshots | Level 1 is retired |
| Decrypting unbound ciphertexts (no `format`) in `decryptBytesWithKey` | `keys/crypto.ts` | Level 1: unbound snapshots and log rows, which the main app still reads | Level 1 is retired and the migration deferral is gone: an Argon2id account below `MIN_ACCOUNT_DATA_VERSION` can defer (`isMigrationDeferred`) and keep using the main app |
| `decodeLegacySalt`, `deriveLegacyKey`, `masterKeyIsLegacy` | `keys/vaultHost.ts`, `keys/crypto.ts`, `keys/VaultKeyState.ts`, `src/migrate/legacy/keyDerivation.ts` | Levels 1 and 2: old salts and PBKDF2 accounts | Level 2 is retired |
| `rotateOffKeyV1` | `keys/vault.ts` | Argon2id accounts whose active data key is still v1 | `countAccountsByDataVersion` reports no account with `keyringVersion` 1 or none, or the rest are accepted as abandoned. New accounts start at 2. |
| `upgradeLocalEncryption`, `LocalEncryptionUpgrade`, `retireLegacyStores`, the `retiringLegacyStores` event and `SyncStateSink.beforeRetiringLegacyStores` | `worker/localEncryption/` | Level 3: plaintext local data | 2027-06-18, with level 4 (see "Data levels" in [local-encryption.md](local-encryption.md)) |
| `syncResetDataVersion`, `resetSyncState`, `hasFinishedSyncReset` | `worker/syncReset.ts` | Level 4: the sync reset | 2027-06-18, when level 4 retires |
| `importItemSyncRecords`, `importPendingMarks`, `REMOVED_STORES` | `worker/stores/` | Level 4: whole-account sync values and the `outbox` store | 2027-06-18, when level 4 retires |
| `Level4Migration`, for the `uploadHeadlessSnapshots` and `reapplyLostDeletes` hooks | `worker/Level4Migration.ts` | Level 4: snapshots written before snapshots had heads, and docs left live under an index tombstone | 2027-06-18, when level 4 retires |
| `fetchManifestEverySession` | `worker/SyncWorkerContext.ts` (`bootstrapItems`) | Levels 1 and up: seeing every legacy row, even on a device that synced within `manifestSyncInterval` | No level needs a full manifest any more |
| `migrateLocalData`, and the `localforage` dependency, which only it uses outside specs | `src/migrate/legacy/localData.ts` | Levels 1 and 4: older local layouts | The last level whose layout it reads is retired |
| Reading an `awaitingSnapshot` mark with no base version as a base version of 0, in `ItemSyncState.load` | `worker/ItemSyncState.ts` | Item sync records from builds that held uploads with a stored mark | 2027-06-23. The field's name stays reserved. |
| `findStrandedEdits`, with `ManifestSyncManager.markStrandedEdits`, its `onStrandedEditFound` and `ItemSyncState.listWithServerHeads` | `worker/findStrandedEdits.ts` | Edits whose pending mark was cleared by builds that took a doc still loading for an empty one | 180 days after production first ships the build that stopped it (`8369e81c`, merged 2026-12-25), which it hasn't yet. Put the date here once it has (see "Dates" above for how to look it up). `LocalDocs.find` is what stops it now: it only returns a doc that has changes. |
| Taking an unknown `blocked` reason as `unknown` in `countStuckItems` | `worker/stuckItems.ts` | Pending marks from builds before 2026-12-22, which may say `snapshotOnly` | 2027-06-21 |
| Writing `id` in manual recovery entries (`toPersisted`) | `shared/manualRecoveryStore.ts` | Builds that ignore an entry without it, such as after a rollback | 180 days after production first ships the build that stopped reading it, which it hasn't yet. Put the date here once it has (see "Dates" above). |
| `parseLegacyRecord` | `keys/storedMetadata.ts` | Account metadata stored before 2026-11-15, in a single-account format | 2027-06-18. Without it, devices that haven't opened the app since forget the account ID and salt, not local data. |
| `deleteStoredSessionToken` | `shared/workerAuthStore.ts` | Session tokens that earlier builds stored in `authDatabase` | As for `parseLegacyRecord` |
| `success`, `persisted` and `total` in the `items.putSnapshots` response | `packages/vault-server/src/services/snapshotService.ts` | Builds from before 2026-12-19, which read the first two to tell whether a whole batch was stored. Now `results` says it. | `MIN_PROTOCOL_VERSION` has been raised past such builds |
| GET queries, and the API's Function URL (`legacyVaultEndpoint`) | `src/vault/api/index.ts`, `sst.config.ts` | Builds from before POST queries and the API's own domain, which have to reach a mutation to get `CLIENT_OUTDATED` and update | The Function URL has had no requests for 30 days (the API Lambda's `UrlRequestCount` metric in CloudWatch, which leaves out requests through API Gateway) |
| Taking `reminderTime` without `reminders` in `updateReminderSettings`, and storing and returning the first reminder's time as `reminderTime` | `src/vault/trpc/routers/flockAccounts.ts` | Builds that know of only one daily reminder | 180 days after production first ships the build whose app sends `reminders`, which it hasn't yet. Put the date here once it has (see "Dates" above). `getReminders` still needs a stored `reminderTime` for accounts that have no `reminders`. |

## Levels

### Level 1: legacy formats

Blockers (`flockDataVersionPolicy`): synced settings in the record's plaintext `metadata` (`legacySettings`), and among rows that aren't deleted, an unbound snapshot (`unboundSnapshots`) or a `cipher` row without a `snapshot` (`legacyCipherItems`).

- **Plaintext account settings.** After each manifest sync, so that the server's copy has been hydrated first, `AccountSettings.migrateLegacySettings` copies the app's `LegacySettingsSource` and any synced keys in local metadata into keys the settings document lacks, then clears both. Keys already in the document win. A failure doesn't fail the sync, but while synced keys are left in local metadata the worker records no device level (`maxDeviceVersion`).
- **Unbound ciphertexts** (see "Doc-bound ciphertexts" in [sync-design.md](sync-design.md)). While the server reports `unboundSnapshots`, the migration app rotates the data key and re-encrypts everything (`reencryptOutdatedItems`), which binds every snapshot. It rotates because a rewrite only covers snapshots below the active key version, and an unbound one may be under the active key. The `snapshotsDocBound` key stays reserved: earlier builds set it once a device had rewritten its snapshots. The main app still *reads* unbound ones.
- **Pre-Automerge `cipher` items.** `decodeLegacyItem` decodes a row with **no snapshot**, and the engine stores the result as a new dirty document. A row whose snapshot won't decrypt is quarantined, never decoded from `cipher`, which would replace the newer snapshot with older content.
- **Old salt encoding.** Salts from before `saltVersion` 1 were fed to PBKDF2 as the UTF-8 bytes of the base64 string. `decodeLegacySalt` lets such accounts log in, and level 2's password change replaces the salt.
- **Old local layouts.** `migrateLocalData` copies a value only when the new key is missing, and only then removes the old one. Dropping it would lose the index, and any unsynced items, on devices that haven't run the app since the stores were consolidated.

**To retire it:** stop reading unbound ciphertexts in the main app and reject unbound writes on the server; run `removeLegacyAccountMetadata` and drop `metadata` from `FlockAccountFieldsSchema`; remove leftover `cipher` fields and `LegacyItemEnvelopeSchema`; and drop the `salt ?? account` fallback in `getSecurityParams` once `countAccountsByDataVersion` reports no account without a `salt`.

### Level 2: Argon2id and random data keys

Part 1 of [local-encryption.md](local-encryption.md). Blockers: `legacyKeyDerivation` (no Argon2id `kdf`) and `passwordDerivedDataKey`. It changes only account data and goes straight to the migration app, because the account must choose a new password there.

### Level 3: sealed local data

Part 2 of [local-encryption.md](local-encryption.md). It changes only device data.

### Level 4: per-item sync records and the sync reset

It changes only device data. Server heads, base versions, dirty flags and pending marks moved into one record per item in the sync log database (see "Local storage layout" in [sync-design.md](sync-design.md)). They used to be two whole-account values in the sync metadata, `syncedHeads` and `lastModified`, and an `outbox` store.

- **The copy** (`migrateItemSyncRecords` in `src/migrate/legacy/localData.ts`, through the library's `importItemSyncRecords`) keeps any field a record already has, and removes the old values only once the records are written. It can't be skipped: without its base version an item fetches every snapshot again, and the dirty flags are what re-queue snapshots that never went up.
- **Pending marks** (`importPendingMarks`) move in one transaction that also empties the outbox. A record's own mark wins, with the earlier `createdAt`. Marks from before 2026-11-12 have no `createdAt`, so they're dated from the import.
- **The sync reset** (`syncResetDataVersion`): see "Moving onto the log" in [sync-design.md](sync-design.md).
- **Snapshots without heads** (`uploadHeadlessSnapshots`). S2 can't tell whether a snapshot written between 2026-10-14 and 2026-11-03 holds changes this device pulled. Each manifest sync queues an upload for every known, live, unquarantined item with one. An item quarantined during the migration and released later keeps its headless snapshot until it's next edited.
- **Lost deletes** (`reapplyLostDeletes`). Builds before 2026-11-27 tombstoned the index before storing the doc's delete, so a crash could leave a live doc under a tombstone. Each manifest sync deletes such a doc before the push.
- **Manual recovery reasons** (`rewriteManualRecoveryReasons`). Builds before 2026-11-15 stored a free-text `reason`, which can quote decrypted content. It's replaced with the kind it implies.

`uploadHeadlessSnapshots` and `reapplyLostDeletes` run in every manifest sync, where `ManifestSyncManager` calls `Level4Migration` for them. The rest runs before the engine syncs.

The device level stays below 4 until `hasFinishedSyncReset` and `Level4Migration.hasUploadedHeadlessSnapshots` both hold.

**To retire it:** delete this level's rows in "Retire when", `Level4Migration` with its two calls in `ManifestSyncManager` and its wiring in `pollingLayer.ts` and `maxDeviceVersion`, `migrateItemSyncRecords`, `importItemSyncRecords`, `importPendingMarks`, `rewriteManualRecoveryReasons`, the two legacy keys and `SyncLogDatabase`'s `REMOVED_STORES`. The `outbox` and `first-start` store names and the `firstStartReset`, `firstStartSynced` and `walCleared` keys stay reserved, because names never change.
