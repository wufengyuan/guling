// Spec 012 AC2/AC6: deterministic, tenant- and namespace-bound handles; sealed values bound to their row.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { HANDLE_PATTERN, HANDLE_SCHEME, HandleKeyring } from '../src/index.ts';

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

describe('REQ-DP-004 映射加密（规格 012 AC6）', () => {
  it('seals and opens; the ciphertext differs every time and never contains the value', () => {
    const a = ring.forTenant(A);
    const h = a.handleOf('synth:patient', 'SYN04817263');
    const s1 = a.seal(h, 'synth:patient', 'SYN04817263');
    const s2 = a.seal(h, 'synth:patient', 'SYN04817263');
    expect(Buffer.compare(s1, s2)).not.toBe(0);
    expect(s1.toString('latin1')).not.toContain('SYN04817263');
    expect(a.open(h, 'synth:patient', s1)).toBe('SYN04817263');
    expect(s1[0]).toBe(1);
    expect(HANDLE_SCHEME).toBe(1);
  });

  it('binds the ciphertext to tenant, handle and namespace: moving or tampering fails', () => {
    const a = ring.forTenant(A);
    const h = a.handleOf('synth:patient', 'SYN1');
    const other = a.handleOf('synth:patient', 'SYN2');
    const sealed = a.seal(h, 'synth:patient', 'SYN1');
    expect(() => a.open(other, 'synth:patient', sealed)).toThrow();
    expect(() => a.open(h, 'his:patient', sealed)).toThrow();
    expect(() => ring.forTenant(B).open(h, 'synth:patient', sealed)).toThrow();
    const flipped = Buffer.from(sealed);
    flipped[flipped.length - 1]! ^= 1;
    expect(() => a.open(h, 'synth:patient', flipped)).toThrow();
    const version = Buffer.from(sealed);
    version[0] = 2;
    expect(() => a.open(h, 'synth:patient', version)).toThrow();
    expect(() => a.open(h, 'synth:patient', Buffer.alloc(10))).toThrow();
  });
});
