// The encrypted column registry (spec 020 "加密列清单"): the single source for tables, columns, encodings, plaintext
// limits, key scope, DEK series and row keys. Repositories, the backfill and the tests read it; a test checks it against
// R12 and migration 0019's constraints.
import type { DekPurpose } from './ports.ts';

export type ColumnEncoding = 'text' | 'json' | 'bytes';
/** Which derived key: per session (`guling-col-v1/session/<id>`), per tenant, or the handle mapping key. */
export type KeyScope = 'session' | 'tenant' | 'handles';
export type RowKeyKind = 'id' | 'event' | 'approval' | 'handle';

export interface EncryptedColumn {
  readonly table: string;
  /** Logical column (the plaintext name; the ciphertext lives in `<column>_enc`). */
  readonly column: string;
  readonly encoding: ColumnEncoding;
  /** Plaintext limit in bytes for new writes. */
  readonly maxPlaintext: number;
  /** `octet_length(<column>_enc)` upper bound in migration 0019 (50 + the stored-plaintext limit). */
  readonly ciphertextMax: number;
  readonly scope: KeyScope;
  readonly purpose: DekPurpose;
  readonly rowKey: RowKeyKind;
  /** NOT NULL after migration 0020. */
  readonly required: boolean;
  /** Written once (only while both plaintext and ciphertext are null). */
  readonly writeOnce: boolean;
}

const col = (table: string, column: string, encoding: ColumnEncoding, maxPlaintext: number, scope: KeyScope, rowKey: RowKeyKind, required: boolean, writeOnce = false, stored = maxPlaintext): EncryptedColumn =>
  Object.freeze({ table, column, encoding, maxPlaintext, ciphertextMax: 50 + stored, scope, purpose: scope === 'handles' ? 'handles' : 'columns', rowKey, required, writeOnce });

/** 1 MiB: larger session-event payloads are stored truncated (spec 020 L9). */
export const EVENT_PAYLOAD_LIMIT = 1_048_576;

export const ENCRYPTED_COLUMNS = Object.freeze([
  col('sessions', 'title', 'text', 800, 'session', 'id', false, true),
  col('session_events', 'payload', 'json', EVENT_PAYLOAD_LIMIT, 'session', 'event', true, false, 16_777_216),
  col('approvals', 'title', 'text', 800, 'session', 'id', true),
  col('approvals', 'question', 'text', 8000, 'session', 'id', true),
  col('approvals', 'options', 'json', 4864, 'session', 'id', true),
  col('approvals', 'answer', 'text', 8000, 'session', 'id', false, true),
  col('tool_writes', 'args', 'json', 65_536, 'session', 'approval', true),
  col('tool_writes', 'result', 'text', 8000, 'session', 'approval', false, true),
  col('space_grants', 'reason', 'text', 2000, 'tenant', 'id', true),
  col('break_glass', 'reason', 'text', 2000, 'session', 'id', true),
  col('break_glass', 'review_note', 'text', 2000, 'session', 'id', false, true),
  col('entity_handles', 'sealed', 'bytes', 1071, 'handles', 'handle', true),
] as const satisfies readonly EncryptedColumn[]);

export function encryptedColumn(table: string, column: string): EncryptedColumn {
  const c = ENCRYPTED_COLUMNS.find((x) => x.table === table && x.column === column);
  if (c === undefined) throw new Error(`not an encrypted column: ${table}.${column}`);
  return c;
}

/**
 * Spec 052: message images (migration 0049), encrypted from the first write — not in ENCRYPTED_COLUMNS, which is the
 * R12 / backfill list of columns that once held plaintext. Session key, row key = the image id, ≤ 5 MiB.
 */
export const SESSION_IMAGE_DATA: EncryptedColumn = col('session_images', 'data', 'bytes', 5 * 1024 * 1024, 'session', 'id', true);

/**
 * Spec 057 P0-3: activity group messages (migration 0073), encrypted from the first write like SESSION_IMAGE_DATA.
 * Tenant key (an activity's messages are read by several members, not one session), row key = the message id, ≤ 200 000
 * bytes of UTF-8 (the service bounds the text in characters first).
 */
export const ACTIVITY_MESSAGE_BODY: EncryptedColumn = col('activity_messages', 'body', 'text', 200_000, 'tenant', 'id', true);

/** Canonical row keys bound into the AAD (lowercase uuid; seq in decimal without leading zeros; handle first). */
export const rowKeys = {
  id: (id: string) => id.toLowerCase(),
  event: (sessionId: string, seq: number | bigint) => `${sessionId.toLowerCase()}:${BigInt(seq).toString(10)}`,
  approval: (approvalId: string) => approvalId.toLowerCase(),
  handle: (handle: string, namespace: string) => `${handle}:${namespace}`,
};

export const COLUMNS = {
  sessionTitle: encryptedColumn('sessions', 'title'),
  eventPayload: encryptedColumn('session_events', 'payload'),
  approvalTitle: encryptedColumn('approvals', 'title'),
  approvalQuestion: encryptedColumn('approvals', 'question'),
  approvalOptions: encryptedColumn('approvals', 'options'),
  approvalAnswer: encryptedColumn('approvals', 'answer'),
  writeArgs: encryptedColumn('tool_writes', 'args'),
  writeResult: encryptedColumn('tool_writes', 'result'),
  grantReason: encryptedColumn('space_grants', 'reason'),
  breakGlassReason: encryptedColumn('break_glass', 'reason'),
  breakGlassReview: encryptedColumn('break_glass', 'review_note'),
  handleSealed: encryptedColumn('entity_handles', 'sealed'),
} as const;
