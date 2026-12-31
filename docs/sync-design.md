# Sync Design Notes

Why the sync system (`packages/vault-client/src/{worker,client,shared,utils}/`, `packages/vault-server/src/services/`) works as it does. [AGENTS.md](../AGENTS.md) lists the rules; this file explains them. Read the relevant section before changing or reviewing sync behaviour. How each class works is in its own doc comments, and timings are in `packages/vault-client/src/shared/syncConfig.ts` (`SYNC_TIMEOUTS`).

## Data flow

```
User edit → Automerge doc change → pending mark → two outbound paths:
  1. Incremental: ChangeOutbox → getChangesSince(doc, serverHeads) → log append → acknowledgement marks the item dirty
  2. Snapshot:    SnapshotPusher → push to the log first → server snapshot upload

Server → two inbound paths:
  1. Incremental: SyncLogPuller → loadIncremental into the doc
  2. Snapshot:    ItemReconciler → fetch snapshots → hydrate docs (SnapshotFetcher), for the items
                  ManifestSyncManager finds missing (calculateSyncDeltas) and those needed on their own
```

The local Automerge doc in IndexedDB is always the complete, authoritative state. The log, snapshots and server rows only deliver it. The server can't decrypt anything, so it never merges or reconciles.

### The poll

All of it runs in one loop. `SyncOrchestrator` runs one poll at a time, waiting for an aborted one to settle too, and `SyncPoller.executePoll` is a fixed pipeline, so every phase shares one online state, abort signal, auth pause and backoff, and no two uploads overlap:

1. **Catch-up's manifest sync,** if the device may be behind the log's TTL (see "Gaps"). A manifest sync includes its fetches, so nothing after it runs until they're done.
2. **Push pending changes and read the log.**
3. **Manifest sync,** if one is requested or the periodic one is due. Catch-up's comes first if the response's clock showed that the device is behind after all.
4. **Heal:** `ItemReconciler.runDue`, which fetches the snapshots due on their own and applies parked rows. It comes after the manifest syncs, so a manifest sync makes the waiting items due without asking for another poll.
5. **Upload snapshots,** if that was requested. It's the only place they're uploaded, and it comes last, so a device merges the server's newer snapshots before it replaces any.

## Sync log

Each account has one strictly ordered log, the `FlockSyncLog` table, keyed by `account` and `seq`. `sync.pollLog` pushes messages and reads the log in one mutation.

### Server

- **Rows are contiguous.** Every committed push uses exactly the next seqs, and a failed push uses none. One `TransactWriteItems` updates the head row (`seq: 0`, with the condition `head = :expected`) and puts each message. The head row isn't on the `FlockAccounts` record, because `extendSession` writes that, and a write to an item in a running transaction fails. All of an account's appends serialise on the head row, which is fine for one user's devices.
- **Reads are consistent `Query`s on the base table,** strictly `seq > after`, with no GSI, page token or lookback. `Query` is read-committed, so it may show some rows of a multi-row transaction and not others. Contiguity makes that harmless, because a missing seq shows that a row may still be on its way.
- **A page ends before a fresh gap** (`readLog`). If a seq is missing and the next visible row is under `FRESH_LOG_GAP_MS` (a minute) old, the server reads again after about 50ms. If the gap is still there, the page stops before it, with `truncated: true`.
  - A truncated page isn't the end of the log, but it never sets `hasMore`: reading again at once would return the same page, in a 0ms loop.
  - An older gap is passed through, since its rows have expired or been lost. So a gap holds reading up for a minute at most.
  - Missing rows with nothing visible after them don't show as a gap. The next read is still after the last row returned, so it returns them once they're visible.
- **A row's `encryptedMessage` is a run of Automerge change chunks** encrypted with the item's ID. An item's change set can span several rows, in dependency order.
- **Rows expire after `SYNC_LOG_TTL_DAYS` (30).** Snapshots are the lasting copy.

### Outbound: from the doc

There's no write-ahead log. The doc is the only copy of a change, so nothing can be pruned, compacted or stuck in flight.

- **Server heads** (`ItemSyncState`) are heads whose every ancestor is on the server, in the log or in the item's current snapshot.
  - They must be heads the doc has: for heads it lacks, `getChangesSince` returns the whole history without throwing.
  - A snapshot the device merges or already holds moves them to the frontier of their old value and the snapshot's heads (`ItemSyncState.recordMerged`), never back. Otherwise a stale snapshot would make the next push resend everything after it.
- **A pending mark** (`ChangeOutbox`) says an item may have changes after its server heads. It's a hint, and a false one costs an empty check.
  - **An edit resolves only once its mark and its doc are stored,** so it survives an engine that stops or crashes before pushing: the doc changes in memory, the mark is stored, the doc is stored, the index is updated if need be, and the call resolves (`ItemOperations.storeEdit`). The mark goes before the doc because nothing pushes a stored edit that has none, while a mark with no edit only costs a check. A created item is stored and indexed before it's marked, as manifest sync pushes any listed item the server lacks. Merging a snapshot that lacks local changes marks the item first too. Marks are written through at once, not by the debounced save, and during shutdown too.
  - A mark clears only if its tick is still the one the push read before reading the changes, compared with the stored mark in one transaction.
  - If storage is full, the edit stands: it and its mark stay in memory, the user is told, and `StorageRecoveryService.retrySave` writes it later, along with the docs of every pending or dirty item. Those cover every edit that may be unsaved, since a mark clears only once its doc is stored.
  - If the doc can't be stored for another reason, the edit stays in memory with its mark as well, so it isn't rolled back, but the user is told that it may not have been saved (`mutationFailed`). The next flush of the doc (another edit, a push or a clean shutdown) stores it.
  - A new mark keeps the old one's `createdAt`, so a stuck item's age shows however often it's edited. `blocked` records why a push skipped it.
- **Push** (`ChangeOutbox.pushItems`) reads the changes under the item lock, compresses the larger ones (`compressChange`) and splits them into rows of at most `MAX_INCREMENTAL_MESSAGE_BYTES`. A compressed change is part of Automerge's own format, so every build's `loadIncremental` reads it. **After the acknowledgement, the order matters:** store the doc, save the server heads and dirty flag together, then clear the mark. The push reads the doc in memory, so clearing the mark first could lose changes that never reached storage. If a step fails the mark stays, and the next push repeats the save. A resend is harmless, because Automerge ignores duplicates.
- **One exchange at a time.** Exchanges run only in polls, so each reads from the cursor the last one left, and `LogExchange` needs no lock. An acknowledgement is recorded before the entries that came with it are applied, and even if the poll was aborted meanwhile, since the rows are stored by then. A session that is shutting down records nothing, because it can't mark the items dirty; its next start resends them.
- **A change too large for a row, even compressed,** quarantines its item as `oversized` (`OversizedItems`), for the user to recreate. The row limit is what the snapshot limit allows, so the item's snapshot would be too large as well. The snapshot build can't find that out itself: the item stays `deferred`, as its change never reaches the log, so `SnapshotPusher` takes it out of the queue. The mark stays.
  - A deleted item needs only its tombstone, so its mark is cleared once the item owes that.
  - A held item is quarantined only once the server's snapshot has merged (see "Held snapshots").
- **An item the server refuses on its own** (400, 413 or 422), which would otherwise fail every push for good, is quarantined as `pushRefused`. It keeps its mark, but is sent again only once it's marked again (an edit, or the user's Retry) or in the next session. A push that gets through makes it dirty, and its stored snapshot clears the quarantine. A deleted item is left to its tombstone instead.

### Inbound: `SyncLogPuller`

For each entry of a page, in seq order: check contiguity, skip an own echo, decrypt, then apply. At the end of the page, store the docs it touched, index their items, and only then move the cursor. So the cursor never covers a change the device didn't store (rule 1), in memory or saved, and this is the only place that has to see to it.

- **A page counts as a whole.** If a row can't be parked, or storing or indexing fails, the poll fails (rule 4) and the cursor, `lastPullAt` and catching up stay as they were. The next poll reads the page again, and applying a row twice changes nothing. So does the next session, after a shutdown part way through a page.
- **The debounced save** writes the item sync records, then the cursor, and nothing else. `pulledAt` has to be stored first (S2), so if the records can't be saved, neither is the cursor.

