// Spec 020 AC10 (REQ-OPS-004): the residue drill's verdict — without a positive control (the seeded sentinel found before
// the backfill) the drill is invalid, whatever the later search says.
import { describe, expect, it } from 'vitest';
import { drillVerdict } from '../src/residue-drill.ts';

describe('REQ-OPS-004 明文残留演练（规格 020 AC10）', () => {
  it('a positive control of 0 makes the drill invalid; then 0 hits pass, any hit fails', () => {
    expect(drillVerdict(0, 0)).toBe('invalid');
    expect(drillVerdict(0, 3)).toBe('invalid');
    expect(drillVerdict(2, 0)).toBe('pass');
    expect(drillVerdict(2, 1)).toBe('fail');
  });
});
