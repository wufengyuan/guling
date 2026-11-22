// Spec 019 AC3 (T012): the policy matrix against the local stack's OpenBao, per principal and path, allowed and denied —
// Transit lock-down, the tenant KEK creation limits, the ops parameter whitelist, no default policy, no KV delete /
// destroy. Path moved here from test/isolation/ by spec 020 (this location matches the isolation project's include).
// Tokens are created with the local root token for each policy (address binding is the smoke check approleBindingCheck).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stackPaths, stackRunner } from '../../../tools/stack/src/compose.ts';
import { Bao, ownerSql, rootToken } from '../../../tools/stack/src/openbao.ts';

const runner = stackRunner();
const root = new Bao(runner, rootToken(stackPaths()));
const tokens: Record<string, Bao> = {};
let demo = '';
const testTenant = randomUUID();
const kekTenant = randomUUID();
const createdHandles = randomUUID();
const accessors: string[] = [];

/** OpenBao stores a /32 as the bare address. */
const one = (cidrs: string[]) => cidrs.map((c) => c.replace(/\/32$/, ''));

function tokenFor(policy: string): Bao {
  const auth = root.json<{ auth: { client_token: string; accessor: string } }>(['token', 'create', '-no-default-policy', `-policy=${policy}`, '-ttl=10m', '-orphan']).auth;
  accessors.push(auth.accessor);
  return new Bao(runner, auth.client_token);
}
type Outcome = 'allowed' | 'denied' | `other:${number}`;
function outcome(bao: Bao, args: string[], payload = ''): Outcome {
  const r = bao.run(args, payload);
  if (r.code === 0) return 'allowed';
  if (/permission denied|Code: 403/.test(r.stderr)) return 'denied';
  return `other:${r.code}`;
}
const dk = (b: Bao, k: string) => write(b, `transit/datakey/plaintext/${k}`, { bits: 256 });
const dec = (b: Bao, k: string, c: string) => write(b, `transit/decrypt/${k}`, { ciphertext: c });
const hmac = (b: Bao, k: string) => write(b, `transit/hmac/${k}/sha2-256`, { input: 'aGk=' });
const read = (bao: Bao, path: string) => outcome(bao, ['read', '-format=json', path]);
const write = (bao: Bao, path: string, body: Record<string, unknown> = {}) => outcome(bao, ['write', '-format=json', path, '-'], JSON.stringify(body));

beforeAll(() => {
  for (const p of ['guling-server', 'guling-data-plane', 'guling-model-gateway', 'guling-archiver', 'guling-ops']) tokens[p] = tokenFor(p);
  demo = ownerSql(runner, "select id from tenants where code = 'demo-hospital';\n").trim();
  // guling-backfill exists only inside a backfill window (spec 020 M3): written here for the test, removed afterwards.
  root.run(['policy', 'write', 'guling-backfill-policytest', '-'], readFileSync(resolve(import.meta.dirname, '../../../deploy/compose/openbao/policies/guling-backfill.hcl'), 'utf8'));
  tokens['guling-backfill'] = tokenFor('guling-backfill-policytest');
  for (const k of [`guling-tenant-${kekTenant}`, `guling-handles-${kekTenant}`]) root.write(`transit/keys/${k}`, { type: 'aes256-gcm96' });
});
afterAll(() => {
  for (const a of accessors) root.run(['write', '-format=json', 'auth/token/revoke-accessor', '-'], JSON.stringify({ accessor: a }));
  root.run(['write', '-format=json', `transit/keys/guling-tenant-${testTenant}/config`, '-'], JSON.stringify({ deletion_allowed: true }));
  root.run(['delete', `transit/keys/guling-tenant-${testTenant}`]);
  for (const k of [`guling-tenant-${kekTenant}`, `guling-handles-${kekTenant}`, `guling-handles-${createdHandles}`]) {
    root.run(['write', '-format=json', `transit/keys/${k}/config`, '-'], JSON.stringify({ deletion_allowed: true }));
    root.run(['delete', `transit/keys/${k}`]);
  }
  root.run(['policy', 'delete', 'guling-backfill-policytest']);
  root.run(['kv', 'metadata', 'delete', '-mount=kv', `guling/${demo}/models/policy-test`]);
});

