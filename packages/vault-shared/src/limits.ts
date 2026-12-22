/**
 * Maximum size in kilobytes for an item snapshot/document or sync message payload.
 */
export const MAX_ITEM_SIZE_KB = 350

/**
 * Maximum size in bytes for an item snapshot/document or sync message payload (350 KB).
 */
export const MAX_ITEM_SIZE_BYTES = MAX_ITEM_SIZE_KB * 1024

/**
 * Maximum content size in kilobytes before recreation is rejected.
 */
export const MAX_ITEM_CONTENT_KB = 300

/**
 * Maximum content size in bytes before recreation is rejected (300 KB).
 */
export const MAX_ITEM_CONTENT_BYTES = MAX_ITEM_CONTENT_KB * 1024

/**
 * Maximum size in bytes of a log row before it's encrypted (262.5 KiB): what base64 makes as long as the
 * largest snapshot, which keeps a row under DynamoDB's 400 KB item limit. So a compressed change too
 * large for a row leaves its item too large for a snapshot as well.
 */
export const MAX_INCREMENTAL_MESSAGE_BYTES = MAX_ITEM_SIZE_BYTES / 4 * 3

/** The bytes AES-GCM adds to what it encrypts (its authentication tag) */
export const AES_GCM_TAG_BYTES = 16

/**
 * The longest log row ciphertext the server accepts, in base64 characters: a full
 * `MAX_INCREMENTAL_MESSAGE_BYTES` row once encrypted. Anything longer would only fail in DynamoDB.
 */
export const MAX_LOG_CIPHER_LENGTH = Math.ceil((MAX_INCREMENTAL_MESSAGE_BYTES + AES_GCM_TAG_BYTES) / 3) * 4

/**
 * Most log rows in one push. The server appends a push in one DynamoDB transaction, which holds at
 * most 100 actions, and one of them is the log head's update.
 */
export const MAX_LOG_PUSH_ROWS = 99

/**
 * Most bytes of log rows in one push, measured as JSON, under the 4 MB a DynamoDB transaction holds.
 * The server refuses a larger push with PAYLOAD_TOO_LARGE, and appends nothing of it.
 */
export const MAX_LOG_PUSH_BYTES = 3.5 * 1024 * 1024

/** Most snapshots in one `putSnapshots` request */
export const MAX_SNAPSHOT_BATCH_ITEMS = 25

/**
 * The ciphertext a client asks `fetchSnapshotsByIds` to return at most, in characters. Lambda refuses
 * responses over 6 MB, and 50 items of up to 350 KB each (more as base64) can pass that, so this
 * leaves room for everything else in the response.
 */
export const MAX_FETCH_RESPONSE_CHARS = 4 * 1024 * 1024

/**
 * How many days a row stays in an account's sync log.
 */
export const SYNC_LOG_TTL_DAYS = 30

/**
 * How old the row after a gap in the log must be before its missing rows count as gone. While it's
 * younger, they may belong to a transaction that isn't fully visible yet, so the server ends the page
 * before them.
 */
export const FRESH_LOG_GAP_MS = 60_000

/**
 * Longest account ID the server accepts. The longest real ones are the first accounts' UUIDs, at
 * 36 characters.
 */
export const MAX_ACCOUNT_ID_LENGTH = 64

/**
 * Longest item ID the server accepts. Real IDs are nanoids (21 characters, 10 for notes), UUIDs from
 * before them (36) and `settings-<account>` (45 for a UUID account).
 */
export const MAX_ITEM_ID_LENGTH = 64

/**
 * Longest auth token, in characters. Current tokens are base64 SHA-512 hashes (88 characters). The
 * cap stops anyone storing junk in an account record, which every notifier scan would read again.
 */
export const MAX_AUTH_TOKEN_LENGTH = 256

/** Longest salt, in characters. Current salts are base64 of 16 bytes (24 characters). */
export const MAX_SALT_LENGTH = 256

/**
 * Longest encrypted keyring, in characters. Each key version adds about 70 characters, so this
 * leaves room for hundreds of rotations while keeping account records small.
 */
export const MAX_KEYRING_LENGTH = 64 * 1024

/** Longest IV, key version or other short field of a ciphertext envelope, in characters */
export const MAX_CIPHER_FIELD_LENGTH = 64

/**
 * Most devices an account remembers as having logged in before (see loginDevices.ts in
 * @vault/server). Registering another forgets the earliest.
 */
export const MAX_LOGIN_DEVICES = 10
