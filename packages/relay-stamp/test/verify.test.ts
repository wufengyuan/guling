// Spec 039 AC5: stamp format, signature and every rejection reason of the upstream check.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CachedHostRegistry, newStampKey, parseStamp, signStamp, verifyStamp, type HostRegistration, type NonceStore, type VerifyContext } from '../src/index.ts';

const T1 = randomUUID();
const T2 = randomUUID();
const H1 = 'runtime-dsh-p1';
const H2 = 'runtime-dsh-p2';
const k1 = newStampKey();
const k2 = newStampKey();
const NOW = 1_800_000_000_000;
const body = Buffer.from('{"model":"guling-default"}');
const regs = new Map<string, HostRegistration>([
  [H1, { tenantId: T1, hostClass: 'personal', publicKeyPem: k1.publicKeyPem, keyId: k1.keyId }],
  [H2, { tenantId: T2, hostClass: 'personal', publicKeyPem: k2.publicKeyPem, keyId: k2.keyId }],
]);
const hosts = { lookup: async (h: string) => regs.get(h) };
function memoryNonces(): NonceStore {
  const seen = new Set<string>();
  return { claim: async (h, n) => (seen.has(`${h}:${n}`) ? false : (seen.add(`${h}:${n}`), true)) };
}
const ctx = (o: Partial<VerifyContext> = {}): VerifyContext => ({
  credential: { tenantId: T1, instanceId: 'pi-a1', hostId: H1 },
  method: 'POST',
  rawTarget: '/v1/chat/completions',
  body,
  tlsClientHost: H1,
  now: NOW,
  ...o,
});
const stamp = (o: { key?: typeof k1; host?: string; tenant?: string; inst?: string; m?: string; p?: string; b?: Buffer; now?: number; nonce?: string } = {}) =>
  signStamp(o.key ?? k1, { host: o.host ?? H1, tenant: o.tenant ?? T1, inst: o.inst ?? 'pi-a1', m: o.m ?? 'POST', p: o.p ?? '/v1/chat/completions', body: o.b ?? body, now: o.now ?? NOW, nonce: o.nonce });

describe('stamp verification (spec 039 design 6)', () => {
  it('REQ-EGR-005 缺失、伪造、过期、篡改与重放的标注被拒', async () => {
    const deps = { hosts, nonces: memoryNonces() };
    expect(await verifyStamp(undefined, ctx(), deps)).toMatchObject({ ok: false, status: 403, code: 'stamp-missing' });
    expect(await verifyStamp('garbage', ctx(), deps)).toMatchObject({ ok: false, code: 'stamp-invalid', reason: 'malformed' });
    // forged: signed by another key under H1's name
    expect(await verifyStamp(stamp({ key: k2 }), ctx(), deps)).toMatchObject({ code: 'stamp-invalid', reason: 'bad-signature' });
    // tampered payload (signature kept)
    const good = stamp();
    const [enc, sig] = good.split('.');
    const claims = JSON.parse(Buffer.from(enc!, 'base64url').toString());
    const tampered = `${Buffer.from(JSON.stringify({ ...claims, inst: 'pi-b2' })).toString('base64url')}.${sig}`;
    expect(await verifyStamp(tampered, ctx(), deps)).toMatchObject({ code: 'stamp-invalid', reason: 'bad-signature' });
    // extra claim key
    expect(parseStamp(`${Buffer.from(JSON.stringify({ ...claims, x: 1 })).toString('base64url')}.${sig}`)).toBeUndefined();
    // expired and from the future
    expect(await verifyStamp(stamp({ now: NOW - 30_001 }), ctx(), deps)).toMatchObject({ reason: 'expired' });
    expect(await verifyStamp(stamp({ now: NOW + 2_001 }), ctx(), deps)).toMatchObject({ reason: 'expired' });
    // body tampered
    expect(await verifyStamp(stamp(), ctx({ body: Buffer.from('{"model":"other"}') }), deps)).toMatchObject({ reason: 'body-digest-mismatch' });
    // replay
    const once = stamp();
    expect(await verifyStamp(once, ctx(), deps)).toMatchObject({ ok: true });
    expect(await verifyStamp(once, ctx(), deps)).toMatchObject({ ok: false, status: 403, code: 'stamp-replayed' });
    // unregistered host
    expect(await verifyStamp(stamp({ host: 'runtime-dsh-p9' }), ctx({ tlsClientHost: 'runtime-dsh-p9' }), deps)).toMatchObject({ reason: 'unknown-host' });
  });

  it('REQ-EGR-005 他实例与他租户宿主签名被拒', async () => {
    const deps = { hosts, nonces: memoryNonces() };
    expect(await verifyStamp(stamp({ inst: 'pi-other' }), ctx(), deps)).toMatchObject({ reason: 'instance-mismatch' });
    // H2 is pinned to T2: its valid signature over a T1 credential is refused.
    expect(await verifyStamp(stamp({ key: k2, host: H2, tenant: T2 }), ctx({ tlsClientHost: H2, credential: { tenantId: T1, instanceId: 'pi-a1', hostId: H2 } }), deps)).toMatchObject({ reason: 'tenant-mismatch' });
    // a host claiming another tenant than its pin
    expect(await verifyStamp(stamp({ tenant: T2 }), ctx(), deps)).toMatchObject({ reason: 'tenant-mismatch' });
  });

  it('REQ-EGR-005 标注宿主须等于 TLS 客户端 SAN 与实例行宿主', async () => {
    const deps = { hosts, nonces: memoryNonces() };
    expect(await verifyStamp(stamp(), ctx({ tlsClientHost: H2 }), deps)).toMatchObject({ code: 'stamp-host-mismatch', reason: 'tls-client-mismatch' });
    expect(await verifyStamp(stamp(), ctx({ credential: { tenantId: T1, instanceId: 'pi-a1', hostId: H2 } }), deps)).toMatchObject({ code: 'stamp-host-mismatch', reason: 'instance-host-mismatch' });
    expect(await verifyStamp(stamp(), ctx({ credential: { tenantId: T1, instanceId: 'pi-a1', hostId: null } }), deps)).toMatchObject({ code: 'stamp-host-mismatch' });
  });

  it('REQ-EGR-005 原始请求目标与标注路径须完全相等', async () => {
    const deps = { hosts, nonces: memoryNonces() };
    for (const target of ['/v1/chat/completions?x=1', '/v1//chat/completions', '/v1/./chat/completions', '/v1/chat%2Fcompletions', '/V1/chat/completions']) {
      expect(await verifyStamp(stamp(), ctx({ rawTarget: target }), deps)).toMatchObject({ code: 'stamp-target-mismatch' });
    }
    expect(await verifyStamp(stamp(), ctx({ method: 'GET' }), deps)).toMatchObject({ code: 'stamp-target-mismatch' });
  });

  it('REQ-EGR-005 随机数存储或登记不可用即 503', async () => {
    const down: NonceStore = { claim: async () => Promise.reject(new Error('down')) };
    expect(await verifyStamp(stamp(), ctx(), { hosts, nonces: down })).toMatchObject({ ok: false, status: 503, code: 'stamp-store-unavailable' });
    const reg = { lookup: async () => Promise.reject(new Error('db')) };
    expect(await verifyStamp(stamp(), ctx(), { hosts: reg, nonces: memoryNonces() })).toMatchObject({ status: 503 });
  });

  it('REQ-EGR-005 登记缓存 5 秒，未登记不缓存', async () => {
    let t = 0;
    let calls = 0;
    const inner = { lookup: async (h: string) => (calls++, regs.get(h)) };
    const c = new CachedHostRegistry(inner, 5_000, () => t);
    await c.lookup(H1);
    await c.lookup(H1);
    expect(calls).toBe(1);
    t = 5_001;
    await c.lookup(H1);
    expect(calls).toBe(2);
    await c.lookup('runtime-dsh-p9');
    await c.lookup('runtime-dsh-p9');
    expect(calls).toBe(4);
  });
});