describe('REQ-OPS-004 策略矩阵（规格 019 AC3）', () => {
  it('server: its platform paths, the legacy audit keys, model-token signing, its static role; nothing else', () => {
    const s = tokens['guling-server']!;
    expect(read(s, 'platform/data/server/service-token')).toBe('allowed');
    expect(read(s, 'platform/data/archiver/legacy-audit-keys')).toBe('allowed');
    expect(read(s, 'transit/keys/guling-model-token')).toBe('allowed');
    expect(read(s, 'transit/keys/guling-audit-checkpoint')).toBe('allowed');
    expect(write(s, 'transit/sign/guling-model-token', { input: 'aGk=' })).toBe('allowed');
    expect(read(s, 'database/static-creds/guling-app')).toBe('allowed');
    expect(read(s, 'platform/data/archiver/s3')).toBe('denied');
    expect(read(s, 'platform/data/data-plane/handles')).toBe('denied');
    expect(read(s, `kv/data/guling/${demo}/models/vendor-demo`)).toBe('denied');
    expect(write(s, 'transit/sign/guling-audit-checkpoint', { input: 'aGk=' })).toBe('denied');
    expect(read(s, 'database/static-creds/guling-dataplane')).toBe('denied');
  });

  it('server: tenant KEK creation only as aes256-gcm96 with no other parameter; existing keys unchanged; no /config', () => {
    const s = tokens['guling-server']!;
    const before = root.json<{ data: Record<string, unknown> }>(['read', 'transit/keys/guling-model-token']).data;
    expect(write(s, `transit/keys/guling-tenant-${testTenant}`, { type: 'aes256-gcm96' })).toBe('allowed');
    expect(root.json<{ data: { type: string; exportable: boolean; deletion_allowed: boolean } }>(['read', `transit/keys/guling-tenant-${testTenant}`]).data).toMatchObject({ type: 'aes256-gcm96', exportable: false, deletion_allowed: false });
    for (const extra of [{ exportable: true }, { allow_plaintext_backup: true }, { deletion_allowed: true }, { derived: true }]) expect(write(s, `transit/keys/guling-tenant-${randomUUID()}`, { type: 'aes256-gcm96', ...extra }), JSON.stringify(extra)).toBe('denied');
    expect(write(s, `transit/keys/guling-tenant-${randomUUID()}`, { type: 'ed25519' })).toBe('denied');
    expect(write(s, 'transit/keys/guling-model-token', { type: 'aes256-gcm96' })).toBe('denied');
    expect(root.json<{ data: Record<string, unknown> }>(['read', 'transit/keys/guling-model-token']).data).toEqual(before);
    for (const sub of ['config', 'rotate', 'trim']) expect(write(s, `transit/keys/guling-tenant-${testTenant}/${sub}`, sub === 'trim' ? { min_available_version: 1 } : {}), sub).toBe('denied');
  });

  it('data-plane: its platform paths and static role; no model keys, no OIDC keys, no Transit', () => {
    const d = tokens['guling-data-plane']!;
    expect(read(d, 'platform/data/data-plane/handles')).toBe('allowed');
    expect(read(d, 'database/static-creds/guling-dataplane')).toBe('allowed');
    expect(read(d, 'platform/data/server/oidc-keys')).toBe('denied');
    expect(read(d, `kv/data/guling/${demo}/models/vendor-demo`)).toBe('denied');
    expect(read(d, 'transit/keys/guling-model-token')).toBe('denied');
    expect(write(d, 'transit/sign/guling-model-token', { input: 'aGk=' })).toBe('denied');
    expect(read(d, 'database/static-creds/guling-app')).toBe('denied');
  });

  it('model gateway: tenant model keys, the model-token public keys and its static role; no signing, no platform', () => {
    const g = tokens['guling-model-gateway']!;
    expect(read(g, `kv/data/guling/${demo}/models/vendor-demo`)).toBe('allowed');
    expect(read(g, 'transit/keys/guling-model-token')).toBe('allowed');
    expect(read(g, 'database/static-creds/guling-gateway')).toBe('allowed');
    expect(write(g, 'transit/sign/guling-model-token', { input: 'aGk=' })).toBe('denied');
    expect(read(g, 'platform/data/server/service-token')).toBe('denied');
    expect(read(g, 'database/static-creds/guling-app')).toBe('denied');
  });

  it('REQ-MOD-002 网关可读 platform/data/model-gateway/*、不可读其他平台子树', () => {
    // Spec 022 T003: peer public keys, the canary seed and platform backend keys live in the gateway's own subtree.
    const g = tokens['guling-model-gateway']!;
    for (const path of ['model-gateway/peer-public-keys', 'model-gateway/canary-seed', 'model-gateway/backends/none-such']) expect(['allowed', 'other:2']).toContain(read(g, `platform/data/${path}`));
    for (const path of ['data-plane/service-token', 'data-plane/handles', 'server/oidc-keys', 'archiver/s3']) expect(read(g, `platform/data/${path}`), path).toBe('denied');
    expect(write(g, 'platform/data/model-gateway/canary-seed', { data: { seed: 'x' } })).toBe('denied');
  });

  it('archiver: its platform paths, checkpoint signing and its static role; no model keys, no model-token signing', () => {
    const a = tokens['guling-archiver']!;
    expect(read(a, 'platform/data/archiver/s3')).toBe('allowed');
    expect(read(a, 'platform/data/archiver/peer-public-keys')).toBe('allowed');
    expect(write(a, 'transit/sign/guling-audit-checkpoint', { input: 'aGk=' })).toBe('allowed');
    expect(read(a, 'transit/keys/guling-audit-checkpoint')).toBe('allowed');
    expect(read(a, 'database/static-creds/guling-archiver')).toBe('allowed');
    expect(read(a, `kv/data/guling/${demo}/models/vendor-demo`)).toBe('denied');
    expect(write(a, 'transit/sign/guling-model-token', { input: 'aGk=' })).toBe('denied');
  });

  it.each(['guling-server', 'guling-data-plane', 'guling-model-gateway', 'guling-archiver'])('%s: explicit denials — sys, KV writes / delete / destroy / metadata, Transit admin, database admin, token creation', (p) => {
    const t = tokens[p]!;
    expect(read(t, 'sys/mounts')).toBe('denied');
    expect(write(t, 'sys/policies/acl/x', { policy: '' })).toBe('denied');
    expect(write(t, 'platform/data/server/x', { data: { v: 'x' } })).toBe('denied');
    expect(outcome(t, ['delete', 'platform/data/server/service-token'])).toBe('denied');
    expect(write(t, 'platform/destroy/server/service-token', { versions: [1] })).toBe('denied');
    expect(read(t, 'platform/metadata/server/service-token')).toBe('denied');
    expect(outcome(t, ['delete', `kv/metadata/guling/${demo}/models/vendor-demo`])).toBe('denied');
    for (const path of ['transit/keys/guling-model-token/config', 'transit/keys/guling-model-token/rotate', 'transit/keys/guling-model-token/trim', 'transit/keys/guling-model-token/import', 'transit/restore/guling-model-token', 'transit/keys/guling-tenant-x/import_version']) expect(write(t, path, {}), path).toBe('denied');
    expect(read(t, 'transit/backup/guling-model-token')).toBe('denied');
    expect(read(t, 'transit/export/signing-key/guling-model-token')).toBe('denied');
    expect(read(t, 'transit/wrapping_key')).toBe('denied');
    expect(write(t, 'database/rotate-role/guling-app')).toBe('denied');
    expect(write(t, 'database/rotate-root/guling')).toBe('denied');
    expect(read(t, 'database/config/guling')).toBe('denied');
    expect(read(t, 'database/static-roles/guling-app')).toBe('denied');
    expect(write(t, 'auth/token/create', {})).toBe('denied');
    expect(read(t, 'auth/token/lookup-self')).toBe('allowed');
  });

  it('guling-ops: rotation, the min-version whitelist only, model keys write / destroy-all, raft snapshot; no policies or mounts', () => {
    const o = tokens['guling-ops']!;
    root.write(`transit/keys/guling-tenant-${testTenant}`, { type: 'aes256-gcm96' });
    expect(write(o, `transit/keys/guling-tenant-${testTenant}/rotate`)).toBe('allowed');
    expect(write(o, `transit/keys/guling-tenant-${testTenant}/config`, { min_decryption_version: 1, min_encryption_version: 2 })).toBe('allowed');
    for (const bad of [{ exportable: true }, { allow_plaintext_backup: true }, { deletion_allowed: true }, { auto_rotate_period: '1h' }]) expect(write(o, `transit/keys/guling-tenant-${testTenant}/config`, bad), JSON.stringify(bad)).toBe('denied');
    expect(outcome(o, ['kv', 'put', '-mount=kv', `guling/${demo}/models/policy-test`, 'apiKey=-'], 'synthetic-policy-key')).toBe('allowed');
    expect(outcome(o, ['kv', 'metadata', 'delete', '-mount=kv', `guling/${demo}/models/policy-test`])).toBe('allowed');
    expect(outcome(o, ['kv', 'get', '-mount=kv', '-version=1', `guling/${demo}/models/policy-test`])).not.toBe('allowed');
    expect(write(o, 'database/rotate-role/guling-gateway')).toBe('allowed');
    expect(outcome(o, ['operator', 'raft', 'snapshot', 'save', `/tmp/policy-test-${randomUUID()}.snap`])).toBe('allowed');
    runner.exec('openbao', ['sh', '-c', 'rm -f /tmp/policy-test-*.snap']);
    expect(write(o, 'sys/policies/acl/guling-server', { policy: 'path "*" { capabilities = ["sudo"] }' })).toBe('denied');
    expect(write(o, 'sys/mounts/evil', { type: 'kv' })).toBe('denied');
    expect(write(o, 'auth/approle/role/guling-server', { token_policies: ['root'] })).toBe('denied');
    expect(outcome(o, ['list', '-format=json', 'auth/token/accessors'])).toBe('allowed');
  });

  it('guling-ops: the checkpoint key only moves its signing floor; the pinned legacy audit keys are read-only (review L1 / L2)', () => {
    const o = tokens['guling-ops']!;
    const latest = root.json<{ data: { latest_version: number } }>(['read', 'transit/keys/guling-audit-checkpoint']).data.latest_version;
    expect(write(o, 'transit/keys/guling-audit-checkpoint/config', { min_decryption_version: latest })).toBe('denied');
    expect(write(o, 'transit/keys/guling-audit-checkpoint/config', { min_encryption_version: latest })).toBe('allowed');
    expect(read(o, 'platform/data/archiver/legacy-audit-keys')).toBe('allowed');
    expect(outcome(o, ['kv', 'patch', '-mount=platform', 'archiver/legacy-audit-keys', 'publicKeysPem=-'], 'forged')).toBe('denied');
    expect(write(o, 'platform/destroy/archiver/legacy-audit-keys', { versions: [1] })).toBe('denied');
    expect(outcome(o, ['kv', 'metadata', 'delete', '-mount=platform', 'archiver/legacy-audit-keys'])).toBe('denied');
  });

  it('every service AppRole: no default policy on its tokens, secret_id and token bound to the service address', () => {
    for (const [role, ip] of [
      ['guling-server', '172.30.10.20'],
      ['guling-data-plane', '172.30.10.30'],
      ['guling-model-gateway', '172.30.10.60'],
      ['guling-archiver', '172.30.10.25'],
    ] as const) {
      const r = root.json<{ data: { token_no_default_policy: boolean; token_policies: string[]; secret_id_bound_cidrs: string[]; token_bound_cidrs: string[]; token_ttl: number; token_max_ttl: number } }>(['read', `auth/approle/role/${role}`]).data;
      expect(r, role).toMatchObject({ token_no_default_policy: true, token_policies: [role], token_ttl: 3600, token_max_ttl: 86_400 });
      expect([one(r.secret_id_bound_cidrs), one(r.token_bound_cidrs)], role).toEqual([[ip], [ip]]);
    }
  });
});

