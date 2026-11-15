// Spec 020 AC1 (REQ-OPS-004): the column registry is the R12 list plus the handle mappings, and agrees with migration
// 0019's ciphertext length constraints (34 .. 50 + stored plaintext limit).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ENCRYPTED_COLUMNS } from '../src/index.ts';

const sql = readFileSync(resolve(import.meta.dirname, '../../db/migrations/0019_envelope_encryption.sql'), 'utf8');

describe('REQ-OPS-004 列注册表', () => {
  it('lists exactly the R12 columns and entity_handles.sealed', () => {
    expect(ENCRYPTED_COLUMNS.map((c) => `${c.table}.${c.column}`).toSorted()).toEqual(
      ['sessions.title', 'session_events.payload', 'approvals.title', 'approvals.question', 'approvals.options', 'approvals.answer', 'tool_writes.args', 'tool_writes.result', 'space_grants.reason', 'break_glass.reason', 'break_glass.review_note', 'entity_handles.sealed'].toSorted(),
    );
    expect(ENCRYPTED_COLUMNS.filter((c) => c.purpose === 'handles').map((c) => c.table)).toEqual(['entity_handles']);
  });

  it('matches migration 0019: <column>_enc length 34 .. ciphertextMax, NOT VALID', () => {
    for (const c of ENCRYPTED_COLUMNS) {
      const m = new RegExp(`alter table ${c.table} add constraint ${c.table}_${c.column}_enc_length check \\(octet_length\\(${c.column}_enc\\) between 34 and (\\d+)\\) not valid;`).exec(sql);
      expect(m, `${c.table}.${c.column}`).not.toBeNull();
      expect(Number(m![1]), `${c.table}.${c.column}`).toBe(c.ciphertextMax);
    }
  });

  it('write-once columns are the four mutable ones; required columns become NOT NULL in 0020', () => {
    expect(ENCRYPTED_COLUMNS.filter((c) => c.writeOnce).map((c) => `${c.table}.${c.column}`).toSorted()).toEqual(['approvals.answer', 'break_glass.review_note', 'sessions.title', 'tool_writes.result']);
    expect(ENCRYPTED_COLUMNS.filter((c) => c.required)).toHaveLength(8);
  });
});
