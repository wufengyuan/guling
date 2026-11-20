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

describe('规格 043 AC5 视图种类 vk', () => {
  const key = newStampKey();
  const base = { host: 'runtime-dsh-pn1', tenant: '11111111-1111-4111-8111-111111111111', inst: 'pa-author-1', m: 'GET', p: '/x', body: Buffer.alloc(0) };
  it('REQ-PLG-005 作者视图的标注只带 vk: author，准备视图带 vk: prep、vw 与 gen', () => {
    const a = parseStamp(signStamp(key, { ...base, view: { vk: 'author' } }))!.claims;
    expect(a.vk).toBe('author');
    expect(a).not.toHaveProperty('vw');
    const p = parseStamp(signStamp(key, { ...base, view: { vk: 'prep', vw: ['a'.repeat(64)], gen: 2 } }))!.claims;
    expect(p).toMatchObject({ vk: 'prep', vw: ['a'.repeat(64)], gen: 2 });
    expect(parseStamp(signStamp(key, base))!.claims).not.toHaveProperty('vk');
  });
  it('REQ-PLG-005 vk 与 vw / gen 的组合不合规即解析失败', () => {
    // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this test
    const forge = (claims: Record<string, unknown>) => `${Buffer.from(JSON.stringify({ v: 1, host: base.host, tenant: base.tenant, inst: base.inst, m: 'GET', p: '/x', bd: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', n: '0'.repeat(32), iat: 1, ...claims })).toString('base64url')}.${Buffer.alloc(64).toString('base64url')}`;
    expect(parseStamp(forge({ vk: 'author', vw: ['a'.repeat(64)], gen: 1 }))).toBeUndefined();
    expect(parseStamp(forge({ vw: ['a'.repeat(64)], gen: 1 }))).toBeUndefined();
    expect(parseStamp(forge({ vk: 'prep' }))).toBeUndefined();
    expect(parseStamp(forge({ vk: 'other' }))).toBeUndefined();
    expect(parseStamp(forge({ vk: 'author' }))).toBeDefined();
  });
});