describe('REQ-OPS-004 租户 KEK 策略（规格 020 AC5）', () => {
  const tk = `guling-tenant-${kekTenant}`;
  const hk = `guling-handles-${kekTenant}`;
  const wrapped = () => root.json<{ data: { ciphertext: string } }>(['write', '-format=json', `transit/datakey/wrapped/${tk}`, 'bits=256']).data.ciphertext;
  const wrappedH = () => root.json<{ data: { ciphertext: string } }>(['write', '-format=json', `transit/datakey/wrapped/${hk}`, 'bits=256']).data.ciphertext;

  it('server: tenant datakey / decrypt / hmac and key metadata allowed; encrypt / rewrap / datakey-wrapped refused', () => {
    const s = tokens['guling-server']!;
    expect(dk(s, tk)).toBe('allowed');
    expect(dec(s, tk, wrapped())).toBe('allowed');
    expect(hmac(s, tk)).toBe('allowed');
    expect(read(s, `transit/keys/${tk}`)).toBe('allowed');
    expect(write(s, `transit/encrypt/${tk}`, { plaintext: 'aGk=' })).toBe('denied');
    expect(write(s, `transit/rewrap/${tk}`, { ciphertext: wrapped() })).toBe('denied');
    expect(write(s, `transit/datakey/wrapped/${tk}`, { bits: 256 })).toBe('denied');
    for (const sub of ['rotate', 'config', 'trim']) expect(write(s, `transit/keys/${tk}/${sub}`, sub === 'config' ? { min_decryption_version: 1 } : sub === 'trim' ? { min_available_version: 1 } : {}), sub).toBe('denied');
  });

  it('server: guling-handles-* datakey / decrypt / hmac refused (H1); it may only create the handles KEK', () => {
    const s = tokens['guling-server']!;
    expect(dk(s, hk)).toBe('denied');
    expect(dec(s, hk, wrappedH())).toBe('denied');
    expect(hmac(s, hk)).toBe('denied');
    expect(write(s, `transit/keys/guling-handles-${createdHandles}`, { type: 'aes256-gcm96' })).toBe('allowed');
    expect(write(s, `transit/keys/guling-handles-${randomUUID()}`, { type: 'aes256-gcm96', exportable: true })).toBe('denied');
    expect(write(s, `transit/keys/${hk}/rotate`)).toBe('denied');
  });

  it('data-plane: handles datakey / decrypt and tenant decrypt allowed; tenant datakey / hmac, creation and rotation refused', () => {
    const d = tokens['guling-data-plane']!;
    expect(dk(d, hk)).toBe('allowed');
    expect(dec(d, hk, wrappedH())).toBe('allowed');
    expect(dec(d, tk, wrapped())).toBe('allowed');
    expect(read(d, `transit/keys/${tk}`)).toBe('allowed');
    expect(read(d, `transit/keys/${hk}`)).toBe('allowed');
    expect(dk(d, tk)).toBe('denied');
    expect(hmac(d, tk)).toBe('denied');
    expect(write(d, `transit/keys/guling-handles-${randomUUID()}`, { type: 'aes256-gcm96' })).toBe('denied');
    for (const k of [tk, hk]) expect(write(d, `transit/keys/${k}/rotate`), k).toBe('denied');
    expect(write(d, `transit/rewrap/${hk}`, { ciphertext: wrappedH() })).toBe('denied');
  });

  it('gateway and archiver: no tenant KEK capability at all', () => {
    for (const p of ['guling-model-gateway', 'guling-archiver']) {
      const t = tokens[p]!;
      expect(dk(t, tk), p).toBe('denied');
      expect(dk(t, hk), p).toBe('denied');
      expect(dec(t, tk, wrapped()), p).toBe('denied');
      expect(dec(t, hk, wrappedH()), p).toBe('denied');
      expect(hmac(t, tk), p).toBe('denied');
    }
  });

  it('ops: rewrap on both prefixes; backfill: only tenant decrypt and metadata', () => {
    expect(write(tokens['guling-ops']!, `transit/rewrap/${tk}`, { ciphertext: wrapped() })).toBe('allowed');
    expect(write(tokens['guling-ops']!, `transit/rewrap/${hk}`, { ciphertext: wrappedH() })).toBe('allowed');
    const b = tokens['guling-backfill']!;
    expect(dec(b, tk, wrapped())).toBe('allowed');
    expect(read(b, `transit/keys/${tk}`)).toBe('allowed');
    expect(dec(b, hk, wrappedH())).toBe('denied');
    expect(dk(b, tk)).toBe('denied');
    expect(hmac(b, tk)).toBe('denied');
    expect(write(b, `transit/rewrap/${tk}`, { ciphertext: wrapped() })).toBe('denied');
  });

  it('the guling-tenant-* glob does not match guling-model-token', () => {
    expect(dk(tokens['guling-server']!, 'guling-model-token')).toBe('denied');
    expect(dec(tokens['guling-data-plane']!, 'guling-model-token', 'vault:v1:AAAA')).toBe('denied');
  });
});

