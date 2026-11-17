// Spec 039 design 6: stamp encoding.
import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { newStampKey, parseStamp, sha256Hex, signStamp } from '../src/index.ts';

describe('stamp format', () => {
  it('REQ-EGR-005 标注绑定宿主、租户、实例、方法、路径、请求体摘要、随机数与签发时间', () => {
    const key = newStampKey();
    const tenant = randomUUID();
    const s = signStamp(key, { host: 'runtime-dsh-p1', tenant, inst: 'pi-x1', m: 'POST', p: '/mcp/i/pi-x1', body: Buffer.from('{}'), now: 42 });
    const parsed = parseStamp(s)!;
    expect(parsed.claims).toEqual({ v: 1, host: 'runtime-dsh-p1', tenant, inst: 'pi-x1', m: 'POST', p: '/mcp/i/pi-x1', bd: sha256Hex('{}'), n: parsed.claims.n, iat: 42 });
    expect(parsed.claims.n).toMatch(/^[0-9a-f]{32}$/);
    expect(verify(null, Buffer.from(parsed.encoded), createPublicKey(key.publicKeyPem), parsed.signature)).toBe(true);
    // fresh nonce per stamp
    expect(parseStamp(signStamp(key, { host: 'runtime-dsh-p1', tenant, inst: 'pi-x1', m: 'POST', p: '/', body: Buffer.alloc(0) }))!.claims.n).not.toBe(parsed.claims.n);
    expect(key.keyId).toMatch(/^[A-Za-z0-9_-]{16}$/);
  });

  it('REQ-EGR-005 格式不符即不可解析', () => {
    for (const bad of ['', 'a', 'a.b.c', `${'x'.repeat(3000)}.y`, 'e30.AAAA', '!!.??']) expect(parseStamp(bad)).toBeUndefined();
  });
});
