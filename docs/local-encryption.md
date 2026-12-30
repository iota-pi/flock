# Local Encryption at Rest

Two changes protect data at rest. **Part 1** derives the password key with Argon2id and takes data off password-derived keys (account level 2). **Part 2** seals the vault's local data, so someone with access to the device can't read it while the app is locked or closed (device level 3). Part 2 wraps its device key with the active data key, which on older accounts was derived from the original password, so Part 1 had to come first.

What must stay true:

- No user content (documents) or user settings (the index document) is written to local storage unencrypted.
- No live data is encrypted with a key derived from a password.
- Local data survives password changes and key rotation on any device without re-encrypting it.
- No automatic step ever discards local data.

## Local storage

| Store | Contents | Protection |
|---|---|---|
| Sealed Automerge database (`sealedAutomergeDatabase` + account) | Every document's full history; the wrapped DSK and upgrade marker in its `meta` store | Sealed |
| Sync metadata: `indexDocSealed` | Active and tombstoned item IDs, local-only settings, last sync times | Sealed |
| Sync metadata: other keys | Log cursor, pull and sync times, device data level, migration flags | Plaintext, no user content |
| Sync log database (`syncLogDatabase` + account) | Parked entries and each item's sync record; older databases may also hold the unused stores listed in [sync-design.md](sync-design.md) | Needs no seal: parked entries hold the server's ciphertext as it arrived, and the rest is IDs, heads and counters |
| Manual recovery (`manualRecoveryDatabase` + account) | Item IDs, recovery kinds and reason codes (`ManualRecoveryDetail`) | Plaintext, no user content: error messages can quote decrypted content, so they're only logged |
| Keyring cache, biometric data (localStorage) | Data keys | Encrypted (master key / WebAuthn PRF) |
| Account metadata (localStorage) | Account ID, salt, key derivation parameters | Plaintext, needed before login |
| Plaintext Automerge database, `indexDoc`, WALs | Left by older builds | Retired by the migration app |

The session token is kept only in memory (see "Session tokens").

## Non-goals and limits

- **An unlocked session.** While the app is unlocked, the keys are in memory, and anything running in the origin (XSS, a malicious extension, DevTools) can read the data.
- **Offline password guessing.** The keyring cache is wrapped with the password-derived master key, so local data is exactly as strong as the password and the key derivation. Argon2id raises the cost of guessing but can't remove it.
- **A tampered app.** An attacker who can change the app's code or service worker cache can capture the password at the next unlock. For the same reason, the associated data on sealed records stops records being mixed up, not tampering by someone who can also replace the app.
- **Forensic remnants.** Deleting the plaintext database doesn't securely erase the disk. Full-disk encryption is the only mitigation.
- **Storage keys and sync bookkeeping.** Automerge storage keys (document IDs plus content hashes) stay readable, because range queries need them, so the number of items and roughly when each changed can be read. Cursors, heads, versions, dirty flags and recovery reason codes hold no user content.
- **Ciphertext that already existed under v1.** DynamoDB backups and backup files from before the migration stay under the password-derived v1 key, and can be brute-forced at PBKDF2 cost against the *original* password. That's why the migration requires a new password. Deleted items kept their v1 snapshots until the `dropDeletedItemPayloads` server migration, and the server now drops a deleted item's content on every tombstone write.
- **Auto-lock** defaults to 10 minutes of inactivity (`DEFAULT_AUTO_LOCK_SETTINGS`). The default isn't written to storage, and users can choose `never`.

## Part 1: Argon2id and random data keys

### Why a password change alone wasn't enough

Accounts used to derive the master key with PBKDF2, and **data key v1 was the password-derived key itself**. A password change re-wraps the keyring under a new master key but keeps every data key. So, unless the account had rotated, every snapshot stayed encrypted with PBKDF2(*original password*), and could be brute-forced at that cost whatever the current key derivation was. So the migration both **changes the password with Argon2id** and **rotates to a random data key and re-encrypts everything**.

### Parameters