const kvPut = (b: Bao, path: string, cas = true) => outcome(b, ['kv', 'put', '-mount=platform', ...(cas ? ['-cas=0'] : []), path, 'key=AAAAAAAAAAAAAAAAAAAAAA=='], '');
const kvGet = (b: Bao, path: string) => outcome(b, ['kv', 'get', '-mount=platform', '-format=json', path]);

// Spec 021 AC9 (REQ-OPS-004): the software SM provider's KV paths — exact capabilities per principal, create-only
// version paths, destroyed versions read as no data. KV v2 writes go through `bao kv put` (create needs the path absent).
describe('REQ-OPS-004 kek-sm 与 hmac-sm 路径：各主体按策略表的精确能力', () => {
  const smTenant = randomUUID();
  afterAll(() => {
    for (const p of [`server/kek-sm/columns/${smTenant}/v1`, `server/kek-sm/columns/${smTenant}/v9`, `server/hmac-sm/instructions/${smTenant}/v1`, `data-plane/kek-sm/handles/${smTenant}/v1`, `data-plane/kek-sm/handles/${smTenant}/v2`]) root.run(['kv', 'metadata', 'delete', '-mount=platform', p]);
  });

  it('server: columns KEK and instruction HMAC key create + read; no handles capability; existing version paths not overwritten', () => {
    const s = tokens['guling-server']!;
    expect(kvPut(s, `server/kek-sm/columns/${smTenant}/v1`)).toBe('allowed');
    expect(kvGet(s, `server/kek-sm/columns/${smTenant}/v1`)).toBe('allowed');
    expect(kvPut(s, `server/hmac-sm/instructions/${smTenant}/v1`)).toBe('allowed');
    expect(kvGet(s, `server/hmac-sm/instructions/${smTenant}/v1`)).toBe('allowed');
    expect(kvPut(s, `server/kek-sm/columns/${smTenant}/v1`, false)).toBe('denied');
    expect(kvPut(s, `server/kek-sm/columns/${smTenant}/v1`)).not.toBe('allowed');
    expect(kvPut(s, `data-plane/kek-sm/handles/${smTenant}/v1`)).toBe('denied');
    expect(kvGet(s, `data-plane/kek-sm/handles/${smTenant}/v1`)).toBe('denied');
    expect(read(s, `platform/metadata/server/kek-sm/columns/${smTenant}/v1`)).toBe('denied');
  });

  it('data plane: columns KEK read only (no write), no instruction HMAC key, handles create + read', () => {
    const d = tokens['guling-data-plane']!;
    expect(kvGet(d, `server/kek-sm/columns/${smTenant}/v1`)).toBe('allowed');
    expect(kvPut(d, `server/kek-sm/columns/${smTenant}/v9`)).toBe('denied');
    expect(kvGet(d, `server/hmac-sm/instructions/${smTenant}/v1`)).toBe('denied');
    expect(kvPut(d, `data-plane/kek-sm/handles/${smTenant}/v1`)).toBe('allowed');
    expect(kvGet(d, `data-plane/kek-sm/handles/${smTenant}/v1`)).toBe('allowed');
    expect(kvPut(d, `data-plane/kek-sm/handles/${smTenant}/v1`, false)).toBe('denied');
  });

  it('gateway and archiver: no kek-sm / hmac-sm capability; the gateway reads its own subtree', () => {
    for (const p of ['guling-model-gateway', 'guling-archiver']) {
      expect(kvGet(tokens[p]!, `server/kek-sm/columns/${smTenant}/v1`)).toBe('denied');
      expect(kvGet(tokens[p]!, `data-plane/kek-sm/handles/${smTenant}/v1`)).toBe('denied');
    }
    expect(['allowed', 'other:2']).toContain(kvGet(tokens['guling-model-gateway']!, 'model-gateway/model-token-sm2-public'));
    expect(kvPut(tokens['guling-model-gateway']!, 'model-gateway/model-token-sm2-public')).toBe('denied');
  });

  it('a retired (destroyed) version reads as no data; nobody but ops destroys; create stays refused on it', () => {
    const d = tokens['guling-data-plane']!;
    expect(kvPut(d, `data-plane/kek-sm/handles/${smTenant}/v2`)).toBe('allowed');
    expect(outcome(d, ['kv', 'destroy', '-mount=platform', '-versions=1', `data-plane/kek-sm/handles/${smTenant}/v2`])).toBe('denied');
    expect(outcome(tokens['guling-ops']!, ['kv', 'destroy', '-mount=platform', '-versions=1', `data-plane/kek-sm/handles/${smTenant}/v2`])).toBe('allowed');
    const r = d.run(['kv', 'get', '-mount=platform', '-format=json', `data-plane/kek-sm/handles/${smTenant}/v2`]);
    expect(r.code).toBe(0);
    expect((JSON.parse(r.stdout) as { data: { data: unknown; metadata: { destroyed: boolean } } }).data).toMatchObject({ data: null, metadata: { destroyed: true } });
    expect(kvPut(d, `data-plane/kek-sm/handles/${smTenant}/v2`, false)).toBe('denied');
  });
});

