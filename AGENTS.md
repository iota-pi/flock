# Flock

Flock is a personal pastoral-care (PRM) PWA. It is local-first and works offline, using Automerge CRDTs with end-to-end encrypted sync to an AWS backend. The server never sees plaintext.

**Stack:** React 19, MUI 9, Zustand and React Router 7 on Vite and TypeScript. Automerge runs in a Web Worker and talks to the main thread via Comlink. The server is Fastify + tRPC on Lambda (SST, ap-southeast-2) with DynamoDB.

## Commands

```bash
yarn start            # Docker DynamoDB + Vite + local API server
yarn test run         # Vitest once (plain `yarn test` watches)
yarn test:sync-model  # Only the sync model property test (slow; CI runs it in its own job)
yarn typecheck
yarn lint
yarn knip             # Unused files, exports and dependencies
yarn initdb           # Create local DynamoDB tables (DYNAMODB_ENDPOINT=http://localhost:8000)
yarn e2e              # Cypress (needs `yarn start` running)
yarn e2e:app-update   # Builds the app and updates it from one version to another in Chrome
```

`docker compose up -d` runs two DynamoDB Locals: `dynamodb` (port 8000) keeps `yarn start`'s data, and `dynamodb-test` (port 8001) is in memory for unit tests, which create its tables themselves (`vitest.dynamodb.ts`). Tests always use 8001 (or `TEST_DYNAMODB_ENDPOINT`), whatever `DYNAMODB_ENDPOINT` says.

CI runs `test run`, `typecheck`, `lint` and `knip` on every PR, so run all four before calling work done. CI runs the sync model test (`packages/vault-client/src/worker/syncModel.integration.spec.ts`) as a separate job with a fixed seed, and a nightly workflow runs it with a random seed and many more runs.

Type checking uses TypeScript 7, but typescript-eslint still needs the TypeScript 6 API. So in every `package.json`, `@typescript/native` is TypeScript 7 (which provides `tsc`) and `typescript` is an alias for the TypeScript 6 API (`tsc6`). Keep both entries the same in every workspace: `@trpc/server` has a `typescript` peer dependency, so different versions install it twice and break `instanceof TRPCError`. Once typescript-eslint no longer needs TypeScript 6 (typescript-eslint/typescript-eslint#13496), go back to a single `typescript` entry.

## Style

- Use vitest globals and don't import them from `vitest`. Type-only imports are allowed, and lint enforces this.
- Don't use `++`/`--`. Write `+= 1`/`-= 1`.
- MUI imports must use the full path (`@mui/material/Button`), not a barrel import (lint enforces this).
- After moving code, update the imports. Don't leave compatibility re-exports behind.
- Unit tests are co-located `*.spec.ts` files. Sync integration tests are `packages/vault-client/src/worker/*.integration.spec.ts`.
- Test files share module state (`isolate: false`), so don't use `vi.mock`. Spy on module namespaces in `beforeEach` (`vi.spyOn`, or `spyOnExports` from the test utils), and spy on packages through the mutable copies the setup files mock them with (lint enforces this).

## Where things live

The vault (sync engine, client crypto and server) is a reusable library in three Yarn workspaces under `packages/` ([docs/vault-extraction.md](docs/vault-extraction.md)): `@vault/shared`, `@vault/client` and `@vault/server`. They export TypeScript source with no build step. Library code must not import Flock code or undeclared dependencies, and lint enforces this. Flock imports library code only through the packages' entry points: `@vault/shared`, `@vault/client` (main thread), `@vault/client/worker` (the sync worker and the hooks it calls), `@vault/client/kdfWorker` (the Argon2id key derivation worker), `@vault/client/storageNames`, `@vault/client/databaseExists` (checks for an IndexedDB database without creating it, for code on either side), `@vault/client/automergeWasm` (the URL of Automerge's wasm, which the engine loads itself; Flock only prefetches it), `@vault/server` and `@vault/server/dynamo`. When Flock needs something new, export it from one of these rather than adding a deep path. `@vault/client` may only import types from `@vault/server`. Flock plugs in through the interfaces in `packages/vault-client/src/worker/domain.ts` and `packages/vault-client/src/client/host.ts`.