- **Own echoes** aren't applied and don't count as "another device" for clearing a `pullDecryption` quarantine, including when a page is read again. The cursor still waits for their docs: if the acknowledgement couldn't store the doc, the row brings the changes back after a crash.
- **Decryption always comes first.** `loadIncremental` applies what it can of truncated or garbage bytes rather than throwing, so AES-GCM authentication is what rejects a damaged row.
- **A doc that isn't loaded** never becomes an empty one: a row with missing dependencies parks, and the rest goes through `hydrateAutomergeDocumentBinary`, which merges into stored data and refuses to create a doc over it (rule 2).
  - **A doc counts as loaded only once it has changes** (`LocalDocs.find`, which `AutomergeDocStore` looks every doc up with). An empty doc taken for one that's loading would have nothing to push, so its pending mark would clear, and an edit to it would start a second history. So reads, pushes and edits wait for the load. If it fails, they're refused, and the next one reads the doc again.
- **Applying never marks an item pending.** Server heads follow the doc only if the item isn't pending and the doc matched them before the row. Otherwise the doc has changes of its own, and moving the heads past them would mean they're never pushed.

### Gaps

A gap is a missing seq between the cursor and the next visible row. The server ends a page before one that may still fill (see "Server" above), so the client never has to judge how fresh a gap is:

- **A truncated page isn't the end of the log.** Its rows are applied and the cursor moves past them, but `lastPullAt` and catching up stay as they were, and it never counts as more pages (rule 4): the next poll comes at the normal rate.
  - It can be empty, even while this device's own new rows sit behind the gap. They're still skipped as echoes once they're visible.
  - If it ended catch-up, rows that expired before a fresh one would be reported as lost a minute later.
- **A gap in a page is passed.** Its rows expired, or were lost. Losing one can't happen by design, so the puller logs an error and requests a manifest sync, unless it's catching up.
- **Catch-up.** A device with no finished pull, or whose last one was more than `logCatchUpAge` (25 days) ago, may be behind the TTL. It runs a manifest sync before it reads the log, because the first visible row may still look contiguous. Until its next pull that reaches the end of the log, gaps are expected and cause no error.

Where reading stopped, and whether the device is catching up, is one state value moved by the pure `transitionLogPull` (`logPullState.ts`).

**Nothing else waits for a gap to fill.** Snapshot uploads and rewrites come after catch-up's manifest sync (see "No uploads before catch-up"), but don't wait for the end of the log. A snapshot that lacks the unread rows is like any other stale one: the server refuses it if a newer one is stored (see "Version-checked uploads"), and otherwise S2 covers it. A held item (see "Held snapshots") waits for the server's snapshot to merge, whichever rows have been read.

**Clients from before `truncated`** take a truncated page for the end of the log. They skip nothing, as the cursor stops before the gap. One that is catching up can finish early, and then counts expired rows as lost, which costs a logged error and one more manifest sync.

**Catch-up goes by the server's clock.** `lastPullAt` is the server's time at the last pull that reached the end of the log, so it's compared with the server's clock as this device last saw it: its own clock plus the offset from the latest page (`SyncLogPuller.serverNow`). Comparing it with the device's clock would leave a device whose clock is days fast never caught up. Before a session's first page the offset is unknown, so that check uses the device's clock. `LogExchange` then checks again with the response's `serverNow` (`dropPageIfBehind`): if the device is behind after all, it drops the page, runs the manifest sync and reads the log again.

### Parked entries and the `ItemReconciler`

An entry that can't be applied yet (a failed decryption, a missing key, missing dependencies or a doc that won't load) is parked as ciphertext, and the puller moves on. The `ItemReconciler` owns those items.

**It's also the only thing that fetches snapshots.** A manifest sync hands it the items the device lacks (`fetchMissing`), and anything else that needs one item's snapshot calls `reconcile(itemId, { fetch })`.

- **Each response is merged and stored before the next is requested** (`SnapshotFetcher.fetchSnapshots`), so a request that fails loses none of the earlier ones. A new device has to fetch the whole account, and on a poor connection it may never get through every request in one go. Quarantines are recorded with their batch too.
- **A manifest sync's fetches are complete when `fetchMissing` resolves.** It says whether every item merged. If a request failed as a whole it throws, and so does the sync. Nothing else keeps track: what's still missing is worked out from the base versions at the next sync.
- **It tracks only items whose fetch failed,** so a large download uses no memory for its items here and never shows as healing.
- **A sync fetches everything it finds missing, whatever an item's backoff,** and counts towards that backoff. It doesn't stand in for a fetch that was asked for, though, which still runs in the heal phase. Catch-up syncs before it reads the log. So only a merge after an item's rows have been read shows that the server's snapshot lacks some of them, and that this device should upload one.