// Spec 021 AC12: the sm policy set (applied by crypto:switch-sm), written under temporary names for this test.
describe('REQ-OPS-004 sm 策略集下 Transit Ed25519 签名与 datakey 被拒', () => {
  const sm: Record<string, Bao> = {};
  beforeAll(() => {
    for (const p of ['guling-server', 'guling-archiver', 'guling-data-plane']) {
      root.run(['policy', 'write', `${p}-smtest`, '-'], readFileSync(resolve(import.meta.dirname, `../../../deploy/compose/openbao/policies/sm/${p}.hcl`), 'utf8'));
      sm[p] = tokenFor(`${p}-smtest`);
    }
  });
  afterAll(() => {
    for (const p of ['guling-server', 'guling-archiver', 'guling-data-plane']) root.run(['policy', 'delete', `${p}-smtest`]);
  });

  it('server: model-token signing, tenant datakey and hmac refused; decrypt and public keys kept', () => {
    const s = sm['guling-server']!;
    expect(write(s, 'transit/sign/guling-model-token', { input: 'aGk=' })).toBe('denied');
    expect(dk(s, `guling-tenant-${kekTenant}`)).toBe('denied');
    expect(hmac(s, `guling-tenant-${kekTenant}`)).toBe('denied');
    expect(read(s, 'transit/keys/guling-model-token')).toBe('allowed');
    const c = root.write<{ data: { ciphertext: string } }>(`transit/datakey/wrapped/guling-tenant-${kekTenant}`, { bits: 256 }).data.ciphertext;
    expect(dec(s, `guling-tenant-${kekTenant}`, c)).toBe('allowed');
  });

  it('server and ops (sm set, spec 021 T020): the data-source credential paths stay exactly as in intl', () => {
    for (const p of ['guling-ops']) {
      root.run(['policy', 'write', `${p}-smtest`, '-'], readFileSync(resolve(import.meta.dirname, `../../../deploy/compose/openbao/policies/sm/${p}.hcl`), 'utf8'));
      sm[p] = tokenFor(`${p}-smtest`);
    }
    const t = randomUUID();
    try {
      // server: metadata only (exists or not), never the credential itself.
      expect(read(sm['guling-server']!, `kv/metadata/guling/data-sources/${t}/ref`)).not.toBe('denied');
      expect(read(sm['guling-server']!, `kv/data/guling/data-sources/${t}/ref`)).toBe('denied');
      // ops: write and list, as in intl.
      expect(write(sm['guling-ops']!, `kv/data/guling/data-sources/${t}/policy-test`, { data: { password: 'synthetic' } })).toBe('allowed');
      expect(outcome(sm['guling-ops']!, ['list', '-format=json', `kv/metadata/guling/data-sources/${t}`])).toBe('allowed');
    } finally {
      root.run(['kv', 'metadata', 'delete', '-mount=kv', `guling/data-sources/${t}/policy-test`]);
      root.run(['policy', 'delete', 'guling-ops-smtest']);
    }
  });

  it('stage 9 principals (spec 021 T020): the data runner policy holds no Transit, kek-sm, hmac-sm or platform path', () => {
    const text = root.run(['policy', 'read', 'guling-data-runner-t1']).stdout;
    expect(text).toContain('kv/data/guling/data-sources/');
    expect(text).not.toMatch(/transit\/|kek-sm|hmac-sm|platform\/|model-gateway/);
  });

  it('archiver: checkpoint signing refused, public keys kept; data plane: handles datakey refused, decrypt kept', () => {
    expect(write(sm['guling-archiver']!, 'transit/sign/guling-audit-checkpoint', { input: 'aGk=' })).toBe('denied');
    expect(read(sm['guling-archiver']!, 'transit/keys/guling-audit-checkpoint')).toBe('allowed');
    expect(dk(sm['guling-data-plane']!, `guling-handles-${kekTenant}`)).toBe('denied');
    const c = root.write<{ data: { ciphertext: string } }>(`transit/datakey/wrapped/guling-handles-${kekTenant}`, { bits: 256 }).data.ciphertext;
    expect(dec(sm['guling-data-plane']!, `guling-handles-${kekTenant}`, c)).toBe('allowed');
  });
});

