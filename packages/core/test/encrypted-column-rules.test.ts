// Spec 020 "0020 丢失的约束与领域等价" (REQ-OPS-004): once the plaintext columns and their CHECKs are gone, the domain
// layer carries every rule, and every domain maximum fits the column registry's byte limit (UTF-8 worst case).
import { describe, expect, it } from 'vitest';
import { checkFreeText, COLUMNS, ENCRYPTED_COLUMNS, EVENT_PAYLOAD_LIMIT, MAX_ORIGINAL_BYTES } from '../src/index.ts';

describe('REQ-OPS-004 迁移 0020 丢失约束的领域等价（规格 020）', () => {
  it('reasons and the review note: 10–500 characters (space grants, break glass), note ≤ 500', () => {
    expect(() => checkFreeText('短', 10, 500, '理由')).toThrow(/10–500/);
    expect(() => checkFreeText('合'.repeat(501), 10, 500, '理由')).toThrow(/10–500/);
    expect(() => checkFreeText('合成理由，十个字以上的说明', 10, 500, '理由')).not.toThrow();
    expect(() => checkFreeText('合'.repeat(501), 0, 500, '审查说明')).toThrow(/不能超过 500/);
    // Counted in code points, like char_length: 500 astral characters are allowed and still fit 2,000 bytes.
    expect(() => checkFreeText('𠀀'.repeat(500), 0, 500, '审查说明')).not.toThrow();
    expect(Buffer.byteLength('𠀀'.repeat(500))).toBeLessThanOrEqual(COLUMNS.breakGlassReview.maxPlaintext);
  });

  it('every domain maximum fits its column limit in UTF-8 bytes (4 bytes per character worst case)', () => {
    const domain: Record<string, number> = {
      'sessions.title': 40 * 4, // titleFrom: 40 UTF-16 units
      'approvals.title': 40 * 4,
      'approvals.question': 2000 * 4,
      'approvals.answer': 2000 * 4,
      'approvals.options': 8 * (100 * 6 + 4) + 2, // ≤ 8 items × 100 units, JSON-escaped worst case
      'tool_writes.args': 8192 * 4, // requestWrite: serialised ≤ 8,192 characters (stricter than the old 16,384)
      'tool_writes.result': 2000 * 4, // MAX_RESULT
      'space_grants.reason': 500 * 4,
      'break_glass.reason': 500 * 4,
      'break_glass.review_note': 500 * 4,
      'entity_handles.sealed': MAX_ORIGINAL_BYTES,
      'session_events.payload': EVENT_PAYLOAD_LIMIT,
    };
    for (const c of ENCRYPTED_COLUMNS) expect(domain[`${c.table}.${c.column}`], `${c.table}.${c.column}`).toBeLessThanOrEqual(c.maxPlaintext);
    expect(Object.keys(domain).toSorted()).toEqual(ENCRYPTED_COLUMNS.map((c) => `${c.table}.${c.column}`).toSorted());
  });

  it('NOT NULL columns of 0020 are written on every insert (required) and write-once columns are the four mutable ones', () => {
    expect(ENCRYPTED_COLUMNS.filter((c) => c.required).map((c) => `${c.table}.${c.column}`)).toEqual([
      'session_events.payload',
      'approvals.title',
      'approvals.question',
      'approvals.options',
      'tool_writes.args',
      'space_grants.reason',
      'break_glass.reason',
      'entity_handles.sealed',
    ]);
    expect(ENCRYPTED_COLUMNS.filter((c) => c.writeOnce).map((c) => `${c.table}.${c.column}`)).toEqual(['sessions.title', 'approvals.answer', 'tool_writes.result', 'break_glass.review_note']);
  });
});
