// Spec 019 AC10 (NFR-SEC-003): sealed, uninitialised and revoked stop the service; unknown statuses, timeouts and TLS
// failures count against a bounded grace period; per-call failures refuse only that call.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyHealth, httpsTransport, OpenBaoClient, parseSecretsConfig, SecretsConfigError, SecretsUnavailableError } from '../src/index.ts';
import { startFakeOpenBao, type FakeOpenBao } from './fake-openbao.ts';
import { testPki } from './test-pki.ts';

let bao: FakeOpenBao;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
beforeEach(async () => {
  bao = await startFakeOpenBao();
});
afterEach(async () => {
  await bao.close();
});

function client(opts: { maxStalenessMs?: number; timeoutMs?: number; ca?: string; now?: () => number } = {}) {
  const logs: Record<string, unknown>[] = [];
  const c = new OpenBaoClient({ transport: httpsTransport(bao.url, opts.ca ?? bao.pki.ca.certPem, opts.timeoutMs ?? 2000), roleId: bao.roleId, secretId: bao.secretId, maxStalenessMs: opts.maxStalenessMs ?? 60_000, probeIntervalMs: 40, log: (e) => logs.push(e), ...(opts.now ? { now: opts.now } : {}) });
  const fatal: string[] = [];
  c.onFatal((r) => fatal.push(r));
  return { c, logs, fatal };
}

describe('NFR-SEC-003 sys/health 归类（规格 019 AC10）', () => {
  it.each([
    [200, 'ok'],
    [429, 'ok'],
    [473, 'ok'],
    [472, { fatal: 'sealed' }],
    [501, { fatal: 'uninitialized' }],
    [503, { fatal: 'sealed' }],
    [418, 'unreachable'],
    [500, 'unreachable'],
    [404, 'unreachable'],
    ['error', 'unreachable'],
  ] as const)('%s → %j', (status, cls) => {
    expect(classifyHealth(status)).toEqual(cls);
  });
});

describe('NFR-SEC-003 失败即拒绝（假 OpenBao）', () => {
  it.each([
    [200, false],
    [429, false],
    [473, false],
  ])('health %i keeps running', async (status, dies) => {
    const { c, fatal } = client();
    await c.start();
    bao.state.health = status;
    await sleep(200);
    expect(fatal.length > 0).toBe(dies);
    c.stop();
  });

  it.each([
    [503, 'sealed'],
    [501, 'uninitialized'],
    [472, 'sealed'],
  ])('health %i is fatal within one probe', async (status, reason) => {
    const { c, fatal, logs } = client();
    await c.start();
    bao.state.health = status;
    await sleep(200);
    expect(fatal).toEqual([reason]);
    expect(logs.some((l) => l.event === `secrets.${reason}` && l.level === 'alert')).toBe(true);
  });

  it('a sealed OpenBao at startup refuses to start', async () => {
    bao.state.health = 503;
    const { c } = client();
    await expect(c.start()).rejects.toThrow(SecretsUnavailableError);
  });

  it('lookup-self 403 (token revoked) is fatal', async () => {
    const { c, fatal } = client();
    await c.start();
    bao.state.lookupStatus = 403;
    await sleep(200);
    expect(fatal).toEqual(['revoked']);
  });

  it.each([418, 500])('unknown health %i: grace period, then fatal once past the staleness limit', async (status) => {
    let t = 0;
    const { c, fatal } = client({ maxStalenessMs: 30_000, now: () => t });
    await c.start();
    bao.state.health = status;
    t = 20_000;
    await sleep(150);
    expect(fatal).toEqual([]);
    t = 31_000;
    await sleep(150);
    expect(fatal).toEqual(['stale']);
  });

  it('recovering inside the grace period resets the staleness clock', async () => {
    let t = 0;
    const { c, fatal } = client({ maxStalenessMs: 30_000, now: () => t });
    await c.start();
    bao.state.health = 500;
    t = 25_000;
    await sleep(120);
    bao.state.health = 200;
    await sleep(120);
    bao.state.health = 500;
    t = 50_000;
    await sleep(120);
    expect(fatal).toEqual([]);
    c.stop();
  });

  it('timeouts count as unreachable', async () => {
    let t = 0;
    const { c, fatal } = client({ maxStalenessMs: 30_000, timeoutMs: 100, now: () => t });
    await c.start();
    bao.state.delayMs = 400;
    t = 40_000;
    await sleep(700);
    expect(fatal).toEqual(['stale']);
  });

  it('a TLS failure (unknown CA) is unreachable, never trusted: startup refuses', async () => {
    const { c } = client({ ca: testPki('other-ca').ca.certPem });
    await expect(c.start()).rejects.toMatchObject({ category: 'unavailable' });
  });

  it('per-call failures refuse only that call (no fatal)', async () => {
    const { c, fatal } = client();
    await c.start();
    await expect(c.read('platform', 'server/missing', 'x')).rejects.toMatchObject({ category: 'missing' });
    bao.state.failAll = true;
    await expect(c.sign('guling-model-token', Buffer.from('x'))).rejects.toMatchObject({ category: 'unavailable' });
    expect(fatal).toEqual([]);
    c.stop();
  });

  it('after a fatal state every read is refused and cached passwords are dropped', async () => {
    bao.state.creds.set('guling-app', 'p'.repeat(24));
    const { c } = client();
    await c.start();
    expect(await c.current('guling-app')).toBe('p'.repeat(24));
    bao.state.health = 503;
    await sleep(200);
    await expect(c.current('guling-app')).rejects.toThrow(SecretsUnavailableError);
  });
});

describe('NFR-SEC-003 SECRETS_MAX_STALENESS', () => {
  it.each(['29', '901', '0', '-1', '300s', '1e3', ''])('%j is refused', (v) => {
    expect(() => parseSecretsConfig({ SECRETS_MAX_STALENESS: v, SECRETS_BACKEND: 'file', GULING_ALLOW_FILE_SECRETS: '1', SECRETS_DIR: '/x', NODE_ENV: 'test' })).toThrow(SecretsConfigError);
  });
  it.each(['30', '300', '900'])('%s is accepted', (v) => {
    expect(parseSecretsConfig({ SECRETS_MAX_STALENESS: v, SECRETS_BACKEND: 'file', GULING_ALLOW_FILE_SECRETS: '1', SECRETS_DIR: '/x', NODE_ENV: 'test' }).maxStalenessSeconds).toBe(Number(v));
  });
});
