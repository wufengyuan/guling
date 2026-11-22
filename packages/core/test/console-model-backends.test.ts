// Spec 022 AC1 (REQ-MOD-002): the catalog by backend name — unknown backend 400, "possibly egress" by the deployment's
// backends file, listModelBackends without URLs.
import { describe, expect, it } from 'vitest';
import { ConsoleService, possiblyEgress, serverModelBackends, type ModelCatalogStore, type ModelEntry, type Principal } from '../src/index.ts';

const T = '11111111-1111-4111-8111-111111111111';
const S = '33333333-3333-4333-8333-333333333333';
const admin: Principal = { tenantId: T, memberId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', platformAdmin: false, tenantRoles: ['tenant_admin'], spaceRoles: new Map() };
const member: Principal = { ...admin, tenantRoles: [], spaceRoles: new Map([[S, ['member']]]) };
const backends = new Map([['hosp-infer', { egress: false }], ['cloud-a', { egress: true }], ['sim', { egress: false }]]);

function setup(referenced = false) {
  const models = new Map<string, ModelEntry>();
  const store: ModelCatalogStore = {
    list: async () => [...models.values()],
    upsert: async (_t, e) => (models.set(e.name, { ...e, updatedAt: new Date() }), models.get(e.name)!),
    lockShared: async () => [],
    lockForDelete: async (_t, n) => models.get(n),
    referencedBy: async () => (referenced ? [{ id: S, name: '病区' }] : []),
    remove: async () => undefined,
    getEgress: async () => false,
    setEgress: async () => false,
  };
  const svc = new ConsoleService({ configs: { lockForUpdate: async () => undefined, read: async () => undefined, write: async () => undefined }, models: store, auditQuery: { search: async () => [], rows: async () => [] }, audit: { record: () => undefined }, backends });
  return { svc, models };
}

describe('REQ-MOD-002 目录按后端名称（规格 022 AC1）', () => {
  it('REQ-MOD-002 未知后端 400', async () => {
    const { svc } = setup();
    await expect(svc.putModel(admin, { name: 'x', backend: 'nowhere', backendModel: 'm', egress: false, keyRef: null })).rejects.toMatchObject({ status: 400, publicCode: 'unknown-backend' });
    await expect(svc.putModel(admin, { name: 'x', backend: 'hosp-infer', backendModel: 'm', egress: false, keyRef: null })).resolves.toMatchObject({ backend: 'hosp-infer' });
  });

  it('REQ-MOD-002 可能出域按配置', async () => {
    expect(possiblyEgress({ egress: false, backend: 'hosp-infer' }, backends)).toBe(false);
    expect(possiblyEgress({ egress: false, backend: 'cloud-a' }, backends)).toBe(true); // the file says egress
    expect(possiblyEgress({ egress: true, backend: 'hosp-infer' }, backends)).toBe(true); // the catalog says egress
    expect(possiblyEgress({ egress: false, backend: 'removed' }, backends)).toBe(true); // not in the file
    expect(possiblyEgress({ egress: false, backend: 'ollama' })).toBe(false); // no file: the spec 013 kind rule
    // A referenced model moving to an egress backend needs the confirmation.
    const { svc } = setup(true);
    await expect(svc.putModel(admin, { name: 'x', backend: 'cloud-a', backendModel: 'm', egress: false, keyRef: null })).rejects.toMatchObject({ status: 409, publicCode: 'egress-confirmation-required' });
  });

  it('REQ-MOD-002 listModelBackends 不含 URL', () => {
    const { svc } = setup();
    expect(svc.listModelBackends(admin)).toEqual([{ name: 'hosp-infer', egress: false }, { name: 'cloud-a', egress: true }, { name: 'sim', egress: false }]);
    expect(() => svc.listModelBackends(member)).toThrow();
    // The server reads the same file as the gateway, keeping names and egress only.
    const file = JSON.stringify({ 'hosp-infer': { kind: 'openai-compatible', url: 'https://infer.hosp.internal/v1', egress: false, auth: 'platform' } });
    const m = serverModelBackends({ MODEL_BACKENDS_FILE: '/x.json' }, () => file)!;
    expect(JSON.stringify([...m])).not.toContain('infer.hosp');
    expect(serverModelBackends({}, () => '')).toBeUndefined();
    expect(() => serverModelBackends({ MODEL_BACKENDS_FILE: '/x.json' }, () => '{"Bad":1}')).toThrow();
  });
});
