// Spec 019 AC2: AppRole login, renewal at 2/3 of the TTL OpenBao reports, re-login near the max TTL, accessor logged
// (never the token), revoked tokens fatal; KV / Transit / static-creds reads with the token.
import { verify } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ed25519FromRaw, httpsTransport, OpenBaoClient, RefreshingKeySet } from '../src/index.ts';
import { startFakeOpenBao, type FakeOpenBao } from './fake-openbao.ts';

let bao: FakeOpenBao;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
beforeEach(async () => {
  bao = await startFakeOpenBao();
});
afterEach(async () => {
  await bao.close();
});
function client() {
  const logs: Record<string, unknown>[] = [];
  const c = new OpenBaoClient({ transport: httpsTransport(bao.url, bao.pki.ca.certPem), roleId: bao.roleId, secretId: bao.secretId, maxStalenessMs: 60_000, probeIntervalMs: 50, log: (e) => logs.push(e) });
  const fatal: string[] = [];
  c.onFatal((r) => fatal.push(r));
  return { c, logs, fatal };
}

describe('REQ-OPS-004 AppRole 续期、重新登录、访问器记录（规格 019 AC2）', () => {
  it('logs the accessor at login, never the token', async () => {
    const { c, logs } = client();
    await c.start();
    const login = logs.find((l) => l.event === 'secrets.login')!;
    expect(login.accessor).toBe('acc-1');
    const token = bao.state.requests.find((r) => r.path === 'auth/token/lookup-self')!.token!;
    expect(JSON.stringify(logs)).not.toContain(token);
    expect(JSON.stringify(logs)).not.toContain(bao.secretId);
    c.stop();
  });

  it('renews at 2/3 of the TTL', async () => {
    bao.state.loginTtl = 1;
    const { c } = client();
    await c.start();
    await sleep(500);
    expect(bao.state.requests.filter((r) => r.path === 'auth/token/renew-self')).toHaveLength(0);
    await sleep(400);
    expect(bao.state.requests.filter((r) => r.path === 'auth/token/renew-self').length).toBeGreaterThanOrEqual(1);
    c.stop();
  });

  it('logs in again when OpenBao grants less than half the TTL (max TTL near)', async () => {
    bao.state.loginTtl = 1;
    bao.state.renewLease = 0;
    const { c, logs } = client();
    await c.start();
    await sleep(1000);
    expect(bao.state.logins).toBeGreaterThanOrEqual(2);
    expect(logs.some((l) => l.event === 'secrets.relogin')).toBe(true);
    c.stop();
  });

  it('renew-self 403 is fatal (revoked)', async () => {
    bao.state.loginTtl = 1;
    bao.state.renewStatus = 403;
    const { c, fatal } = client();
    await c.start();
    await sleep(900);
    expect(fatal).toContain('revoked');
  });

  it('a wrong secret_id refuses to start', async () => {
    const c = new OpenBaoClient({ transport: httpsTransport(bao.url, bao.pki.ca.certPem), roleId: bao.roleId, secretId: 'wrong', maxStalenessMs: 60_000 });
    await expect(c.start()).rejects.toMatchObject({ category: 'denied' });
  });

  it('reads KV fields, static credentials (cached; refresh re-reads) and refuses malformed paths', async () => {
    bao.state.kv.set('platform/server/oidc-keys', { stateKey: 'a'.repeat(64) });
    bao.state.creds.set('guling-app', 'first-password-synthetic');
    const { c } = client();
    await c.start();
    expect(await c.read('platform', 'server/oidc-keys', 'stateKey')).toBe('a'.repeat(64));
    await expect(c.read('platform', 'server/oidc-keys', 'nope')).rejects.toMatchObject({ category: 'missing' });
    await expect(c.read('platform', '../sys/x', 'v')).rejects.toMatchObject({ category: 'malformed' });
    expect(await c.current('guling-app')).toBe('first-password-synthetic');
    bao.state.creds.set('guling-app', 'second-password-synthetic');
    expect(await c.current('guling-app')).toBe('first-password-synthetic');
    expect(await c.refresh('guling-app')).toBe('second-password-synthetic');
    c.stop();
  });

  it('Transit: signature verifies with the published raw public key; tenant key names are checked first', async () => {
    bao.addKey('guling-model-token');
    const { c } = client();
    await c.start();
    const msg = Buffer.from('guling-model-token-v3\0i\0m');
    const s = await c.sign('guling-model-token', msg);
    const keys = await c.publicKeys('guling-model-token');
    expect(verify(null, msg, ed25519FromRaw(keys.get(s.version)!), s.signature)).toBe(true);
    await c.createTenantKey('11111111-1111-4111-8111-111111111111');
    expect([...bao.state.tenantKeys]).toEqual(['guling-tenant-11111111-1111-4111-8111-111111111111']);
    await expect(c.createTenantKey('../guling-model-token')).rejects.toThrow(/lowercase UUID/);
    await expect(c.createTenantKey('11111111-1111-4111-8111-11111111111A')).rejects.toThrow(/lowercase UUID/);
    c.stop();
  });

  it('the key set is replaced as a whole: retired versions disappear', async () => {
    bao.addKey('guling-model-token');
    bao.rotateKey('guling-model-token');
    const { c } = client();
    await c.start();
    const set = new RefreshingKeySet(() => c.publicKeys('guling-model-token'), { intervalMs: 60_000 });
    await set.start();
    expect(set.versions()).toEqual([1, 2]);
    bao.state.transit.get('guling-model-token')!.min = 2;
    await set.refresh();
    expect(set.versions()).toEqual([2]);
    expect(set.get(1)).toBeUndefined();
    expect(set.get(2)!.asymmetricKeyType).toBe('ed25519');
    set.stop();
    c.stop();
  });
});
