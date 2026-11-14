// Spec 012 AC6: the master key file must hold exactly 32 bytes as 64 lowercase hex characters.
import { describe, expect, it } from 'vitest';
import { parseHandleMasterKey } from '../src/composition.ts';

describe('REQ-DP-004 主密钥格式（规格 012 AC6）', () => {
  it('accepts 64 lowercase hex characters (trailing newline allowed) and refuses anything else', () => {
    expect(parseHandleMasterKey(`${'ab'.repeat(32)}\n`)).toHaveLength(32);
    for (const bad of ['', 'ab'.repeat(31), 'AB'.repeat(32), 'zz'.repeat(32), `${'ab'.repeat(32)}00`]) expect(() => parseHandleMasterKey(bad)).toThrow(/64/);
  });
});