describe('REQ-OPS-004 connector-lake 只能读取自己的前缀且只能经专用监听', () => {
  it('reads platform/data/connector-lake/sources/* only; no other platform path, no kv, no metadata / delete / destroy', () => {
    const lake = tokenFor('guling-connector-lake');
    expect(read(lake, 'platform/data/connector-lake/sources/synthetic-demo1')).toBe('allowed');
    for (const p of ['platform/data/data-plane/handles', 'platform/data/server/peer-keys', 'platform/data/data-plane/claims', `kv/data/guling/data-sources/${demo}/synth-pg-ro`, 'platform/metadata/connector-lake/sources/synthetic-demo1']) expect(read(lake, p), p).toBe('denied');
    expect(outcome(lake, ['kv', 'put', '-mount=platform', 'connector-lake/sources/synthetic-demo1', 'L1=x'])).toBe('denied');
    expect(outcome(lake, ['kv', 'destroy', '-mount=platform', '-versions=1', 'connector-lake/sources/synthetic-demo1'])).toBe('denied');
    expect(dk(lake, `guling-tenant-${kekTenant}`)).toBe('denied');
  });

  it('its AppRole: no default policy, secret_id and token bound to 172.30.71.20 (connsecrets only, never the app network)', () => {
    const r = root.json<{ data: { token_no_default_policy: boolean; token_policies: string[]; secret_id_bound_cidrs: string[]; token_bound_cidrs: string[] } }>(['read', 'auth/approle/role/guling-connector-lake']).data;
    expect(r).toMatchObject({ token_no_default_policy: true, token_policies: ['guling-connector-lake'] });
    expect([one(r.secret_id_bound_cidrs), one(r.token_bound_cidrs)]).toEqual([['172.30.71.20'], ['172.30.71.20']]);
  });
});
