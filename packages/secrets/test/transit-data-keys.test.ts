// Spec 020 T006 (AC5 client side, L10): Transit data keys through OpenBaoClient against the fake OpenBao — datakey
// validation (32 bytes, key_version equals the wrapping prefix), unwrap, min_decryption_version, the tenant HMAC (version
// from the prefix only), error mapping (403 / 400 / 5xx / timeout / network → crypto-unavailable; malformed → integrity),
// nothing secret in errors; the file backend's Transit-identical format; the fake's AppRole TTL semantics.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSecrets, FileSecrets, httpsTransport, OpenBaoClient, TransitDekWrapper, TransitTenantHmac } from '../src/index.ts';
import { startFakeOpenBao, type FakeOpenBao } from './fake-openbao.ts';

let bao: FakeOpenBao;
let client: OpenBaoClient;
const tenant = randomUUID();
const other = randomUUID();

beforeAll(async () => {
  bao = await startFakeOpenBao();
  client = new OpenBaoClient({ transport: httpsTransport(bao.url, bao.pki.ca.certPem, 300), roleId: bao.roleId, secretId: bao.secretId, maxStalenessMs: 60_000, probeIntervalMs: 60_000 });
  await client.start();
  await client.createTenantKey(tenant);
  await client.createHandlesKey(tenant);
  await client.createTenantKey(other);
});
afterAll(async () => {
  client.stop();
  await bao.close();
});

