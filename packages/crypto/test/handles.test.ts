// Spec 012 AC2/AC6: deterministic, tenant- and namespace-bound handles; sealed values bound to their row.
import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { HANDLE_PATTERN, HANDLE_SCHEME, HandleKeyring } from '../src/index.ts';
import { LegacyHandleOpener } from '../src/legacy-handles.ts';

const A = '11111111-1111-4111-8111-11111111111a';
const B = '22222222-2222-4222-8222-222222222222';
const KEY = randomBytes(32);
const ring = new HandleKeyring(KEY);

describe('REQ-DP-004 句柄生成（规格 012 AC2）', () => {
  it('is deterministic per tenant and namespace, well-formed, and differs across tenants, connectors and types', () => {
    const a = ring.forTenant(A);
    const h = a.handleOf('synth:patient', 'SYN00000001');
    expect(h).toMatch(HANDLE_PATTERN);
    expect(a.handleOf('synth:patient', 'SYN00000001')).toBe(h);
    expect(new HandleKeyring(Buffer.from(KEY)).forTenant(A).handleOf('synth:patient', 'SYN00000001')).toBe(h);
    expect(ring.forTenant(B).handleOf('synth:patient', 'SYN00000001')).not.toBe(h);
    expect(a.handleOf('his:patient', 'SYN00000001')).not.toBe(h);
    expect(a.handleOf('synth:order', 'SYN00000001')).not.toBe(h);
    expect(a.handleOf('synth:patient', 'SYN00000002')).not.toBe(h);
    // Namespace and id are separated: no ambiguity from concatenation.
    expect(a.handleOf('synth:pa', 'tientX')).not.toBe(a.handleOf('synth:patient', 'X'));
  });

  it('normalises the tenant id to lower case and refuses anything that is not a UUID', () => {
    expect(ring.forTenant(A.toUpperCase()).handleOf('synth:patient', 'x')).toBe(ring.forTenant(A).handleOf('synth:patient', 'x'));
    expect(() => ring.forTenant('tenant-a')).toThrow();
  });

  it('a master key must be exactly 32 bytes; the fingerprint identifies it without revealing it', () => {
    expect(() => new HandleKeyring(randomBytes(16))).toThrow();
    const key = randomBytes(32);
    expect(new HandleKeyring(key).fingerprint()).toMatch(/^[0-9a-f]{64}$/);
    expect(new HandleKeyring(key).fingerprint()).toBe(new HandleKeyring(Buffer.from(key)).fingerprint());
    expect(new HandleKeyring(randomBytes(32)).fingerprint()).not.toBe(new HandleKeyring(key).fingerprint());
    expect(new HandleKeyring(key).fingerprint()).not.toContain(key.toString('hex'));
  });
});

describe('REQ-OPS-004 旧映射方案只留在回填子命令（规格 020 M2）', () => {
  it('the main keyring has no sealing any more; handles are unchanged (same HKDF HMAC derivation)', () => {
    const a = ring.forTenant(A);
    expect('seal' in a).toBe(false);
    expect('open' in a).toBe(false);
    // The pre-4.3b derivation, recomputed by hand: HMAC key = HKDF(master, salt = tenant, info = guling-handle-hmac-v1:<tenant>).
    const mac = createHmac('sha256', Buffer.from(hkdfSync('sha256', KEY, Buffer.from(A), `guling-handle-hmac-v1:${A}`, 32))).update('synth:patient\0SYN04817263').digest();
    const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
    let bits = '';
    for (const b of mac) bits += b.toString(2).padStart(8, '0');
    const expected = `h_${Array.from({ length: 20 }, (_, i) => B32[parseInt(bits.slice(i * 5, i * 5 + 5), 2)]).join('')}`;
    expect(a.handleOf('synth:patient', 'SYN04817263')).toBe(expected);
    expect(HANDLE_SCHEME).toBe(1);
  });

  it('LegacyHandleOpener opens old rows bound to tenant, handle and namespace; moving or tampering fails', () => {
    const legacy = new LegacyHandleOpener(KEY);
    const a = ring.forTenant(A);
    const h = a.handleOf('synth:patient', 'SYN1');
    const other = a.handleOf('synth:patient', 'SYN2');
    const sealed = legacy.sealForTest(A, h, 'synth:patient', 'SYN1');
    expect(sealed.toString('latin1')).not.toContain('SYN1');
    expect(legacy.open(A, h, 'synth:patient', sealed)).toBe('SYN1');
    expect(() => legacy.open(A, other, 'synth:patient', sealed)).toThrow();
    expect(() => legacy.open(A, h, 'his:patient', sealed)).toThrow();
    expect(() => legacy.open(B, h, 'synth:patient', sealed)).toThrow();
    const flipped = Buffer.from(sealed);
    flipped[flipped.length - 1]! ^= 1;
    expect(() => legacy.open(A, h, 'synth:patient', flipped)).toThrow();
    expect(() => legacy.open(A, h, 'synth:patient', Buffer.alloc(10))).toThrow();
  });
});
