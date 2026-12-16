# Signed Writes

**Status:** decided against (2026-11-11). Nothing here is built. The full design, with the signing format, enforcement table, rollout and test plan, is in git history: `git show f6bb4115:docs/signed-writes.md`. Its version numbers are out of date, because data level 4 and protocol 6 have since been used for other things.

## The problem

A session token can't read anything without the account's keys, but it can make any item write until it expires: tombstone every item, or overwrite snapshots and log rows with garbage. Forged tombstones are the serious case, because clients obey the manifest's `deleted` flag and tombstones are terminal (sync rule 2). The proposal was for the server to accept item writes only when they're signed with a key derived from the account's active data key.

## Why not

Signing only protects against a session token that leaks **on its own**, without the auth token and without a compromise of the running app:

- **The token is kept only in memory,** so the realistic ways to steal it are XSS, a malicious extension or a compromised device. Each of those can sign through the unlocked app.
- **A leak of request bodies usually includes a login,** which carries the auth token (`keyHash`). That can already replace the keyring, rotate in a signing key of its own or change the password.

What's left (a logged `Authorization` header, a crash report) is too narrow to justify about two weeks of work, a new account data level and a protocol bump with a two-phase rollout. The accepted risk is recorded under "Session tokens" in [local-encryption.md](local-encryption.md#session-tokens).

**Reconsider if:**
- session tokens are ever persisted again;
- the server needs to be treated as untrusted, which would also need signatures stored with items and log rows, for clients to verify;
- a forged tombstone becomes unrecoverable in practice, for example if devices stop keeping local copies.

## If it's revived

The choices that took the most working out:

- **Derive the signing key from the data key** (HKDF to an Ed25519 seed) rather than storing it, so the keyring format doesn't change and older builds can still read it.
- **Accept only the active key version's signature,** and never register a key for a password-derived data key (v1). Otherwise a leaked old key, or an old password, could sign forever.
- **Registering a key must prove the master key** (`currentAuthToken`), or a session token could add its own.
- **No nonces.** Replaying a valid write does no lasting harm: log rows are idempotent, tombstones are terminal, and S2 heals a replayed old snapshot.
- **Reject with `PRECONDITION_FAILED`.** `ChangeOutbox` treats 400, 413 and 422 as a refused row, and would fall back to sending each item as a snapshot.
- **A device that can't push keeps pulling.**