describe('view claims (spec 040 AC4)', () => {
  const view = { vk: 'prep' as const, vw: ['a'.repeat(64), 'b'.repeat(64)], gen: 3 };
  // eslint-disable-next-line unicorn/consistent-function-scoping -- local helper of this block
  const pkgCtx = (o: Partial<VerifyContext> = {}) => ctx({ method: 'GET', rawTarget: '/@guling-fixture%2Fhost-tool', body: Buffer.alloc(0), ...o });
  const pkgStamp = (v: { vk: 'prep'; vw: string[]; gen: number } | null = view, o: { now?: number } = {}) =>
    signStamp(k1, { host: H1, tenant: T1, inst: 'pi-a1', m: 'GET', p: '/@guling-fixture%2Fhost-tool', body: Buffer.alloc(0), now: o.now ?? NOW, ...(v ? { view: v } : {}) });

  it('REQ-EGR-005 pkg 以外的上游拒绝带视图声明的标注', async () => {
    const deps = { hosts, nonces: memoryNonces() };
    // model gateway / data plane: expectView absent → a view claim is refused
    expect(await verifyStamp(pkgStamp(), pkgCtx(), deps)).toMatchObject({ ok: false, status: 403, code: 'stamp-invalid', reason: 'view-not-allowed' });
    expect(await verifyStamp(pkgStamp(), pkgCtx({ expectView: 'none' }), deps)).toMatchObject({ reason: 'view-not-allowed' });
    // the package source requires it
    expect(await verifyStamp(pkgStamp(null), pkgCtx({ expectView: 'pkg' }), deps)).toMatchObject({ ok: false, code: 'stamp-invalid', reason: 'view-missing' });
    const ok = await verifyStamp(pkgStamp(), pkgCtx({ expectView: 'pkg' }), deps);
    expect(ok).toMatchObject({ ok: true });
    expect(ok.ok && ok.claims.vw).toEqual(view.vw);
    expect(ok.ok && ok.claims.gen).toBe(3);
  });

  it('REQ-EGR-005 视图声明须为排序、去重、≤ 64 项的 SHA-256 且带代号，签名覆盖视图', async () => {
    for (const bad of [{ vw: ['b'.repeat(64), 'a'.repeat(64)], gen: 1 }, { vw: ['a'.repeat(64), 'a'.repeat(64)], gen: 1 }, { vw: ['A'.repeat(64)], gen: 1 }, { vw: Array.from({ length: 65 }, (_, i) => i.toString(16).padStart(64, '0')), gen: 1 }, { vw: [], gen: 0 }]) {
      expect(() => pkgStamp({ vk: 'prep', ...bad })).toThrow();
    }
    const good = pkgStamp();
    const [enc, sig] = good.split('.');
    const claims = JSON.parse(Buffer.from(enc!, 'base64url').toString());
    // widening the view breaks the signature; dropping gen alone is malformed
    const widened = `${Buffer.from(JSON.stringify({ ...claims, vw: [...claims.vw, 'c'.repeat(64)] })).toString('base64url')}.${sig}`;
    expect(await verifyStamp(widened, pkgCtx({ expectView: 'pkg' }), { hosts, nonces: memoryNonces() })).toMatchObject({ reason: 'bad-signature' });
    const { gen: _g, ...noGen } = claims;
    expect(parseStamp(`${Buffer.from(JSON.stringify(noGen)).toString('base64url')}.${sig}`)).toBeUndefined();
  });
});