- **Retries.** It fetches the item's snapshot at once, then re-applies the parked rows in seq order until nothing is missing. Later rows for the item, manifest syncs and keyring updates re-apply them, but only the first attempt, a keyring update and the backoff (`GAP_HEAL_DELAYS`) fetch the snapshot again: authors upload one only about hourly.
- **A fetch that fails for one item** (the response lacks it, the server refuses it, its key hasn't come, or merging it throws) doesn't fail the poll. The item stays with the reconciler, whoever asked for the fetch, and is fetched again on the same backoff, which settles at hourly and never brings a poll forward. That ends when:
  - its snapshot merges, or the item turns out to be deleted;
  - the snapshot is quarantined, because it won't decrypt or failed to merge `REPEATED_ERROR_LIMIT` times in a row. A keyring update, a newer version or the user's Retry fetches it again;
  - a manifest shows that the server doesn't have it. `restoreMissing` and "Replace from server" run a manifest sync before the fetch, so theirs isn't repeated at all;
  - a manifest sync finds nothing newer to fetch for it, or skips it as quarantined.
- **A row that waited for its key** may turn out to lack earlier changes, or not apply, once it decrypts. The next poll then fetches the item's snapshot, before the user is told anything. The item may have been deleted meanwhile, and a manifest sync only records the version of a deleted item this device doesn't have.
- **After a day** (`missingChangesQuarantine`) of missing dependencies or failing to apply, the item is quarantined as `missingChanges`. It stays usable and keeps retrying, and a heal clears the quarantine. The day counts from when it started waiting for changes, not from an earlier fetch that failed.
- **A row that won't decrypt** quarantines its item as `pullDecryption` after `MAX_PULL_RETRIES` (5), and is dropped once the quarantine is recorded. **A row waiting for a key** is never quarantined.
- **A fetch asked for while its item is being fetched or healed** (the user's Retry, say, or a new key) is made at the next poll, whatever came of the first.
- **A keyring update** also re-fetches every item quarantined for its server copy (`isServerCopyQuarantine`).
- **Replace from server** (`replaceFromServer`) rewinds the log, removes the local copy, makes the item's fetch due and polls. See "Replacing an item" below.

### Rewinding the log

An item whose local copy is gone needs more than its snapshot: the cursor has passed rows whose changes may be in no snapshot yet. So `SyncLogPuller.rewind` takes the device back to a new device's position (cursor 0, no finished pull). Catch-up then runs as usual: a manifest sync, then every row still in the log, with nothing uploaded until the manifest sync has run (and the item's own for longer: see "Held snapshots"). Applying a row twice changes nothing.

- **The rewind is saved before the copy is removed,** so a crash can't leave the copy gone and the cursor past its rows. If it can't be saved, nothing is removed.
- **Both run between polls** (`SyncOrchestrator.runBetweenPolls`). A poll between them could move the cursor past the rows again, and one reading a page would take the rewound cursor for a gap.
- **This device's own rows are applied,** not skipped as echoes, including any a truncated page stops before.
- **An indexed item with no local data** (`restoreMissing`) does the same, once per item a session. Fetching the item reports it missing again, as does every read of one the server has no copy of.

### Replacing an item

Nothing reports back how the item's own fetch went, so `replaceFromServer` works it out from what the polls leave behind. It releases the quarantine only if all of these hold, and otherwise the user can try again:

- **The polls succeeded, up to the end of the log or a truncated page.** One that failed, or never ran because the device is offline, may have restored only part of the item. The item may be on a later page than the first. Rows behind a fresh gap need no second try: the cursor is before them, so a later poll applies them.
- **The item is in storage.** This alone proves little: the log may have restored the item though its snapshot failed to download, and an earlier try may have left a copy. A fetch that fails for one item doesn't fail the poll.
- **The server's snapshot has merged, or the server has none.** Before the copy is removed, the item's base version is set back to 0. So once the manifest these polls fetch shows a snapshot, the item is held until one merges (see "Held snapshots"). If the manifest lacks the item, the log's rows are all the server has, and restoring them is a complete replacement.

If any fails but the device has a readable copy all the same, such as one the log restored, the recovery entry's detail becomes `serverCopyUnavailable`, and Flock's recovery dialog then offers "Overwrite with local cache" too, after a warning that the copy may be incomplete. The offer rests on that code alone, never on the `localDecryption` kind. If the restored copy later fails to decrypt, the report puts `decryptionFailed` back, which withdraws the offer.

Other items failing to sync changes none of these. The reset is stored, so if the snapshot couldn't be fetched, later manifest syncs try again, after a restart too. One that failed to decrypt waits for a newer version, as any quarantined item does. Otherwise the old base version would say the device has a snapshot whose changes went with the copy. `restoreMissing` does the same for the same reason.

### Poll result contract

`executePoll` returns `'success' | 'failure' | 'auth-failure' | 'no-poll'`:
- `'success'` resets backoff. Return it only when the whole cycle had no errors.
- `'failure'` backs off exponentially. Return it whenever any phase throws.
- `'auth-failure'` pauses polling until a flush, a forced poll (`pollNow`) or a restart, and tells the user the session has expired. Return it only when the server refused the session.
- `'no-poll'` leaves backoff unchanged. Return it only when the poll's own signal aborted, or the session is offline or shut down. An error's name doesn't show that: a storage transaction the browser aborts throws an `AbortError` too, and is a failure.

If any I/O throws and the poll still reports `'success'`, backoff resets while `hasImmediatePendingPulls()` stays true, and the result is a 0ms re-poll loop. The schedule is a pure function (`transitionPoll` in `pollSchedule.ts`), whose spec pins this: a failure never schedules at 0ms, even with a flush pending or more pages to pull.

**A flush isn't remembered while the tab can't poll.** Every poll pushes all pending marks and runs whatever else is due, so the first poll after being offline or paused for auth does what the flush asked. Only a flush made during a poll runs another, since that poll may have read the marks already.

**A quota 429 is not a failure.** Either quota (log bytes or storage) defers every outbound write for `outboundQuotaRetry` (10 min, `OutboundQuota`), and inbound work carries on. Otherwise every device of an account over a quota would stop pulling. Marks and dirty flags stay, and so does a request to upload snapshots, which the first poll after the deferral serves. Only a flush by the user or the page closing, or a new rewrite, lifts it sooner.

**A refresh that gets no answer is an outage, not an auth failure.** Nothing restarts paused polling, so a device that paused because it couldn't reach the server would stop contacting it for good. So `handleSessionExpired` reports `unreachable` for a network or server error, and the poll returns `'failure'` and keeps retrying. The same goes for a refresh the main thread doesn't answer within `tokenRefresh`.

**When a manifest sync fails the poll.** A manifest that can't be fetched, or a snapshot request that fails as a whole (an outage, a 5xx, a rejected session, an outdated build: `isRequestFailure`), throws. The sync is then still due, so it's tried again with the poll's backoff, and fetches only what hasn't merged yet. Items that fail on their own (a snapshot that won't decrypt or hydrate, a missing key) only leave the sync incomplete, so one broken item can't block sync.

**A response the server didn't write counts by its HTTP status.** A gateway or proxy in front of the server can answer with its own JSON, which tRPC can't read as an error. `classifySyncError` then takes the status from the response (`meta.response`), so a gateway's 503 is an outage like any other. A body that isn't JSON, such as an HTML page, counts the same way (`withReadableErrors`), but a successful response with one has no status to go by, and isn't an outage. Nothing tells a gateway's 429 from a quota's, so it defers outbound writes too.

### Poll cadence

`SyncOrchestrator` picks a rate each time it schedules a poll. Failure backoff overrides all three, and local edits flush at once.

- **Active (10–15s):** the tab is visible, with input or changes pulled from another device in the last `activityWindow` (2 min).
- **Idle (30s):** the tab is visible but nothing happened lately.
- **Hidden (5–10 min):** the tab is hidden.

Coming back to a tab polls now and resets backoff, unless one finished in the last `foregroundPollMinGap` (10s). There's no server push: Web Push would show a notification for every nudge.

## Snapshot coverage

Two rules (`ItemSyncState.isCovered`) keep every change in some snapshot, and make a snapshot that replaced another device's a superset of it again. That matters because a device that hydrates after the TTL has only snapshots to go on.

- **S1. Log before snapshot.** `SnapshotBuilder` builds a snapshot only when the doc has nothing after its server heads, checked in the same synchronous section as `Automerge.save`. Otherwise it returns `deferred`, and the caller pushes and builds again. So every change in a snapshot is already in the log.
  - **Pending marks rely on it.** Merging a snapshot, or finding that the doc already holds it, moves the item's server heads up to the snapshot's (`recordMerged`), and a push sends only what comes after them. If a snapshot could hold a change the log lacks, a manifest sync that ran before that change was pushed would count it as logged. The next push would find nothing to send and clear the mark, so the change would never reach the log and nothing would show as waiting.
  - **So the server's version check doesn't replace it.** That check stops a snapshot being replaced by one that lacks its changes, but not this. If that snapshot then couldn't be decrypted and its author was gone, the change would be lost. `logCoverage.integration.spec.ts` covers these cases, which the sync model doesn't find.
- **S2. Backstop at manifest sync.** A device that holds a change must upload it if nobody else does. `ManifestSyncManager` marks an item dirty when its doc contains the server snapshot's heads and has others too. It checks:
  - snapshots newer than `baseVersion`. The dirty flag is set before the new base version is saved, so one save writes both: after a crash that kept only the version, nothing would look at the item until the grace period below ends;
  - items with pulled changes no snapshot has confirmed after a day (`pulledAt` in the sync record, `pulledChangesGrace`), which gives the author its chance first. A `pulledAt` later than now came from a clock that was ahead, and counts as past the day. Their server version equals `baseVersion`, so nothing else would look at them. `pulledAt` must be saved before the cursor passes the row, or a parked row is deleted.
- **Edits that lost their mark.** Builds before 2026-12-25 could clear an item's mark while its doc was still loading, which left the edit only on that device. So once a manifest sync has merged what it could, `findStrandedEdits` marks each item pending whose doc has changes after its server heads and no mark. It leaves out items that are deleted, quarantined, held or didn't merge, and those the server's snapshot covers in full, so it marks nothing in normal use.

**Why a stale snapshot can't stay stale.** The server refuses such an upload from a build that sends base versions, so this takes an older one. Say A and B upload snapshots that each lack the other's change, and B's, from an older build, wins. A's base version is now behind, so its next manifest sync looks at the item, finds changes B's snapshot lacks and uploads. If A never comes back, another device that pulled its change uploads once the grace period is over. So the server's snapshot can lack a change for up to an hour, or a day if A never returns. Only a device that hydrates without reading the log is affected, and a new or long-away device reads the whole retained log. If A never returns and every device that pulled the change stops syncing within the day, the log row is its only copy on the server, and it goes when the row expires.

Don't add a recheck by the later writer: an earlier one needed a store, a log-head read on every upload and a step on every pulled page, and S2 heals the same race.

## Snapshot uploads

- **They're lazy.** A snapshot rewrites the whole item, so it's the most expensive write (about one WCU per KB), while the log already delivers each change for 30 days. So an edit's snapshot waits for the next manifest sync, up to `manifestSyncInterval` (1 h) away while the app is open. The wait only has to stay well under `pulledChangesGrace`, or pulling devices upload duplicates under S2. Hiding the page flushes the log push, not snapshots.
- **The manifest sync decides when.** `SnapshotSchedule` holds one flag for the session: whether the next snapshot phase uploads every dirty item. A manifest sync sets it once it has merged what it could, and the same poll uploads them. Never upload before the manifest is fetched: the server would refuse uploads over newer snapshots the device is about to merge.
  - **Some things don't wait for one,** and set it themselves: a flush, a rewrite, a recovery action, local changes found while merging a snapshot, and a failed upload. A push's acknowledgement doesn't. A request never brings a poll forward, so an upload that keeps failing can't loop polls.
  - **The snapshot phase takes the request when it runs,** even with nothing dirty, or a later edit's snapshot would go up at once. A quota deferral leaves the request for the first poll after it.
- **Dirty items** owe the server a snapshot. A push's acknowledgement marks them. Within a session each has a tick, and an upload clears an item only if its tick hasn't moved, so an edit made during the upload keeps it dirty. Across sessions, the sync record's `dirty` flag carries it: the startup audit (`ItemSyncState.queueFlagged`) re-queues flagged items, which wait for the next manifest sync like any others. A device whose sessions are all short still uploads, because the time of the last clean sync is stored, so the first session more than an hour after it runs one. The audit includes quarantined items, since nothing else would upload what they owe. One whose local copy can't be read fails its builds and leaves the queue (see **Failures**).
- **Docs are stored before upload,** so a stored snapshot never raises an item's base version past what a crash would leave its doc with.
- **Failures.** An item that fails stays dirty for the next poll, which it doesn't bring forward. After `MAX_CONSECUTIVE_SNAPSHOT_FAILURES` (5) it's quarantined. A request that fails fails the poll.
- **No uploads before catch-up.** A device that has been away may lack what the server's newer snapshots hold, and the server would refuse its uploads over them. The order of the poll's phases sees to it: by the snapshot phase, catch-up's manifest sync has merged the server's snapshots, held the items it couldn't merge (see "Held snapshots"), or failed the poll, which leaves any request to upload in place.
- **Flushing** (`flushPendingSnapshots`) requests an upload and runs a poll, which pushes any pending marks first, so their items' snapshots go up too.
- **What the user sees.** The sync indicator counts pending marks only, because a dirty item's changes are already in the log. `getUnsyncedChanges`, for removing an account or exporting a backup, counts dirty items too. Marks older than `stuckPendingAge` (a day) show as delayed, with the reason.

### Version-checked uploads

The server refuses a live snapshot that would replace a newer one than its device has merged. The server still never merges: it only compares versions, and the device does the rest. Each live snapshot in `putSnapshots` carries a `baseVersion`, the server version the device has merged (0 for none), which `SnapshotBuilder` reads in the same synchronous step as the doc's save, so it describes exactly what's uploaded.

What the server does:

- **The write succeeds only if the stored version is no newer,** or the row has none.
- **A refused snapshot is listed in `conflicts`,** with the stored `version` and encrypted `heads` as the manifest gives them. The field is left out when there are none, as an older server always does.
- **A conflict isn't a failure.** The rest of the batch is written, `success` is false only if some write failed, and nothing is added to the storage used. The item is in neither `results` nor `persisted`.
- **Deletes are never checked,** and a tombstone still takes a late snapshot as it always has: the item stays deleted, its version goes up, and that isn't a conflict.
- **Without a `baseVersion`, nothing is checked,** so an older client still replaces whatever is there (last write wins). That's why S1 and S2 are still needed. For those uploads, S2 has the replaced snapshot's author upload again, and hydration merges rather than replaces, so a stale snapshot never takes anything from a local doc.

What the client does with a conflict (`SnapshotConflicts`):

- **It counts no failure.** The item stays dirty, with no step towards quarantine, no failed poll and no change to the backoff. A conflict never asks for a poll or brings one forward.
- **Heads first.** The base version doesn't rise when the log delivers a change, so a device often has everything in the newer snapshot already. The same goes for its own upload whose response was lost. If the doc has all the returned heads, it's stored, that version is recorded as merged, and the item is built and sent again in the same phase, once. If that's refused too, the item waits for the next poll, so devices uploading at the same time can't keep each other busy.
- **Otherwise fetch.** `ItemReconciler` fetches and merges the snapshot at the next poll, whose snapshot phase then uploads the item. Heads that are missing or won't decrypt lead here too, and never quarantine anything.
- **Until that merges, the item is held** (`ItemSyncState.isHeld`), because the server is known to have a newer version than the one merged. That's worked out from versions kept in memory only, which conflicts and manifest sync supply. So each newer version is refused at most once a session, however long its fetch keeps failing, and after a restart the server simply refuses once more. If the fetch does fail, a manifest sync tries again.

**A snapshot that won't decrypt can be replaced, but only that one.** No device could read it, so once it's quarantined (`snapshotDecryption`) its version goes up as the item's `baseVersion` if that's higher than the one merged (`allowReplacing`), and a newer snapshot still conflicts. The version is read back from the recovery entry at start. It isn't recorded as merged. A key that hasn't come isn't a decryption failure, so it never allows this. Nor may a device that has just given up its local copy replace one (below).

**The server counts refusals** (`logVersionChecks`). Each `putSnapshots` request with at least one live snapshot that has a `baseVersion` logs one line, such as `{"event":"snapshotVersionCheck","checked":3,"refused":1}`, and other requests log none. It holds counts only, never anything about the account or its items. To total them per UTC day, run this in CloudWatch Logs Insights on the `VaultApi` function's log group, which keeps a month:

```
filter @message like /"event":"snapshotVersionCheck"/
| parse @message /"checked":(?<checkedCount>\d+),"refused":(?<refusedCount>\d+)/
| stats sum(checkedCount) as totalChecked, sum(refusedCount) as totalRefused, 100 * sum(refusedCount) / sum(checkedCount) as refusedPercent by bin(1d) as day
| sort day desc
```

This is how often the server refuses an upload, not how often a device lacked something. A client can settle a refusal from the returned heads alone, with no fetch, and those count too. An item that's sent again counts again, and a checked snapshot whose write failed counts as checked.

### Held snapshots

An item is held while the server is known to have a newer snapshot than this device has merged (`ItemSyncState.isHeld`). `SnapshotBuilder` then returns `held`, and no snapshot of the item goes up. The local doc may lack what the server's holds, such as a change whose log row is gone. The server would refuse the upload anyway, so holding it saves sending one, and stops the two things the server doesn't check: recreating the item, and calling a replacement complete.

- **Known versions are kept for the session only** (`noteServerVersion`). A manifest sync supplies one for each live item, once it has merged what it could, and so does each conflict. After a restart nothing is held until one of them does, and until then the server refuses the upload. So the hold relies on a server that checks `baseVersion`.
- **It ends** when that version or a newer one merges, when the doc turns out to hold its heads already, when the item is deleted, or when the user overwrites the server's copy (see below). Retrying the item never ends it.
- **An item quarantined after `REPEATED_ERROR_LIMIT` hydration errors stays held.** Its snapshot decrypted, so it's what some device wrote, and the fault may be this device's.
- **The item stays dirty,** but holding it isn't a failure: that would have every poll upload whatever is dirty. It goes up after the snapshot merges.
- **Log pushes carry on,** including those S1 asks for, so other devices get its edits. The check comes after S1's.
- **Deletes aren't held.** They're terminal and the server keeps no content with them.
- **It isn't quarantined as oversized while held, nor recreated.** The copy would lack the change, and the item that has it would be deleted (see "Oversized items").
- **A rewrite reports it as failed.** It stays dirty, so it's rewritten after it merges.

**A base version of 0 means the device gave up its local copy** (`resetBaseVersion`, for "Replace from server" and `restoreMissing`), and no snapshot has merged since. It's stored before the copy goes. The device may then replace no snapshot, not even one that won't decrypt, because its doc may lack what the old copy had. A device that has merged nothing of an item, and knows it only from the log, has no base version at all, and may replace one that won't decrypt. A frozen tab doesn't raise a 0 that another tab stored since.

**A recovery entry's kind describes its `serverVersion`.** A failure of an older version than the recorded one is ignored. Otherwise a late report could make a readable snapshot count as one that won't decrypt, which a later session may replace.

**Overwriting ends the hold.** (A deleted item stays deleted: its tombstone replaces the server's copy.) "Overwrite with local cache" (`forceOverwriteRecoveryItem`) is the user's explicit choice to replace the server's copy, so it ends the hold, marks the item dirty and requests an upload, whether or not the item was held. It can't leave that to a push's acknowledgement, because a good local copy often has nothing to push. One transaction stores the end of the hold and the dirty flag before the quarantine clears (`ItemSyncState.replaceServerSnapshot`): a crash between them leaves the item quarantined with its upload owed, and that upload clears the quarantine. The same transaction records the version the user gave up on as merged, or the server would refuse the upload. That's the newer of the recovery entry's `serverVersion` and what this session has learnt, so a snapshot newer than that still conflicts and is merged. A version this device learns of only after the overwrite is one of those: the user may have been asked about a damaged log row, with nothing to show that another device had uploaded a newer copy. If that one turns out not to decrypt, the upload replaces it after all, unless this device gave up its own copy: the item is then quarantined again, and the user has to overwrite it once more. If the write can't be stored, the user sees the error and the item stays quarantined.

**Known limit:** nothing else on this device replaces a held item's snapshot that never decrypts or merges. Until the user overwrites it or another device uploads a newer one, the item stays quarantined and its edits are only in the log. Rows expire after 30 days, so edits made meanwhile could then be missing from a new device. If the user overwrites one before this session has learnt its version, such as straight after a restart, the item leaves quarantine but stays held until the snapshot merges, or fails in a way that quarantines it again.

### Rewrites

`SnapshotRewriter` re-encrypts, after a key rotation, the snapshots the server still holds under an older key. It works by marking the items dirty and requesting an upload. The snapshot phase uploads them like any others, so a rewrite gets the same limits, quarantine, quota deferral and backoff with no queue of its own, and survives a reload. Every build encrypts under the key active at build time, so marking after a rotation is enough.

A request runs polls until the device has caught up, lists the outdated items from the manifest, marks them dirty once, then runs polls until none is left to upload. Each of the two runs `MAX_REWRITE_POLLS` (5) at most:

- **An item is done once the server stores a snapshot of it under the new key** (`onSnapshotStored`), even if an edit has made it dirty again. A build already in flight may hold the old key, so it doesn't count.
- **The manifest settles the rest.** An item that left the queue with nothing stored is done if it was deleted, and otherwise in `failed` (oversized or quarantined), as is one still dirty after the last poll. The latter stays dirty, so a later poll still rewrites it.
- **Don't check every item against the manifest instead.** `ManifestIndex` is a global secondary index, so a read straight after an upload can still show the old key, and the item would be reported as failed. DynamoDB Local doesn't show this.
- **A poll that fails, or a quota deferral, rejects the request.** Items already marked stay dirty, so sync goes on with them. If it fails while catching up, nothing has been marked and the caller has to try again.
- **Requests take turns,** so one made during another finds only what that one left.
- The key rotation coordinator (`reencryptAllItems` in `keys/reencrypt.ts`) calls `prepare` first, which only catches up, so a device that can't stops before rotating.

**Progress is read from the server.** Starting, resuming and retrying a re-encryption are one operation (`resumeReencryption`): rewrite everything below the active key version (`belowKeyVersion`). Only starting rotates first. The manifest returns each snapshot's heads with their key version, so an item already under the active key is skipped, as is a deleted one.

- **Heads stand for their snapshot,** so `SnapshotBuilder` starts encrypting both in one synchronous step, under one key. Builds before 2026-12-18 awaited them in turn, so a rotation between the two could leave heads claiming a newer key than the snapshot's. A resume skips such an item until its next upload.
- **An item it can't tell about is rewritten:** a snapshot without heads, or an item the manifest lacks, whose first upload may be in flight under the old key.
- **Only a device's own "pending" mark resumes a run unasked** (`reencryptPending.ts`). Old key versions alone don't: accounts moved off v1 (`rotateOffKeyV1`) keep them on purpose.
- **To rewrite everything, rotate first.** There's no mode that ignores key versions. The migration app rotates to replace unbound snapshots, which may be under the active key.

## Manifest sync

Only a poll runs a manifest sync. Anything else that wants one calls `ManifestSyncManager.request`, which keeps a single request, forced if any of them was, so one sync serves them all.

It compares versions, and hands what the device lacks to the `ItemReconciler` to fetch. It then waits, because the rest of the sync relies on the merge: holding what didn't merge, finding stranded edits, requesting an upload of the dirty items, moving legacy settings, and recording a clean sync (which records the device's data version).

- **Forced syncs.** Every sync fetches the manifest, then what the device lacks. One requested with `force` (full resync) also fetches quarantined items and every newer copy.
- **How long a request stays.** A sync takes it as it starts, and puts it back if it throws, so a request made during a sync waits for the next one. A sync fetches the manifest or fails the poll. A full resync whose poll fails stays requested, though its caller has been told it failed.
- **Catch-up's isn't a request.** `SyncPoller` runs it whenever the puller isn't caught up, then tells the puller. Being behind is worked out from the pull state, so a sync that throws leaves the device behind, and the next poll tries again. It takes any request with it.
- **Periodic.** Otherwise one is due `manifestSyncInterval` (1 h) after the last sync to finish this session, or else after the last clean one. So a sync with item failures is repeated hourly rather than at every poll, while the reconciler goes on fetching those items on its backoff. A sync that throws hasn't finished, so the next poll runs it again. Starting a session, reconnecting and coming back to the tab only poll, and the poll runs a manifest sync if one is due. The one start that asks for one is `bootstrapItems` on a device with no items, or in the migration app. The time comes from this device's clock, so one later than now was recorded while the clock was ahead and counts as never. Otherwise no periodic sync would run until real time caught up with it.

### Monotonic versions (no clock-based reconciliation)

`putSnapshots` runs an atomic `version = if_not_exists(version, 0) + 1` and returns the new version, which the client stores as `baseVersion`. `calculateSyncDeltas` then decides:

| Condition | Action |
|---|---|
| V_server > V_base | Fetch the snapshot and merge it into the local doc |
| Server deleted, and the item is live here | Apply the tombstone locally, quarantined or not |
| Server deleted, not live here and V_server > V_base | Record the version |
| V_server ≤ V_base | Do nothing |
| Item missing from the server manifest | It was created offline, so push a snapshot |
| Item missing from the server manifest and locally tombstoned | Don't push it (see "Tombstone uploads") |
| Quarantined and live on the server, V_server ≤ max(V_failed, V_base) | Skip (unless forced) |
| Quarantined and live on the server, V_server > max(V_failed, V_base) | Fetch the snapshot to retry recovery |

Dirty items aren't in the table, because the sync has all of them uploaded once it has merged what it could (see "Snapshot uploads").

No decision here compares clocks: a quarantine is compared by version. V_failed is the recovery entry's `serverVersion`, the version that failed. A failed hydration doesn't advance V_base, so without it the same broken snapshot would be fetched at every manifest sync.

"Locally tombstoned" means the index's `tombstoneIds`. An item known only by its base version, neither indexed nor tombstoned, counts as unknown, so a live server copy is fetched.

V_base advances only when this device pushes or hydrates a snapshot, not when the log delivers the same changes, so every item edited on another device looks stale. **Heads in the manifest** keep that cheap:

- Each snapshot upload carries `heads`, the Automerge heads of the saved doc, encrypted with purpose `heads`.
- `findSnapshotsCoveredLocally` decrypts them for each active item with V_server > V_base. If the local doc already has them, V_base rises without a fetch.
- Anything that can't be checked is fetched as usual. A heads failure never quarantines an item. Forced syncs skip the check.
- **Every write sets or removes `heads`** (`updateItemCommand`). Heads left from an older snapshot, paired with a newer version, would make clients skip a snapshot they need.

An item whose hydration throws at `REPEATED_ERROR_LIMIT` (3) fetches in a row this session, by manifest syncs or the reconciler, is quarantined as `unknown`. Otherwise no sync would count as complete, and the device level would never be recorded.

## Deletion and IDs

- Deletes are terminal soft-deletes. The doc gets `deleted: true`, which propagates through messages and snapshots (`metadata.deleted`). The server never clears the flag, even for a later snapshot from a device that hasn't seen the delete.
- **A hard-delete would be undone.** An item missing from the manifest looks like an offline creation, so manifest sync would re-upload it. Deleting the whole account is the one exception.
- **New items always get a fresh `generateItemId()`.** Reusing an ID would merge the old entity's history into the new one.
- **`AutomergeDocStore.changeOrCreate` refuses to create a doc when `hasDataInStorage(itemId)`, or when that can't be checked.** Without it, an edit after a failed or timed-out load would start a second history under the item's ID. Hydration throws in the same cases, except that it may complete a doc whose stored changes were all waiting for others.
- **Deleted content.** Every tombstone write removes the row's `snapshot`, legacy `cipher` and `heads`, keeping `metadata`, `version` and `modifiedAt`. Nothing reads a deleted item's content.
- **The doc's delete is stored before the index tombstones it.** Otherwise a crash between the two leaves a tombstone over a live doc, which manifest sync would push as a live snapshot every round.
- **Restoring a backup writes the index last** (`restoreFromBinaries`), once each doc is marked pending and stored, so a crash never leaves an item listed with no content. An item with no stored doc isn't listed: manifest sync fetches it if the server has it.
- **A server's delete applies even if the doc can't take it** (`ItemOperations.applyServerDeletes`), because the doc won't decrypt or has no local data. The doc is left as it is, only the index is tombstoned, and the item's pending mark and quarantine are cleared. The order above doesn't matter here: the server already has the tombstone, so manifest sync pushes nothing over it, even if the doc becomes readable again. If a late log row then puts the item back in the index, the next manifest sync deletes the doc as well.
- **A delete that fails for any other reason,** such as a doc that loads too slowly, leaves the item indexed and its server version unrecorded, and the next manifest sync tries again.

### Tombstone uploads

- **An item the server has** (`baseVersion` above 0) uploads `{ itemId, deleted: true }` with no payload, and skips S1: there's no content to protect.
- **An item the server has never seen** uploads its whole snapshot, which the server strips to a tombstone. The row matters, because a device that pulled the item's delete row after its create row expired can only learn of the delete from the manifest.
- **A payload-less tombstone for an unseen ID writes nothing** and answers with version 0. Rows for unseen IDs would get round the storage quota and grow the manifest for good.
- **Manifest sync doesn't push a locally tombstoned item the manifest lacks,** since that could write nothing on every sync. A dirty one still goes up through `SnapshotPusher`.

### Oversized items (ID rotation, never in-place compaction)

Snapshots are limited to 350 KB, and a log row to what encrypts to about the same. A fresh `Automerge.init()` doc under the same ID would have disjoint heads, and any peer or snapshot with the old history would merge it back in. So `ItemOperations.recreateOversizedItem`:
1. Runs a manifest sync, which shows whether the server has a newer snapshot, and refuses if it can't or if the item is held (see "Held snapshots"): its copy would lack what only the server's snapshot holds, and the old item is deleted. The user can try again once that snapshot has merged.
2. Refuses if the copy couldn't sync, because the user has to shorten it. It builds the new doc in memory and measures what would be uploaded, encrypted (`canSyncNewDoc`), since the content's length says little: a Chinese character is one UTF-16 unit but three bytes, and uploads are compressed. The compressed change must fit a log row, or the copy would never reach the log and so never get a snapshot (S1). Its snapshot must fit too, or the copy would be gone from the server once its rows expire. Neither check covers the other: the change can come out about 1 KB larger than the snapshot, or smaller.
3. Creates and indexes a new doc under a new ID, then remaps group memberships to it.
4. Only then soft-deletes the old item. If any step fails, the old item stays indexed and quarantined, so a retry is safe. If the source is already deleted, it finalises the previous recreation rather than creating another copy.

The old doc still exceeds the limit, so it always uploads as a payload-less tombstone.

### Account deletion

Settings → Delete account hard-deletes everything the server holds, in this order, each step retryable:

1. The client checks the password against its unlocked keys, so a wrong one never reaches the server as an UNAUTHORIZED that looks like an expired session. It then stops sync on this device.
2. `accounts.deleteItems`, called until it reports `done`, first sets `deletingSince`, which makes every login fail, and ends every other session. Without that, another device would silently log in again and re-upload the missing items. It then deletes bounded rounds of `FlockItems`, then `FlockSyncLog` rows.
3. `accounts.deleteAccount` deletes the account record. Every other account write is conditional on the record existing, so nothing recreates it.
4. The client removes the account from this device (`removeVaultFromDevice`).

Both server procedures need the password-derived auth token as well as the session. As with every request that checks the password, the write is conditional on the hash it was checked against (`expectedAuthToken`), so a request that a password change or deletion got ahead of is refused. That includes a login, which would otherwise get a session after the others had ended.

## Concurrent string edits

Item writes are diffs: `applyItemUpdatesToDraft` skips unchanged fields, so a whole-item save doesn't overwrite remote edits to fields it didn't change.

- **Merged text.** Keys in `SyncDomain.mergedTextFields` go through `Automerge.updateText`, so concurrent edits merge character by character. This suits long free text. Edits to the same spot can interleave, and identical edits duplicate.
- **Everything else is replaced whole.** One edit wins, by Automerge's op ordering rather than by time. Merging characters would garble names and break enums: two devices both setting `all` would merge to `allall`.

New string fields are replaced whole unless the app lists them. A field can move between the two without a migration.

## Account settings document

Account settings the app syncs (`SyncDomain.syncedMetadataKeys`) live in an encrypted Automerge document managed by `AccountSettings`. Other metadata keys stay in the device's local index. The worker merges both and emits them as `metadataUpdated`, with the document's values winning.

- **Fixed ID** (`settingsDocId(account)`), so every device agrees on it. This is the one exception to "never recreate a doc under an existing ID": two devices can create it concurrently, and their histories merge because each setting is a top-level key. If they create the same nested object concurrently, only one survives, so prefer flat values.
- **Created lazily, never deleted.** It's created on the first write of a synced key and never seeded with defaults, which would overwrite real values from other devices.
- **Writes are diffs.** `AccountSettings` skips unchanged keys and edits nested maps and lists in place, because replacing a map would discard a concurrent edit to another field.
- **Left out when a backup is restored into another account.** Its ID names the old account, so it would arrive as an ordinary item the app can't read. The backup's own metadata holds the settings, for the user to restore if they choose.
- **Otherwise an ordinary document** to the log, snapshots, rotation and backups. The worker hides it from the app's `indexUpdated` and `itemUpdated` events, and `withSettingsDocPassthrough` keeps it away from the app's codec.

## Doc-bound ciphertexts

Snapshots and log rows are encrypted with `vault-doc:<itemId>` as AES-GCM associated data and marked `format: 2` (`DOC_BOUND_FORMAT`). Snapshot heads use `vault-heads:<itemId>`. Without this, the server could serve item A's snapshot as item B's, and the device would merge A's whole history into B, which can't be undone.

- **Bind the ID the plaintext is applied to.** Decrypt with the ID of the doc you apply the result to, never an ID from a separate field in the response.
- **The flag can't be used to downgrade.** Stripping `format` makes a bound ciphertext decrypt without associated data, which fails. An unknown `format` is rejected.
- **Every server path must keep `format`.** zod strips unknown keys and the Dynamo driver copies snapshot fields by name, so a field missed anywhere silently makes bound ciphertexts undecryptable.
- **Unbound ciphertexts still decrypt for now** (see "Retire when" in [vault-extraction.md](vault-extraction.md)), so a malicious server can still serve ones it kept.
- **Not bound:** the keyring and backup files. Binding also doesn't stop the server replaying an older snapshot of the same item, which only matters to a device that has never seen the newer state.

## Manual recovery store

Items that can't be synced are quarantined in `manualRecoveryStore` and shown to the user.

- **The store is unsealed,** so `detail` (`ManualRecoveryDetail`) holds a fixed code plus at most a size or a stage. `quarantine` takes no error, because an error message can quote decrypted content; callers log it instead.
- **What clears an entry.** A server-confirmed snapshot upload, a delete from the server or the log, or an explicit user action clears any kind. `pullDecryption` also clears when an entry from another device applies, `missingChanges` when the item heals, and `snapshotDecryption` or `hydrationFailed` when the server copy merges.
- **Each report or removal reads and writes the entry in one transaction,** so two tabs reporting the same item keep the stronger kind.
- **The inbound phases await the quarantines they record and clear,** so one that can't be written fails the poll and is tried again. Nothing that would stop the retry moves first: `SnapshotFetcher` clears quarantines before recording base versions.
- **`SnapshotPusher` and `ChangeOutbox` share `OversizedItems`,** so an item either finds too large is recorded and warned about once, until the user retries or recreates it.
- **`SnapshotPusher` takes an item out of the queue only once its quarantine is stored.** If it can't be, the item stays dirty for the next poll, but the poll doesn't fail, so other items still upload. It clears the item by the tick it was built at, so an edit, retry or deletion made during the write stays queued.
- **Reading the store returns every entry.** The engine takes an item that isn't listed as healthy, so a page of entries would have it sync quarantined items again.
- A weaker quarantine never overwrites an `oversized` entry. Check `kind`, never reason text.

## One active tab

- **Only one tab per account runs an engine.** It holds the account's active-tab lock (`ActiveTabLock`, named `leaderLock`) for as long as it runs. Every other tab has no worker and shows an overlay (Flock's `DisplacedDialog`) with "Use here". So sync state has one writer, and nothing is sent between tabs.
- **Opening or reloading a tab takes the account over.** So does a login or "Use here". Such a start (`initialize`) first runs `takeOverActiveTab`, which steals the lock, lets go at once, and waits up to 5s until nothing holds it. The engine then takes it with `ifAvailable` after `openLocalStorage`, because `retireLegacyStores` relies on this engine not having requested its locks yet. If another starting tab gets it first, the start tries once more, then shows the overlay.
- **A retry or restart never takes the account.** While a tab waits to try again after a failed start or a crash it holds no lock, so nothing tells it that the user has moved to another tab. So it only waits, for up to 5s, for the lock to come free (`waitForActiveTab`), since its own last worker may still be letting go. If another tab has it, this one shows the overlay.
- **Being displaced.** The context shuts down as usual, doesn't queue for the lock again, and emits `displaced`. The data stays rendered under the overlay.
- **"Use here"** (`SyncBridge.takeOverHere`) reloads the keyring from storage first, since a displaced tab heard no `KEY_ROTATED` or `PASSWORD_CHANGED`. If the cache no longer opens, the password changed and the vault locks.
- **The migration app** takes over like any tab.
- **Without Web Locks** every tab runs its engine, since a single tab is assumed.
- **A frozen background tab is the only overlap.** It can't handle the stolen lock until it thaws, and may write briefly before it does. So keep what tolerates that: item records save per field, base versions only rise (or are reset, to fetch a snapshot again), pending marks clear only at the tick the tab knows, the cursor only moves back to read rows again, and index writes start from the stored index.

## Local storage layout

[local-encryption.md](local-encryption.md) covers which stores are sealed, and how. All names come from `VaultStorageNames`; renaming one orphans its data.

- **Automerge docs:** `VaultIndexedDBStorageAdapter`.
- **The docs, the sync log, the sync metadata and the manual recovery database each hold one `IndexedDBConnection`**, which applies the rules below. A transaction resolves only once it commits, and one the browser aborted rejects with a plain error, since an `AbortError` would look like a cancelled poll. `close` waits for the transactions in progress.
- **A `versionchange` event closes these databases for good.** Another tab is deleting the account's data, or its newer build is upgrading the database. The session's later requests reject.
  - **Never reopen instead.** After a deletion that recreates an empty database, and the sealed one would lack its device storage key, so records saved to it would make the next start report the local data as unreadable. After an upgrade an older build can't open it anyway.
  - **The session is stopping as it is:** the other tab took over the active-tab lock, or announced the removal (`announceVaultRemoved`). Until it stops, its edits stay in memory with their marks, so they're still pushed while it's online, and a poll that has to store something fails or keeps the mark.
  - **Each session opens its own connections,** so the next one in this tab isn't affected.
  - **The two `KeyValueStore` databases, sync metadata and manual recovery, do reopen after an upgrade** (never after a deletion). They have no version of their own, so an upgrade is only localforage or this build adding a store, which any build can still open.
- **After an unexpected `close` event, all of these databases reopen, but never recreate a missing one.** The browser fires one when it closes a connection itself, such as after a storage fault, and the data is usually still there. If the reopen finds the database gone (the user cleared the site's data), it aborts the upgrade, so no empty database is left, and every later request in the session rejects, for the same reasons as after a `versionchange`. Only a store's first open may create its database.
- **Sync log database** (`SyncLogDatabase`): parked entries, and each item's sync record (`items`: server heads, base version, `dirty`, `pulledAt`, and the pending mark; `awaitingSnapshot` is reserved). Once closed it rejects every request rather than reopening. An empty database created mid-session would be harmful here too: the session loaded its records at start and saves only what it changes, so the next start would take a few records for the whole set, without the other marks and parked rows. New databases don't create the reserved `outbox`, `first-start` and `unconfirmed-pulls` stores, but older ones may have them.
- **Item sync records** (`ItemSyncState`) are loaded once at start, with the parked entries, and if either can't be read the start fails and is retried (`SyncWorkerContext.loadItemRecords`). A session without them would push no pending edits, report nothing to sync, and wouldn't know which snapshots it has merged. A cursor that can't be read only runs catch-up again. The records are saved by one debounced save, which writes only the fields this session changed, so a frozen tab's late save can't clobber the rest. Base versions only rise (rule 8), except when an item's local copy is given up (`resetBaseVersion`).
- **The item index** (`AutomergeIndexManager`: live item IDs, tombstones, local metadata and the manifest sync time) is one sealed value, read once and answered from memory. Every write starts from the stored index, under the index Web Lock. Writes that would change nothing are skipped, and a skip never undoes a tombstone.
- **Sync metadata** (`shared/syncMetadataStorage`, whose `SYNC_METADATA_KEYS` lists its keys) and **manual recovery** (`shared/manualRecoveryStore`) are each a `KeyValueStore`: one object store with the keys outside the values, in the database that localforage used, so builds that still use localforage and this one read what the other wrote.
  - **They open at the database's current version,** so an older build can open them after a rollback. `KeyValueStore` adds its object store, at the next version, only to a database without it, as localforage does. The migration app keeps `manual-recovery-metadata` in the manual recovery database, so there can be one with only that.
  - **The session closes each after everything that writes to it** (see "Shutdown order"). A read or write after that rejects.
  - **The page clears them rather than deleting them,** with connections of its own that it always closes (`KeyValueStore.clearAndClose`). A tab that still has the database open would block a deletion, but not a clear.
- **The session has one sync metadata store,** which `SyncWorkerContext` creates and passes to everything that needs it, from the device gate and the migration hooks on. So a database deleted at any point in a session is never recreated by it. An item index or log cursor saved to a new database would be there at the next start without the rest.
- **Sync metadata values that belong together are written and read in one transaction** (`write`, `getMany`), such as the log cursor and the time of the last finished pull: a rewound cursor with the old time would count as caught up.
- **A sync metadata read that fails rejects,** and is never taken for a missing value. The index holds the tombstones, so a session that started with an empty one could bring deleted items back.
- **Older layouts** are migrated by the `migrateLocalData` hook, which runs before any store is read. If it fails, so does initialization, because starting would create an empty index that a later migration would keep over the old one.

## Doc storage (`LocalDocs`)

`LocalDocs` loads, saves and compacts the docs. It holds the only copy of edits that haven't synced (rule 1), so `docStorage.integration.spec.ts` crashes it at every write.

- **Chunks.** A doc is one or more chunks in the `documents` store: whole snapshots at `[documentId, 'snapshot', hash of the heads]`, and the changes since the last save at `[documentId, 'incremental', hash of the bytes]`. A load merges every chunk, in any order. It reads them in one transaction, or a thawed tab that compacted the doc between two could hide changes from it. Anything else stored under the ID, such as the `sync-state` that earlier builds kept, is left alone.
- **The format is the one builds before `LocalDocs` used**, when automerge-repo stored the docs. Either can open what the other wrote, so a release can be rolled back. `LocalDocs.spec.ts` checks it against chunks recorded from such a build. Don't change the keys or hashes without a migration.
- **Compaction** saves the doc whole once its incremental chunks are as large as its snapshot, or while the snapshot is under 1 KB. The old chunks are removed only once the new snapshot is stored. A crash part way leaves chunks that repeat what the snapshot has, which the next compaction removes.
- **Only chunks that were loaded or saved here are removed.** Another tab, frozen and then thawed, may have written one this tab never read.
- **A load is all or nothing.** One chunk that can't be read or decrypted fails it, since a doc without that chunk could compact it away. Nothing is kept from a failed load, and the next `find` tries again.
- **A doc's loads, saves and removals run one at a time.** A load during a compaction could otherwise miss a chunk that moved, and a save during a delete could put one back.
- **Changes are reported in one place.** `onChange` gets every doc that's changed or added, in the same step, and `ItemSubscriptions` passes on those the app subscribed to. A handle stays the doc's until the doc is deleted, so nothing has to be bound to a new one.
- **Saves** happen only when `flush` is called, or at shutdown. There is no timer, so whatever changes a doc must flush it before reporting success, and before anything that relies on the change is recorded. Changes made while a save runs share the next one. If a save fails, the change stays in memory for the next.
- **Once the docs have shut down, they refuse changes,** since nothing would store them, and the user is told as for any failed edit. Shutdown itself stores what a failed save, or an operation cut short, left in memory.

## Shutdown order (`ServiceLifecycleManager`)

- `SyncWorkerContext.shutdown` marks the session shut down first, so no component starts new work. The lifecycle then stops each component exactly once, in reverse registration order. Don't stop a component anywhere else: a second stop with other options could save state during a data clear.
- `ActiveTabLock` is registered first, so nothing starts unless this tab is the active one, and it's released last.
- **Sync metadata closes after the puller has saved its cursor and the docs are stored,** and once the index changes already asked for have finished. An item's doc is stored before the index lists or tombstones it, so an index change cut off by the close would leave the two apart. If the start fails before the components exist, `SyncWorkerContext.initialize` closes it.
- **The docs are stored and shut down before IndexedDB is cleared.** Otherwise a late save writes data back into the cleared database. Local data is cleared only by `clearAccountLocalData`, on the main thread, after the worker has closed, since an open connection blocks `deleteDatabase`.

## Event hub concurrency

`ClientEventHub.emit` is fire-and-forget, so that listener I/O doesn't slow producers. Async listeners aren't awaited, and their rejections are caught and logged, so they must handle concurrent invocations themselves, with `SingleFlightGuard`, `AsyncMutex` (or their keyed versions), `ItemLockCoordinator` or tick counters.

Inside the worker, components call each other through plain callbacks that `SyncWorkerContext` and its layer builders (`worker/layers/`) wire up. Each builder takes only components from earlier layers, and calls to a later one go through `SyncSignals`. A callback that starts async work runs it with `fireAndForget`, so it must synchronize itself too.

## Server limits

- **Push.** `appendLog` writes a push in one transaction. `MAX_LOG_PUSH_ROWS` (99, plus the head row) fills the 100 actions of a `TransactWriteItems`, and `MAX_LOG_PUSH_BYTES` (3.5 MB as JSON) stays under its 4 MB. A bigger push gets `PAYLOAD_TOO_LARGE`, and the client halves it. A row over `MAX_LOG_CIPHER_LENGTH` gets `BAD_REQUEST`, which `ChangeOutbox` treats as a refused row.
- **Fetch.** `fetchSnapshotsByIds` takes `maxResponseChars`, because 50 items of up to 350 KB can pass Lambda's 6 MB response limit. The server always returns at least one item and lists the rest in `deferred`, which `SnapshotFetcher` asks for next.
- **Per-account quotas** (`AccountQuotas` in `packages/vault-server/src/quotas.ts`) bound what one account can cost. A request past one gets `TOO_MANY_REQUESTS` with `QUOTA_EXCEEDED_MESSAGE` (see "Poll result contract"). Neither rejects single items, which would quarantine items that are fine.
  - **Log bytes per UTC day.** The head row keeps `usageDay` and `usageBytes`, updated in each append's transaction, so the count is exact.
  - **Stored item bytes.** The account record keeps `storageBytes`, added to after each batch rather than in a transaction with it. So a failure can leave it low, and the SDK resending an addition whose reply it lost can count it twice (`recountStorageUsage` recounts), and an account can pass its quota by about one batch. Payload-less tombstones are always accepted.

## Worker health

`SyncWorkerHealthMonitor` only notices that a ready worker crashed or hung. `transitionLifecycle` (`workerLifecycleState.ts`) decides what happens next, for failed starts too, and `WorkerLifecycleManager` carries it out.

**One worker runs one session.** Every start, retry, restart and account switch creates a new worker and calls `initRepo` on it once, and closing terminates it. So nothing in the worker is reset for a next session, and a second `initRepo` rejects.

**The page can talk to a worker that is still starting.** `SyncBridgeService.initialize` starts listening (to the network, the tab's visibility, keyring changes and late logins) before anything else, and `withSyncApi` uses the worker from the moment it exists. A start reads the keyring once there's a worker, and the session token, online state and visibility as it goes, so each change is either in what it reads or passed on after it. Calls that need the session wait in the worker for `initRepo` (`SyncWorker.withContext`), but a new session token or key takes effect at once. The app's own calls still wait until the start has finished (`ensureReady`).

**Noticing.** The monitor calls the worker's `ping` every 15s, except while the tab is hidden, and treats 30s of silence as a timeout. `ping` doesn't wait for the session, so only a blocked worker fails to answer. Two timeouts in a row mean the worker is hung, unless it showed other activity or the system slept. A ping that rejects, as when the worker closes, isn't a timeout.

**What each failure leads to:**

| Failure | Next try | Sync gives up after | The count resets after |
| --- | --- | --- | --- |
| A start fails | Each of `INIT_RETRY_DELAYS` in turn | `MAX_INIT_RETRIES` (5) retries | A successful start |
| A ready worker crashes | `workerRestartDelay` (1s) | `MAX_CONSECUTIVE_CRASHES` (3) | A minute without a crash or hang |
| A ready worker hangs | `workerRestartDelay` (1s) | `MAX_CONSECUTIVE_TIMEOUTS` (5) | An answered ping, since each hang takes over a minute to confirm |

A hang counts as a crash too, for the crashes that follow it. Giving up always leads to the `halted` phase, whose `reason` only picks the message asking the user to refresh. An `initialize` (such as a login) starts sync again from there, and it, a shutdown or another tab taking over resets every count.

**While a worker is starting,** an `error` or `messageerror` from it (usually because its script couldn't be loaded) fails that start, as any other failure does. Starting has no time limit, because a healthy start can take as long as a large account's first download, or another tab's hold on the local data lock.

**A call ends with its worker.** Comlink settles a call only when its reply arrives, so on its own a call to a worker that is then terminated would wait forever, and so would whatever waits for it, such as locking. So `WorkerSession` rejects the calls its worker hasn't answered when it closes, with a `WorkerClosedError`:

- **A change by the user is reported** as one that may not have been saved, and the app undoes what it showed. If the change was stored after all, the next worker sends the item's true state.
- **What the bridge tells the worker is dropped** (`SyncBridgeService.withSyncApi`), because a new worker starts with the current keyring, session token, online state and visibility.
- **A clean shutdown rarely leaves one unanswered,** because edits finish while the engine stops, and their replies arrive before the shutdown's. What's left is a batch too large to finish, or a worker that didn't stop in time, and those changes may really be lost.

**A shutdown never waits for the health monitor.** Noticing a hung worker takes it over a minute, or until the tab is shown again, and locking can't leave the data on screen for that long. So `SyncBridgeService.shutdown` clears what the app shows before it waits for anything, then gives the worker `workerShutdown` (1s) to stop before terminating it:

- **A keyring update in flight is abandoned, not waited for.** It may be waiting on the hung worker, or on a slow server. If it finishes later it changes nothing, since by then another login may have its own keys (see "Session tokens" in [local-encryption.md](local-encryption.md)).
- **Flock logs out only once the worker has closed** (`lockVault`), whether or not that worked. Edits are still being stored until then, and logging out can reload the page to apply an update.

**A script that keeps failing to load needs a new build, not a retry.** After a deploy the running build's files are gone from the server, so every retry asks for the same missing one. Applying an update reloads the page and locks the vault, though, so it takes more than one bad request:

- **The client reports it** (`SyncStateSink.onWorkerLoadFailed`) once `LOAD_FAILURES_BEFORE_REPORT` (2) starts in a row have failed to load, and after each later one. A failed load while the device is offline doesn't count and starts the count again, as does any other kind of failure, since then the script did load. Retrying carries on meanwhile.
- **Flock and the migration app recover as they do for a lazy chunk** (`recoverFromWorkerLoadFailure` in `src/app/brokenBuild.ts`), if the site answers a request. If it doesn't, the browser is wrong about being online, and the next failed retry asks again. `handleClientOutdated` limits how often this reloads the page, and asks the user to after that.

## Moving onto the log

The log started empty at the cut. Nothing was copied from the table it replaced: snapshots carry the data across, and each device uploads what they lack. A device that synced before the log has server heads that can name changes only the old table held, so it resets its sync state once (`resetSyncState`, level 4 in [vault-extraction.md](vault-extraction.md)). Only the migration app runs the reset, and the main app's device gate sends any device below level 4 there first.

- **The reset** marks every active item pending, clears the old server heads and cursors, then sets `firstStartReset`. The flag comes last, so an interrupted run repeats, and once it's set the reset never runs again, or it would clear heads a later session had set.
- **After it, the engine has no special path.** With no cursor, the first poll runs catch-up's manifest sync, and merged snapshots give the items server heads again. An item whose snapshot isn't fetched pushes its whole history, which receivers ignore and the log quota bounds.
- **The old write-ahead log wasn't migrated.** A change that only reached it was dropped at the cut, the one accepted exception to never resetting local data without the user confirming. `hasFinishedSyncReset` deletes it, and the device level waits for that.