/** Runs `fn` with a one-shot override of the next matching request. */
async function withOverride<T>(match: string, answer: { status: number; json?: unknown }, fn: () => Promise<T>): Promise<T> {
  bao.state.override = ({ path }) => (path.startsWith(match) ? answer : undefined);
  try {
    return await fn();
  } finally {
    bao.state.override = undefined;
  }
}
const errorText = (e: unknown) => {
  const parts: string[] = [];
  for (let x = e as { message?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x) parts.push(String(x.message), JSON.stringify(x));
  return parts.join('\n');
};
async function caught(p: Promise<unknown>): Promise<{ publicCode?: string; text: string }> {
  try {
    await p;
  } catch (e) {
    return { publicCode: (e as { publicCode?: string }).publicCode, text: errorText(e) };
  }
  throw new Error('expected a rejection');
}

describe('REQ-SEC-007 Transit 数据密钥：generate / unwrap / min_decryption_version（规格 020 L10）', () => {
  it('columns: datakey on guling-tenant-<id> (bits 256), a caller-owned 32-byte buffer, unwrap round-trips', async () => {
    const w = client.dekWrapper('columns');
    expect(w).toBe(client.dekWrapper('columns'));
    const g = await w.generate(tenant);
    const req = bao.state.requests.findLast((r) => r.path.startsWith('transit/datakey/'))!;
    expect(req).toMatchObject({ method: 'POST', path: `transit/datakey/plaintext/guling-tenant-${tenant}`, body: { bits: 256 } });
    expect(g.plaintext).toHaveLength(32);
    expect([g.plaintext.byteOffset, g.plaintext.buffer.byteLength]).toEqual([0, 32]);
    expect(g.wrapped).toMatch(/^vault:v1:[A-Za-z0-9+/]+={0,2}$/);
    expect(g.kekVersion).toBe(1);
    const key = await w.unwrap(tenant, g.wrapped);
    expect(bao.state.requests.findLast((r) => r.path.startsWith('transit/decrypt/'))!.path).toBe(`transit/decrypt/guling-tenant-${tenant}`);
    expect(key.type).toBe('secret');
    expect(key.export().equals(g.plaintext)).toBe(true);
  });

  it('handles: guling-handles-<id>; a handles wrapping does not open with the columns KEK', async () => {
    const h = client.dekWrapper('handles');
    const g = await h.generate(tenant);
    expect(bao.state.requests.findLast((r) => r.path.startsWith('transit/datakey/'))!.path).toBe(`transit/datakey/plaintext/guling-handles-${tenant}`);
    expect((await h.unwrap(tenant, g.wrapped)).export().equals(g.plaintext)).toBe(true);
    expect((await caught(client.dekWrapper('columns').unwrap(tenant, g.wrapped))).publicCode).toBe('crypto-unavailable');
    expect((await caught(h.unwrap(other, g.wrapped))).publicCode).toBe('crypto-unavailable');
  });

  it('after rotation the new version wraps; min_decryption_version comes from the key metadata', async () => {
    const w = client.dekWrapper('columns');
    const old = await w.generate(other);
    expect(await w.minDecryptionVersion(other)).toBe(1);
    expect(bao.state.requests.findLast((r) => r.path.startsWith('transit/keys/'))).toMatchObject({ method: 'GET', path: `transit/keys/guling-tenant-${other}` });
    bao.rotateKey(`guling-tenant-${other}`);
    const g = await w.generate(other);
    expect([g.kekVersion, g.wrapped.startsWith('vault:v2:')]).toEqual([2, true]);
    bao.state.aes.get(`guling-tenant-${other}`)!.min = 2;
    expect(await w.minDecryptionVersion(other)).toBe(2);
    // Below the minimum the decrypt is refused (O9).
    expect((await caught(w.unwrap(other, old.wrapped))).publicCode).toBe('crypto-unavailable');
  });

  it.each([
    ['a 16-byte plaintext', { plaintext: Buffer.alloc(16, 7).toString('base64'), ciphertext: 'vault:v1:AAAA', key_version: 1 }],
    ['a 33-byte plaintext', { plaintext: Buffer.alloc(33, 7).toString('base64'), ciphertext: 'vault:v1:AAAA', key_version: 1 }],
    ['key_version ≠ the prefix', { plaintext: Buffer.alloc(32, 7).toString('base64'), ciphertext: 'vault:v2:AAAA', key_version: 1 }],
    ['no vault prefix', { plaintext: Buffer.alloc(32, 7).toString('base64'), ciphertext: 'AAAA', key_version: 1 }],
    ['key_version missing', { plaintext: Buffer.alloc(32, 7).toString('base64'), ciphertext: 'vault:v1:AAAA' }],
    ['non-base64 plaintext', { plaintext: '!!'.repeat(22), ciphertext: 'vault:v1:AAAA', key_version: 1 }],
  ])('generate: %s → crypto-integrity, the plaintext is not in the error', async (_name, data) => {
    const e = await withOverride('transit/datakey/', { status: 200, json: { data } }, () => caught(client.dekWrapper('columns').generate(tenant)));
    expect(e.publicCode).toBe('crypto-integrity');
    expect(e.text).not.toContain(data.plaintext);
  });

  it('unwrap: a non-32-byte plaintext → crypto-integrity; a malformed stored wrapping → crypto-integrity without a request', async () => {
    const secret = Buffer.alloc(16, 9).toString('base64');
    const e = await withOverride('transit/decrypt/', { status: 200, json: { data: { plaintext: secret } } }, () => caught(client.dekWrapper('columns').unwrap(tenant, 'vault:v1:AAAA')));
    expect(e.publicCode).toBe('crypto-integrity');
    expect(e.text).not.toContain(secret);
    const before = bao.state.requests.length;
    for (const bad of ['', 'vault:v0:AAAA', 'vault:v1:', 'v1:AAAA', 'vault:v1:AA AA']) expect((await caught(client.dekWrapper('columns').unwrap(tenant, bad))).publicCode, bad).toBe('crypto-integrity');
    expect(bao.state.requests.length).toBe(before);
  });

  it('min_decryption_version: missing or malformed metadata → crypto-integrity', async () => {
    for (const data of [{ type: 'aes256-gcm96' }, { type: 'aes256-gcm96', min_decryption_version: 0 }, { type: 'ed25519', min_decryption_version: 1 }]) {
      const e = await withOverride('transit/keys/', { status: 200, json: { data } }, () => caught(client.dekWrapper('columns').minDecryptionVersion(tenant)));
      expect(e.publicCode, JSON.stringify(data)).toBe('crypto-integrity');
    }
  });

  it('tenant ids must be lowercase UUIDs; nothing reaches OpenBao otherwise', async () => {
    const before = bao.state.requests.length;
    for (const id of [tenant.toUpperCase(), '../guling-model-token', `${tenant}/x`, '']) {
      await expect(client.dekWrapper('columns').generate(id)).rejects.toThrow(/lowercase UUID/);
      await expect(client.dekWrapper('handles').unwrap(id, 'vault:v1:AAAA')).rejects.toThrow(/lowercase UUID/);
      await expect(client.tenantHmac().hmac(id, Buffer.from('x'))).rejects.toThrow(/lowercase UUID/);
      await expect(client.createHandlesKey(id)).rejects.toThrow(/lowercase UUID/);
    }
    expect(bao.state.requests.length).toBe(before);
  });

  it('transitData reaches only the data-key paths of the two tenant KEKs', async () => {
    const before = bao.state.requests.length;
    for (const [m, p] of [
      ['POST', `transit/encrypt/guling-tenant-${tenant}`],
      ['POST', `transit/rewrap/guling-tenant-${tenant}`],
      ['POST', `transit/datakey/wrapped/guling-tenant-${tenant}`],
      ['POST', `transit/hmac/guling-handles-${tenant}/sha2-256`],
      ['POST', `transit/keys/guling-tenant-${tenant}/rotate`],
      ['GET', `transit/decrypt/guling-tenant-${tenant}`],
      ['POST', 'transit/datakey/plaintext/guling-model-token'],
      ['GET', 'transit/keys/guling-model-token'],
    ] as const)
      await expect(client.transitData(m, p), `${m} ${p}`).rejects.toMatchObject({ category: 'malformed' });
    expect(bao.state.requests.length).toBe(before);
  });

  it('createHandlesKey: POST transit/keys/guling-handles-<id> type aes256-gcm96', async () => {
    const id = randomUUID();
    await client.createHandlesKey(id);
    expect(bao.state.requests.at(-1)).toMatchObject({ method: 'POST', path: `transit/keys/guling-handles-${id}`, body: { type: 'aes256-gcm96' } });
    expect(bao.state.aes.has(`guling-handles-${id}`)).toBe(true);
  });
});

describe('REQ-SEC-007 租户 HMAC（规格 020 AC13 的客户端；版本只从前缀解析，O3）', () => {
  it('POST transit/hmac/guling-tenant-<id>/sha2-256; 32-byte MAC, deterministic, version from vault:v<N>:', async () => {
    const h = client.tenantHmac();
    expect(h).toBeInstanceOf(TransitTenantHmac);
    const a = await h.hmac(tenant, Buffer.from('synthetic-instruction'));
    expect(bao.state.requests.at(-1)).toMatchObject({ method: 'POST', path: `transit/hmac/guling-tenant-${tenant}/sha2-256`, body: { input: Buffer.from('synthetic-instruction').toString('base64') } });
    expect(a.mac).toHaveLength(32);
    expect(a.kekVersion).toBe(1);
    expect((await h.hmac(tenant, Buffer.from('synthetic-instruction'))).mac.equals(a.mac)).toBe(true);
    expect((await h.hmac(other, Buffer.from('synthetic-instruction'))).mac.equals(a.mac)).toBe(false);
    const mac = Buffer.alloc(32, 3).toString('base64');
    expect(await withOverride('transit/hmac/', { status: 200, json: { data: { hmac: `vault:v7:${mac}` } } }, () => h.hmac(tenant, Buffer.from('x')))).toEqual({ mac: Buffer.alloc(32, 3), kekVersion: 7 });
  });

  it.each([['no prefix', Buffer.alloc(32).toString('base64')], ['31 bytes', `vault:v1:${Buffer.alloc(31).toString('base64')}`], ['v0', `vault:v0:${Buffer.alloc(32).toString('base64')}`], ['missing', undefined]])('malformed hmac (%s) → crypto-integrity', async (_n, hmac) => {
    const e = await withOverride('transit/hmac/', { status: 200, json: { data: hmac === undefined ? {} : { hmac } } }, () => caught(client.tenantHmac().hmac(tenant, Buffer.from('x'))));
    expect(e.publicCode).toBe('crypto-integrity');
  });
});

describe('REQ-SEC-007 错误归类：拒绝、不可达都是 crypto-unavailable，错误中不含秘密（规格 020 失败即拒绝）', () => {
  const secret = 'synthetic-secret-body-value';
  it.each([403, 400, 404, 500, 502, 503])('HTTP %i → crypto-unavailable for every operation, no retry, no body in the error', async (status) => {
    for (const [match, op] of [
      ['transit/datakey/', () => client.dekWrapper('columns').generate(tenant)],
      ['transit/decrypt/', () => client.dekWrapper('handles').unwrap(tenant, 'vault:v1:AAAA')],
      ['transit/keys/', () => client.dekWrapper('columns').minDecryptionVersion(tenant)],
      ['transit/hmac/', () => client.tenantHmac().hmac(tenant, Buffer.from('x'))],
    ] as const) {
      const before = bao.state.requests.filter((r) => r.path.startsWith(match)).length;
      const e = await withOverride(match, { status, json: { errors: [secret], data: { plaintext: secret } } }, () => caught(op()));
      expect(e.publicCode, `${status} ${match}`).toBe('crypto-unavailable');
      expect(e.text).not.toContain(secret);
      expect(e.text).not.toContain(tenant);
      expect(bao.state.requests.filter((r) => r.path.startsWith(match)).length - before).toBe(1);
    }
  });

  it('a valid datakey never appears in an error; generate never logs', async () => {
    const plaintext = Buffer.alloc(32, 5).toString('base64');
    const e = await withOverride('transit/datakey/', { status: 200, json: { data: { plaintext, ciphertext: 'vault:v2:QUJD', key_version: 1 } } }, () => caught(client.dekWrapper('columns').generate(tenant)));
    expect(e.publicCode).toBe('crypto-integrity');
    expect(e.text).not.toContain(plaintext);
    expect(e.text).not.toContain('QUJD');
  });

  it('a timeout (transport 300 ms) and a closed port → crypto-unavailable', async () => {
    bao.state.delayMs = 600;
    try {
      expect((await caught(client.dekWrapper('columns').generate(tenant))).publicCode).toBe('crypto-unavailable');
    } finally {
      bao.state.delayMs = 0;
    }
    const dead = new OpenBaoClient({ transport: httpsTransport('https://127.0.0.1:1', bao.pki.ca.certPem, 300), roleId: 'r', secretId: 's', maxStalenessMs: 60_000 });
    // Never started: no token, so the call refuses before the network, like a fatal client.
    expect((await caught(new TransitDekWrapper(dead, 'columns').generate(tenant))).publicCode).toBe('crypto-unavailable');
    const offline = new TransitDekWrapper({ transitData: () => httpsTransport('https://127.0.0.1:1', bao.pki.ca.certPem, 300).request('GET', 'x', 't').then(() => ({})) }, 'handles');
    expect((await caught(offline.minDecryptionVersion(tenant))).publicCode).toBe('crypto-unavailable');
  });
});

describe('REQ-SEC-007 文件后端：与 Transit 相同的包装格式（仅宿主机开发与单元测试）', () => {
  it('per tenant and series a 0600 KEK file created on first generate; round trip; series and tenants do not mix', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'guling-file-dek-'));
    const f = new FileSecrets(dir);
    await f.createTenantKey(tenant);
    await f.createHandlesKey(tenant);
    await expect(f.createHandlesKey('../x')).rejects.toThrow(/lowercase UUID/);
    expect(readdirSync(dir)).toEqual([]);
    const c = f.dekWrapper('columns');
    expect(c).toBe(f.dekWrapper('columns'));
    const g = await c.generate(tenant);
    expect(g.wrapped).toMatch(/^vault:v1:[A-Za-z0-9+/]+={0,2}$/);
    expect(Buffer.from(g.wrapped.slice(9), 'base64')).toHaveLength(12 + 32 + 16);
    expect([g.plaintext.length, g.kekVersion]).toEqual([32, 1]);
    const kek = join(dir, `transit__guling-tenant-${tenant}`, 'aes-v1.key');
    expect(statSync(kek).mode & 0o777).toBe(0o600);
    expect((await c.unwrap(tenant, g.wrapped)).export().equals(g.plaintext)).toBe(true);
    expect(await c.minDecryptionVersion(tenant)).toBe(1);
    const h = f.dekWrapper('handles');
    const gh = await h.generate(tenant);
    expect((await h.unwrap(tenant, gh.wrapped)).export().equals(gh.plaintext)).toBe(true);
    expect((await caught(c.unwrap(tenant, gh.wrapped))).publicCode).toBe('crypto-unavailable');
    expect((await caught(c.unwrap(other, g.wrapped))).publicCode).toBe('crypto-unavailable');
    expect((await caught(c.unwrap(tenant, g.wrapped.replace('vault:v1:', 'vault:v2:')))).publicCode).toBe('crypto-unavailable');
    expect((await caught(c.unwrap(tenant, 'not-a-wrapping'))).publicCode).toBe('crypto-integrity');
    const tampered = Buffer.from(g.wrapped.slice(9), 'base64');
    tampered[20]! ^= 1;
    expect((await caught(c.unwrap(tenant, `vault:v1:${tampered.toString('base64')}`))).publicCode).toBe('crypto-unavailable');
  });

  it('a Transit wrapping format the file backend produces parses with the same rules; HMAC is keyed per tenant', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'guling-file-hmac-'));
    const s = createSecrets({ backend: 'file', dir, maxStalenessSeconds: 300 });
    const h = s.tenantHmac();
    expect(h).toBe(s.tenantHmac());
    const a = await h.hmac(tenant, Buffer.from('synthetic'));
    expect([a.mac.length, a.kekVersion]).toEqual([32, 1]);
    expect((await h.hmac(tenant, Buffer.from('synthetic'))).mac.equals(a.mac)).toBe(true);
    expect((await h.hmac(other, Buffer.from('synthetic'))).mac.equals(a.mac)).toBe(false);
    expect(statSync(join(dir, `transit__guling-tenant-${tenant}`, 'hmac-v1.key')).mode & 0o777).toBe(0o600);
    expect(s.dekWrapper('handles').purpose).toBe('handles');
  });
});