- `packages/vault-client/src/worker/` contains the sync engine, which runs in a Web Worker. `sync.worker.ts` is the Comlink API surface (started with `exposeSyncWorker`) and `SyncWorkerContext.ts` wires the components together, building them with one builder per layer (`layers/`).
- `packages/vault-client/src/client/` is the main-thread side: `SyncBridge`, worker lifecycle and health/restart.
- `packages/vault-client/src/worker/LocalDocs.ts` loads, saves and compacts the docs in IndexedDB. Its on-disk format must not change (docs/sync-design.md, "Doc storage").
- `packages/vault-client/src/worker/docStore/` handles Automerge doc find/create/change/hydrate, applying log changes, plus the account item index.
- `packages/vault-client/src/utils/` holds the general helpers (`logger`, `errorMessage`, `abort`, `retry`), the IndexedDB access (`IndexedDBConnection`, `KeyValueStore`) and the concurrency primitives (`SingleFlightGuard`, `AsyncMutex`). Use them; don't hand-roll new ones. The logger is private to the library: Flock's client code (including the migration app) logs through `createLogger` from `src/utils/logger.ts`.
- `packages/vault-client/src/shared/storageNames.ts` names every IndexedDB database, BroadcastChannel, Web Lock and localStorage key. Flock's names (`src/app/vault/storageNames.ts`, pinned by its spec) must never change. Library specs use `createVaultStorageNames('test')`.
- `packages/vault-client/src/keys/` holds accounts and keys: client crypto, the keyring (`Keyring`, which the worker receives as a `KeyProvider`), KDF, sessions, biometrics, and the account and tRPC calls they make.
- Dependencies point one way: `client/` and `worker/` may import `keys/`, but `keys/` imports only the neutral `utils/` and `shared/`, which import none of the other three, the worker never imports `client/`, and `client/` imports only types from the worker, since a value import would bundle worker code and its dependencies into the page (lint enforces all of these). Code that both sides need goes in `utils/` or `shared/`, and calls only the worker makes (such as `SyncApiClient`) live in `worker/`.
- `packages/vault-shared/src/` holds the wire schemas, IDs and size limits shared by client and server.
- `src/app/vault/` is Flock's vault wiring: the worker entry, item codec and hooks, the `SyncBridge` instance and session (lock/remove) flows.
- `src/migrate/` is the migration app, a second page served at `/migrate/`. It holds the compatibility code for legacy formats (`legacy/`) and runs it for devices and accounts below `MIN_DEVICE_DATA_VERSION` or `MIN_ACCOUNT_DATA_VERSION`, which the main app sends there. The main app may only import `src/migrate/detection.ts`, and lint enforces this. Add any code kept only for older data or builds to "Retire when" in [docs/vault-extraction.md](docs/vault-extraction.md).
- `src/state/` is the Zustand store (composed slices).
- `src/deployments.ts` holds each deployed site's public settings, chosen by hostname when the app loads. CI builds once with no secrets and ships that build to every stage, so nothing stage-specific can come from build-time env vars.
- `packages/vault-server/src/` is the vault's server code: tRPC routers (`accounts`, `items`, `sync`), services and the DynamoDB driver. `src/vault/` is Flock's server: `trpc/routers/flockAccounts.ts` (reminders and push subscriptions), `trpc/routers/migration.ts` (the migration app's legacy procedures), `trpc/root.ts`, `flockDriver.ts`, `flockDataVersion.ts` (what counts as migrated), the notifier and migrations.
- DynamoDB has four tables, defined in `sst.config.ts`:
  - `FlockAccounts` (key `account`). Its sparse `ReminderScheduleIndex`, which only accounts with reminders on are in, is what the notifier reads. It replaced `ReminderIndex`, which can be removed in a later deploy, once the notifier's switch has been deployed.
  - `FlockItems` (key `account` + `item`). `fetchManifest` queries its `ManifestIndex`, which holds only what the manifest reads, so a manifest isn't billed for every snapshot. A new manifest field must be added to the index's projection.
  - `FlockSyncLog` (key `account` + `seq`), with a 30-day TTL. Row 0 is the log's head.
  - `FlockLoginThrottle` counts failed logins per hashed account ID, whether or not the account exists, and sign-ups per network (an HMAC, so it never holds an IP address). It's left out of backups, so that expired rows don't outlive their TTL.

## Sync: rules that must hold

Read [docs/sync-design.md](docs/sync-design.md) before changing or reviewing anything in `packages/vault-client/src/{worker,client,shared,utils}/` or `packages/vault-server/src/services/`. It explains why each rule below exists. For keys, sessions or anything stored on the device, read [docs/local-encryption.md](docs/local-encryption.md).

1. **The local Automerge doc in IndexedDB is the source of truth.** The log (incremental changes) and snapshots (full binaries) only deliver it. The server is a blind relay and never merges.
2. **Never reuse an item ID or recreate a doc under an existing ID.** Deletes are terminal soft-deletes (tombstones). Oversized items (>350 KB, or with a change too large for a log row) are handled by `recreateOversizedItem` with a new ID, never by in-place compaction. Keep the `hasDataInStorage` guard in `AutomergeDocStore.changeOrCreate`. The one exception is the account settings document, whose fixed ID devices may create concurrently; it is never deleted or recreated.
3. **Never hard-delete server items.** Manifest sync would treat a missing item as an offline creation and re-upload it. The one exception is deleting a whole account (`accounts.deleteItems`), which first stops the account logging in and ends its other sessions, so no device can upload them again.
4. **`SyncPoller.executePoll` must return `'failure'` if anything threw.** Reporting `'success'` resets backoff and can cause a 0ms re-poll loop. Waiting on a gap is never an immediate pull.
5. **Shut down the docs (`LocalDocs`) before clearing IndexedDB.** Clear an account's local data only with `clearAccountLocalData`, once the worker has closed.
6. **`LocalDocs`' `onChange` runs in the same step as the change to the doc**, so what it calls must not throw or edit docs.
7. **`ClientEventHub.emit` doesn't await listeners.** Async listeners must synchronize themselves.
8. **Snapshot reconciliation and uploads compare server-assigned `version` with the local `baseVersion`**, not timestamps. Read the `baseVersion` sent with a snapshot in the same synchronous step as the doc's save.
9. **Encrypt and decrypt snapshots and log rows with the ID of the item they belong to** (`encryptBytes(bytes, itemId)`, `decryptWithKeyResolution(payload, { docId })`), and snapshot heads with purpose `heads` as well. Every server path must keep the ciphertext's `format` field, and every item write must set or remove `heads`.
10. **Never write user content to local storage unsealed.** Seal and open outside IndexedDB transactions (awaiting WebCrypto inside one throws `TransactionInactiveError`). A record that fails to decrypt throws; it's never treated as missing, and local data is never reset without the user confirming (docs/local-encryption.md).

## Intentional designs (don't "fix" or flag these)

- The server refuses a live snapshot built on an older server version than the one it has (`baseVersion`), and the client then merges the newer one and uploads again. A conflict isn't a failure. Clients that don't send `baseVersion` still overwrite whatever is there (last write wins), and deletes are never checked. Hydration is a CRDT merge, so stale snapshots never harm a local doc.
- Pull queries are strictly `seq > after` with no lookback window. A lookback previously caused infinite re-downloads.
- Password change invalidates all other sessions.
- A deleted item the server has uploads a payload-less tombstone snapshot, as does an oversized deleted item. Manifest sync doesn't push a locally tombstoned item that the manifest lacks.
- The server drops a deleted item's snapshot, legacy `cipher` and heads on every tombstone write, keeping only its metadata, `version` and `modifiedAt`.
- Lambda runs in UTC. The client converts with `date-fns-tz`.