| Parameter | Value | Notes |
|---|---|---|
| Algorithm | Argon2id, version 0x13 | Resists both GPU guessing and side channels |
| Memory | **64 MiB** | RFC 9106's recommendation for memory-constrained use, above OWASP's minimums |
| Passes | **3** | RFC 9106's pairing for 64 MiB |
| Lanes | **1** | WASM in the browser is single-threaded, and lanes don't change total work |
| Salt | 16 random bytes | `generateSalt` |
| Output | 32 bytes | The AES-GCM-256 master key. The auth token is `SHA-512(master key)` |

- **The client chooses; the server only stores.** The defaults are client constants (`getDefaultKdf()`). The server keeps them on the account record (`kdf`) so a device can derive the key before it has anything else, and validates only their shape: a server-side minimum would be a check a compromised server could skip.
- **So the client checks what it reads back.** Otherwise an altered record (`m=8 KiB, t=1`) would make the next login send an auth token that's cheap to brute-force. It refuses parameters below the original defaults with `UnsupportedKeyDerivationError`, and above a ceiling, so an altered record can't make every login allocate gigabytes. PBKDF2 paths refuse fewer than 100,000 iterations, the weakest value Flock wrote.
- **Raised at login.** Login re-wraps when the stored Argon2id parameters or salt version are below the current ones (`needsKeyDerivationUpgrade`).
- **Unknown accounts.** `getSecurityParams` returns fake parameters for unknown accounts (`unknownAccountParams`, from the `UNKNOWN_ACCOUNT_SECRET` SST secret), so the response doesn't reveal whether an account exists. Keep every response's fields and their order the same. Accounts still below the current `dataVersion` do stand out, since the app needs that before login. A mistyped account ID fails like a wrong password.
- **Off the main thread.** WebCrypto has no Argon2, so `hash-wasm` runs it. `VaultHostHooks.createKdfWorker` creates a worker that calls `exposeKdfWorker` (`@vault/client/kdfWorker`), one per derivation, terminated afterwards so the 64 MiB is released. Biometric unlock skips derivation.

### Format