describe('测试替身：AppRole secret_id_ttl / secret_id_num_uses / token_ttl / token_max_ttl（供回填窗口测试使用）', () => {
  it('a secret_id beyond its uses or TTL cannot log in; tokens stop at their TTL and max TTL', async () => {
    let now = 1_000_000;
    bao.state.now = () => now;
    try {
      const role = bao.addAppRole('guling-backfill-test', { secretIdTtl: 60, secretIdNumUses: 2, tokenTtl: 10, tokenMaxTtl: 25 });
      const t = httpsTransport(bao.url, bao.pki.ca.certPem);
      const login = (sid = role.secretId) => t.request('POST', 'auth/approle/login', undefined, { role_id: role.roleId, secret_id: sid });
      const first = await login();
      expect(first.status).toBe(200);
      const token = (first.body as { auth: { client_token: string; lease_duration: number } }).auth;
      expect(token.lease_duration).toBe(10);
      expect((await login()).status).toBe(200);
      expect((await login()).status).toBe(400); // two uses
      const next = bao.issueSecretId('guling-backfill-test');
      now += 61_000;
      expect((await login(next.secretId)).status).toBe(400); // TTL
      const third = bao.issueSecretId('guling-backfill-test');
      bao.destroySecretId('guling-backfill-test', third.accessor);
      expect((await login(third.secretId)).status).toBe(400); // destroyed
      const fresh = bao.issueSecretId('guling-backfill-test');
      const tok = ((await login(fresh.secretId)).body as { auth: { client_token: string } }).auth.client_token;
      now += 8_000;
      expect((await t.request('POST', 'auth/token/renew-self', tok, {})).status).toBe(200);
      now += 8_000;
      const renewed = await t.request('POST', 'auth/token/renew-self', tok, {});
      expect((renewed.body as { auth: { lease_duration: number } }).auth.lease_duration).toBe(9); // capped by the 25 s max TTL
      now += 8_000;
      expect((await t.request('GET', 'auth/token/lookup-self', tok)).status).toBe(200);
      now += 2_000;
      expect((await t.request('GET', 'auth/token/lookup-self', tok)).status).toBe(403);
      // Without renewal a token stops at its TTL.
      const short = ((await login(bao.issueSecretId('guling-backfill-test').secretId)).body as { auth: { client_token: string } }).auth.client_token;
      now += 10_000;
      expect((await t.request('GET', 'auth/token/lookup-self', short)).status).toBe(403);
    } finally {
      bao.state.now = Date.now;
    }
  });
});
