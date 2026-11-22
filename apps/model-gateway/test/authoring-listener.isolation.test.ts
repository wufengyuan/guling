// Spec 043 AC2 (T008): the model gateway's authoring listener class — an authoring instance's credential is valid only on
// the authoring listener and nothing else is valid there; an authoring instance is domain-only by its class in the database
// (never the instance row flag or a request header), and without an in-domain backend it is refused (503), never sent out.
// The stamp check with the listener's host classes is covered by packages/relay-stamp (verify) and the package source.
// Synthetic data only.
import { describe, expect, it } from 'vitest';
import { compileFormats, ModelGatewayService, type GatewayAuth } from '@guling/core';
import { ListenerGuard } from '../src/listener-class.ts';
import { mintTestToken, testTokenKey } from './token.ts';
import { testSupervisor } from './supervisor-fixture.ts';

const T = '11111111-1111-4111-8111-111111111111';
const KEY = testTokenKey();
const AUTHOR = 'g11111111-abcdef09-a1b2c9';
const PERSONAL = 'g11111111-abcdef08-a1b2c8';
const classes = new Map<string, { instanceClass: string; domainOnly: boolean }>([
  [AUTHOR, { instanceClass: 'authoring', domainOnly: false }],
  [PERSONAL, { instanceClass: 'personal', domainOnly: false }],
]);
const svc = (local: { backend: string; egress: boolean }, audits: unknown[] = []) => new ModelGatewayService({
  tokenKeys: KEY.keyFor,
  instances: { lookup: async (id) => (classes.has(id) ? { tenantId: T, egressAllowed: true, ...classes.get(id)!, hostId: 'runtime-dsh-pn1' } : undefined) },
  routes: { get: async (_t, n) => (n === 'cloud-a' ? { backend: 'cloud', backendModel: 'x', egress: true, keyRef: null } : undefined), list: async () => ['cloud-a'] },
  usage: { add: async () => undefined },
  audit: { record: (e) => void audits.push(e) },
  formats: compileFormats([]),
  backends: new Map([[local.backend, { egress: local.egress }], ['cloud', { egress: true }]]),
  defaultLocal: { backend: local.backend, model: 'sim-orchestrator' },
  supervisor: testSupervisor(),
});
const bearer = (id: string) => `Bearer ${mintTestToken(KEY, id, ['guling-default', 'cloud-a'])}`;
const noTrial = { trial: async () => undefined };

describe('规格 043 AC2 模型网关的创作监听', () => {
  it('NFR-SEC-008 个人监听拒绝创作实例，创作监听拒绝个人实例', async () => {
    const s = svc({ backend: 'sim', egress: false });
    const logs: Record<string, unknown>[] = [];
    const authoringGuard = new ListenerGuard('authoring', noTrial, { log: (e) => void logs.push(e) });
    const personalGuard = new ListenerGuard('personal', noTrial, { log: (e) => void logs.push(e) });
    const a = await s.authorize(bearer(AUTHOR));
    const p = await s.authorize(bearer(PERSONAL));
    await expect(authoringGuard.check(a)).resolves.toBe('authoring');
    await expect(personalGuard.check(p)).resolves.toBe('personal');
    await expect(personalGuard.check(a)).rejects.toMatchObject({ status: 401 });
    await expect(authoringGuard.check(p)).rejects.toMatchObject({ status: 401 });
    expect(logs.filter((l) => l.event === 'model.listener-mismatch')).toHaveLength(2);
    // a nonprod-style concurrency cap applies to authoring instances
    const releases: (() => void)[] = [];
    for (let i = 0; i < 8; i++) releases.push(await authoringGuard.admit(a));
    await expect(authoringGuard.admit(a)).rejects.toMatchObject({ status: 429 });
    for (const r of releases) r();
  });

  it('REQ-EGR-005 创作实例一律只用域内模型，没有域内后端时 503', async () => {
    const audits: unknown[] = [];
    const s = svc({ backend: 'sim', egress: false }, audits);
    const a: GatewayAuth = await s.authorize(bearer(AUTHOR));
    // the row flag was false: the class alone makes it domain-only
    expect(a.domainOnly).toBe(true);
    const r = await s.route(a, 'cloud-a');
    expect(r).toMatchObject({ egress: false, backend: 'sim', rerouted: true });
    expect(JSON.stringify(audits)).toContain('domain-only');
    // a personal instance with the same flag still goes out (unchanged)
    const p = await s.authorize(bearer(PERSONAL));
    expect(p.domainOnly).toBe(false);
    // no in-domain backend: the gateway does not start (so an authoring request is never sent out); the route check
    // itself refuses with 503 `domain-backend-unavailable` if the default backend ever leaves the catalog
    expect(() => svc({ backend: 'cloud-local', egress: true })).toThrow(/in-domain/);
    const drifting = svc({ backend: 'sim', egress: false });
    (drifting as unknown as { deps: { backends: Map<string, unknown> } }).deps.backends.delete('sim');
    await expect(drifting.route(await drifting.authorize(bearer(AUTHOR)), 'cloud-a')).rejects.toMatchObject({ status: 503, code: 'domain-backend-unavailable' });
  });
});