- **`kdf` on the account record** (`{ algorithm: 'argon2id', memoryKiB, passes, parallelism }`). Absent means PBKDF2 with `iterations`. New credentials are always Argon2id.
- **New accounts start at data key v2.** So an active v1 only ever means a key that may be derived from a password, and the client never needs the server's word on it: `randomDataKeys` isn't authenticated, and a server claiming it for a legacy account could otherwise switch off the guards below. Only the server uses it, for the `passwordDerivedDataKey` blocker.
- **Accounts on v1 rotate at their next unlock** (`rotateOffKeyV1`), before the sync worker starts, so a new device seals its storage straight away. It doesn't re-encrypt anything: data under a random v1 is fine, and data under a derived v1 keeps the `passwordDerivedDataKey` blocker until the migration app re-encrypts it. The upload expects `keyringVersion` 1, so when two devices rotate at once, one keeps v1 and gets v2 from the server later. PBKDF2 accounts are left to the migration app.
- **PBKDF2 is a host hook** (`VaultHostHooks.deriveLegacyKey`, returning the key bytes so the library still decides the key's properties). Only the migration app passes it (`src/migrate/legacy/keyDerivation.ts`), so the main app can't derive a PBKDF2 key. An offline login with a PBKDF2 cache is told it needs the server; biometric unlock still works.
- **The master key enters the keyring only on PBKDF2 accounts,** where v1 really is the master key. On Argon2id accounts, a login or biometric unlock that ends with an empty keyring fails rather than unlocking keyless, and a missing server keyring is an error.
- **A password change keeps `keyringVersion`,** since the data keys are the same. So a keyring upload is also conditional on the password it was checked against (`expectedAuthToken`), or a rotation racing the change could store a keyring that the new password can't open.
- **After any password change,** biometric unlock on another device fails because its saved master key is stale. When the server rejects that key (401, not a network error), `unlockWithBiometrics` clears the biometric data and the cached keyring and throws `StaleBiometricKeyError`, and the login page asks for the password.

### Routing

Level 2 has no device or snapshot fetcher gate, so the main app routes accounts to `/migrate/` from the login page and after every unlock (see "Backwards compatibility" in [vault-extraction.md](vault-extraction.md)).

- **The main app never derives a key from PBKDF2 parameters the server sent.** It routes any account the server describes without `kdf`, whatever its level. Otherwise a server could describe an Argon2id account as PBKDF2 and get an auth token far cheaper to guess from.
- **Pinned on the device.** If this device has ever used Argon2id for the account (`usedArgon2id` in its local metadata), the migration app refuses PBKDF2 parameters from the server (`KeyDerivationDowngradeError`). Local metadata keeps an entry per account, so logging in to another account doesn't drop the pin, and an account counts as PBKDF2 only when its entry says so (`keyDerivation`), never because `kdf` is missing. A device that has never logged in can't pin; the PBKDF2 floor bounds what a server can gain there.

### Migration (in the migration app)

Blockers: `legacyKeyDerivation` when `kdf?.algorithm !== 'argon2id'`, and `passwordDerivedDataKey` when the account lacks `randomDataKeys` and either v1 is still active (`keyringVersion` ≤ 1) or any live item's snapshot has `kver` `'1'` (or none).

**Each step is chosen from the account's current state, never from a flag on this device,** so the flow resumes correctly after an interruption on any device. The one flag, the mark of an unfinished run (`reencryptPending.ts`), only saves rotating again:

| Account state (from the server and the loaded keyring) | Next step |
|---|---|
| No Argon2id `kdf` | 1. New password, then 2. password change |
| Argon2id, active key is `'1'` | 3. Rotate, then re-encrypt |
| Rotated, `passwordDerivedDataKey` or `unboundSnapshots` still reported | 3. Finish this device's unfinished run, or else rotate and re-encrypt |
| No blockers | 4. Raise the level and return |

1. **Ask for a new password.** It must differ from the current one (the old password's PBKDF2 output exists in old backups) and meet the strength floor (`MIN_PASSWORD_STRENGTH`). The user confirms the consequences first, above all that **a forgotten password can't be recovered**.
2. **Change the password with Argon2id** (`rewrapMasterKey`), which re-wraps the whole keyring, signs out other sessions, clears biometric data and broadcasts `PASSWORD_CHANGED`. **This comes before rotation**, so that signed-out devices stop writing v1 snapshots during re-encryption, and the new random key never lands in a cache wrapped under the old PBKDF2 password.
3. **Rotate and re-encrypt** (`reencryptAllItems`) once sync has settled, while the server still reports `passwordDerivedDataKey` or `unboundSnapshots`. A run this device left unfinished is resumed without rotating, unless it has nothing left to do (it may have stopped before it rotated). Anything else rotates first, whichever blocker it's for: that puts every snapshot below the active key version, which is what a rewrite looks for, including an unbound one under the previous key. Each new attempt adds a key to the keyring. Items that can't be re-encrypted keep v1, go to manual recovery and keep the blocker.
4. **Raise the account level.** Poll `checkDataVersion` until the server has raised it, then return to `/`.

**Deferral** is offered only once step 2 has completed. Before that, the main app can't log the account in, so deferring would loop straight back to `/migrate/`.

**v1 stays in the keyring permanently.** It's wrapped under the Argon2id master key, and it's still needed for log rows until their TTL, backup files made before the migration (`openBackupFile` decrypts by `kver`) and any device-key wrap that predates Part 2's guard. Removing it would need every account's password, because the server can't edit an encrypted keyring.

### Keyring rollback

Step 2 uploads a keyring with v1 active, and step 3 replaces it, both under the same Argon2id master key. A server could serve that older keyring again. Without these rules, a device would make v1 active again and encrypt new data with the old password's PBKDF2 output. It would also cache that older keyring and lose v2 at its next login. The keyring is decrypted with the master key, so the server can replay a keyring but can't forge one. Devices therefore never move backwards:

- **The active version only rises.** `Keyring.merge` ignores an incoming active version that is lower than the loaded one. It also reports the incoming keyring as stale when that keyring is older or lacks a key that's already loaded.
- **A stale server keyring never replaces the cache.** `syncKeyringFromServer` logs an error and caches the merged keyring instead.
- **The device remembers its highest version.** Stored metadata keeps `keyVersion` for each account (only ever raised), and the next login or biometric unlock pins it before any keyring loads (`pinKnownKeyVersions`). That covers a device whose cache was dropped after a password change on another device.
- **A stale keyring doesn't encrypt with v1.** `Keyring` also learns of newer versions from the `kver` of ciphertexts and from the DSK wrap. While the active key is v1 and a newer version is known, `encrypt`, `encryptBytes` and `wrapLocalKey` throw `StaleKeyringError`. Pushes keep their marks and retry once the keyring loads. Rotation refuses to run while the keyring is stale, and the DSK is never rewrapped under an older key.

A device that has never logged in has no pin. It detects a rollback only once it sees a newer `kver` on a ciphertext.

## Backup files

A backup has to outlive its account, so it can't depend on the account's keyring, which goes when the account is deleted. `createBackupFile` (`keys/backupFile.ts`) encrypts each file with a random key of its own, and stores that key twice:

- **`accountKey`:** wrapped with the active data key. The account that made the file opens it without a password, even after a password change.
- **`passwordKey`:** wrapped with the master key, beside the salt and Argon2id parameters that derive it. Any account opens the file with the password its account had **when the file was made**.

- **Every backup is portable; there's no option.** An account-only file fails only once the account is gone, when it's too late to make another.
- **The cost is offline guessing.** Whoever has a file can try passwords against it at Argon2id cost, as they can against a device's keyring cache. A later password change doesn't protect files already made. The keyring itself is never in the file, so a file and its password open nothing newer.
- **The parameters are kept in memory with the master key** (`VaultKeyState.keyDerivation`), not read from stored metadata at export: another tab may have just stored a new password's, and the file would then open with neither password. If a biometric unlock has none, they come from the server, and without them the export fails rather than make a file that can't be opened elsewhere.
- **A file never tells the keyring about key versions.** `openBackupFile` checks `hasKey` before decrypting, since another account's `kver` would mark this account's keyring stale.
- **Older files** (a bare `{ iv, cipher, kver }`) still open, but only in the account that made them.
- **Restoring into another account** keeps item IDs and histories, but skips the old account's settings document, whose ID names that account ([sync-design.md](sync-design.md), "Account settings document").

## Part 2: local encryption

### Key hierarchy

```
password ──Argon2id──► master key ──wraps──► keyring (data keys v1..vN)   [localStorage + server]
                                                   │
                                      a random data key wraps
                                                   ▼
                                      device storage key (DSK)            [sealed database, meta store]
                                                   │
                                            AES-GCM seals
                                                   ▼
                                Automerge chunks, index document
```

- **Device storage key (DSK).** A random AES-GCM-256 key, one per account per device, never sent to the server. It's stored as `{ kver, iv, ct }`: the raw bytes encrypted with data key `kver` (plain encryption, since data keys are imported for `encrypt`/`decrypt` only). Unwrapping imports it as **non-extractable** and zeroes the buffer, which is defence in depth, not a boundary.
- **Never wrapped under a password-derived key.** A DSK is created only when the active data key isn't v1, which may be password-derived (see "New accounts start at data key v2"). The level isn't used, because an Argon2id account between migration steps 2 and 3 is still on a derived v1. Until the account rotates off v1, the device stays on plaintext storage. A DSK that an older build wrapped under an account's random v1 is still unwrapped and used.
- **Wrapped with a data key, not the master key.** A password change leaves data keys unchanged, so the DSK is unaffected. Wrapping with the master key would strand the DSK on every other device after a password change, losing their unpushed changes.
- **Re-wrapped only on a deliberate rotation.** The keyring keeps every version, so an old wrap stays readable. `reencryptAllItems` ends by re-wrapping the DSK under the new active key (`SyncWorkerContext.rewrapDeviceKey`) under the local data lock. A failure is logged and leaves the old wrap.
- **Why not seal with the data key directly?** A separate key keeps frequent local writes off the data key's random-nonce budget, which every device and log row shares, and makes rotation cost one write.

### Sealed records

Each record is sealed with AES-GCM using a fresh 96-bit IV. The associated data names the store and binds the record to its account and position, as a JSON array so no two contexts can collide:

| Store | Associated data |
|---|---|
| DSK wrap | `["vault-local", 1, "dsk", accountId]` |
| Automerge record | `["vault-local", 1, "automerge", accountId, ...storageKey]` |
| Index document | `["vault-local", 1, "index", accountId]` |

A record moved to another key, store or account fails to decrypt. Records store raw bytes (`{ key, v: 1, iv, ct }`), because IndexedDB structured-clones typed arrays. Storage keys stay plaintext, since `loadRange`/`has` need them.

- **IndexedDB pitfall:** a transaction auto-commits once it has no pending requests at the end of a task, so awaiting WebCrypto inside one throws `TransactionInactiveError`. Seal *before* opening the write transaction, and open *after* the read transaction completes. `loadRange` collects the raw records, then decrypts them with `Promise.all`.
- **A record that fails to decrypt throws. It's never treated as missing.** Returning `undefined` or skipping a chunk would make a present document look absent or silently drop history, and a later compaction could remove the skipped chunk.
  - The load rejects, so `AutomergeDocStore` gives up on the document at once. The sealed codec also reports each failure (`onOpenFailure`), and the context quarantines the document once as `localDecryption`.
  - **Recovery:** "Replace from server" (`replaceFromServer`) drops the document's local chunks, fetches the server's copy of that item alone (`ItemReconciler`) and unquarantines the item once it's stored. The user confirms first, since unsynced changes to it are lost. If the server's copy can't be fetched but the log restored a readable one, the user can overwrite the server's with that instead ([sync-design.md](sync-design.md), "Replacing an item").

### New databases, not in-place rewrite

Sealed data goes into a **new database** (`sealedAutomergeDatabase`) and the sealed index goes under a **new key** (`indexDocSealed`):

- **Old builds aren't broken by the format change.** A tab on a cached older build keeps using the plaintext stores. An in-place rewrite would make it see records without `binary` as missing while `has()` says they exist, which trips the `hasDataInStorage` guard, and a sealed value under `indexDoc` would look like no index, so it would save an empty one.
- **Crash safety is simple.** The plaintext copy stays intact until the sealed copy is complete and marked.

### Opening local storage before the docs

The storage must be chosen, and any upgrade finished, before `LocalDocs` is created on it. An upgrade running lazily inside the adapter would also hit lookup timeouts during a long copy, and decide `hasLocalData` before the plaintext index was merged.

```
initialize():
  checkDeviceDataVersion()          // either index key; no DSK needed
  under localDataMigrationLock:     // one acquisition, not nested
    migrateLocalData hook
    openLocalStorage()              // load or create the DSK, run the upgrade (migration app), pick the adapter
  create LocalDocs and components
  hasLocalData = index exists
  lifecycle.start()
```

**Loading the DSK:** unwrap it if `meta` holds one. If `meta` has none and `documents` is empty, generate one and `add` it in its own transaction (on `ConstraintError` another tab won, so re-read). If `meta` has none but `documents` isn't empty, raise `LocalKeyUnavailableError`: a new key would make every existing record unreadable.

### Upgrade (copy and seal)

`LocalEncryptionUpgrade` is the library's `LegacyHooks.upgradeLocalEncryption`, so only the migration app runs it. It runs on every migration-app start, inside `openLocalStorage()`, and every step is idempotent, so a crash resumes at the next start.

- **Only `snapshot` and `incremental` chunks are copied.** Their keys are content hashes and `LocalDocs` merges every chunk it loads. Sealing happens outside the transaction.
- **The plaintext `indexDoc` is merged into `indexDocSealed`** (`mergeIndexDocuments`), never copied over it: deletions from either side win. The tombstone list is how the engine refuses to resurrect deleted items, so a lost index is a correctness problem as well as a privacy one.
- **The plaintext stores are then retired** (below). If they can't be yet, the next start re-imports anything new and tries again.

**Failure handling:**
- **Quota error mid-copy:** keep the partial sealed data, warn and retry next start. Before the first copy has finished, the session runs on the plaintext adapter (the only complete copy); after it, the session stays sealed.
- **DSK can't be unwrapped** (a `kver` missing from this tab's keyring, a corrupted record, tampering): raise `LocalKeyUnavailableError`. **The data is never reset automatically.** The main thread fetches the missing key and retries. A second failure in a row stops sync and calls `SyncStateSink.onLocalDataUnavailable`, for which Flock's `LocalDataUnavailableDialog` offers "Try again" and a confirmed discard, stating how many changes are unpushed.

### Retiring the plaintext stores

Deleting a database under a live old-build tab is unsafe: it reconnects to a fresh empty database, sees no items and saves an empty index. So before deleting the plaintext databases and `indexDoc`:

1. **Check whether anything else is using the account.** `navigator.locks.query()` lists holders of, and waiters for, the account's `leaderLock` and `indexLock`, which every build holds (the names are pinned). This engine hasn't requested them yet. Without Web Locks, nothing is deleted.
2. **If so, ask other tabs to stop.** The worker emits `retiringLegacyStores`, and the app posts `{ type: 'started' }` on `MIGRATION_CHANNEL`, which makes older builds' tabs lock.
3. **Delete, or wait for the next start.** Once nothing else holds the locks (it waits up to 5 s), delete. Otherwise, or if a deletion is blocked, retry on the next start.

### Data levels

- **The device gate** (`MIN_DEVICE_DATA_VERSION`, at or above `SEALED_DATA_VERSION` 3) sends a device with plaintext data to `/migrate/` before its worker starts. `hasLegacyLocalData` also reports the plaintext Automerge and WAL databases.
- **Both workers seal, but only the migration app copies plaintext data.** If it didn't seal, then once the plaintext stores were retired it would find them empty and download everything into plaintext again.
- **`DataVersionTracker` records at most level 2** (`sealedDataVersion`) until the session is sealed with no plaintext stores left. So a device that fell back to plaintext (over quota, or an account still on v1) goes to the migration app at its next start.
- **Retiring the level:** the server can't see device levels, so there's no scan to wait for, and the level retires on the date in "Retire when" in [vault-extraction.md](vault-extraction.md). Keep the upgrade until then. After that it can be replaced with "discard local data and download from the server", which loses unsynced changes.

### Cleanup paths

Every path that removes local data must include the sealed databases: `clearAccountLocalData` / `localDataCleanup.ts`, `ServiceLifecycleManager` (the docs shut down before their database is cleared, rule 5), `clearWriteAheadLog`, `clearSyncLogStorage` and `removeVaultFromDevice`.

### Testing

`cypress/e2e/local-encryption.cy.ts` checks that, once sync has stopped, every sealed record has the sealed shape, no plaintext databases or `indexDoc` remain, and a person's name appears in no IndexedDB database, localStorage key or Cache Storage entry. Automerge DEFLATE-compresses larger columns, so that search only proves anything if a short name appears verbatim in unencrypted chunks, which `packages/vault-client/src/worker/localEncryption/localEncryptionControl.spec.ts` checks.

## Session tokens

A session token can't read anything without the keys, but it can make authenticated writes: soft-delete every item with payload-less tombstones, overwrite snapshots, or upload a garbage keyring that locks every device out. So:

- **The token is kept only in memory** (each realm's `setApiAuthToken`). Every unlock gets a new session and passes it to the sync worker (`initRepo`, `updateAuthToken`). Unlocking and locking delete `authDatabase`, where earlier builds stored it.
- **The server stores only hashes of tokens** (`hashSessionToken`) and rejects records that hold a raw one.
- **Sessions last 72 hours** (`SESSION_EXPIRY_MS`). Unlocked clients re-establish an expired session silently from the key hash.
- **Locking ends the session.** `clearKeyData` (locking, removing the account from the device, a failed login) calls `accounts.logout` without waiting, and so does a login whose session arrives after the vault was locked. Offline, the session is left to expire.
- **Locking can't be undone by a request in flight.** A keyring that finishes loading after the keys were forgotten (`VaultKeyState.isCurrent`) is dropped. It would put the keys back in memory, or, after another login, fail to open with that login's master key and clear its keys.
- **Keyring uploads prove the master key.** `accounts.updateKeyring` requires `currentAuthToken`, as `changePassword` does.
- **Accepted risk: a stolen token can still write.** Sessions renew on use, so a token taken from a running, unlocked app works until that tab locks or the password is changed. Signed writes would fix it, and we've decided not to build them: [signed-writes.md](signed-writes.md) says why, and what would change that.
