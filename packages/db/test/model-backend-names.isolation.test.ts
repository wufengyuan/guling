// Spec 022 AC1 / AC15 (migration 0034), on a throw-away database: backend names instead of the fixed kinds, and the
// operator-only bench host registration. Synthetic data only.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scratchDb, type ScratchDb } from './scratch-db.ts';

let d: ScratchDb;
let tenant = '';
let other = '';
let member = '';
const pem = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();

beforeAll(async () => {
  d = await scratchDb('0034');
  await d.owner.withOwner((tx) => tx.query("select crypto_suite_init('intl')"));
  tenant = (await d.owner.withOwner((tx) => tx.query<{ id: string }>("insert into tenants (code, name) values ('mb-a', 'mb-a') returning id"))).rows[0]!.id;
  other = (await d.owner.withOwner((tx) => tx.query<{ id: string }>("insert into tenants (code, name) values ('mb-b', 'mb-b') returning id"))).rows[0]!.id;
  member = (await d.owner.withOwner((tx) => tx.query<{ id: string }>("insert into members (tenant_id, login, display_name) values ($1, 'mb-m', '成员（合成）') returning id", [tenant]))).rows[0]!.id;
}, 120_000);
afterAll(async () => d?.drop());

const insertModel = (name: string, backend: string, egress: boolean) =>
  d.owner.withOwner((tx) => tx.query('insert into model_catalog (tenant_id, name, backend, backend_model, egress, updated_by) values ($1, $2, $3, $4, $5, $6)', [tenant, name, backend, 'm', egress, member]));

describe('REQ-MOD-002 迁移后的后端名称（规格 022 AC1）', () => {
  it('REQ-MOD-002 迁移后旧名称可用、名称格式约束', async () => {
    for (const [n, b] of [['a1', 'sim'], ['a2', 'ollama'], ['a3', 'deepseek'], ['a4', 'openai-compatible'], ['a5', 'hosp-infer']] as const) await insertModel(n, b, false);
    // The former kind rules are gone: egress is the deployment's declaration, not the name's.
    await insertModel('a6', 'sim', true);
    for (const bad of ['Bad', 'x', '-x', 'a'.repeat(33), 'with space']) await expect(insertModel(`b-${randomUUID().slice(0, 8)}`, bad, false), bad).rejects.toThrow(/model_catalog_backend_name/);
    await expect(d.owner.withOwner((tx) => tx.query("insert into model_usage (tenant_id, day, model, backend, egress, outcome) values ($1, current_date, 'm1', 'Bad Name', false, 'ok')", [tenant]))).rejects.toThrow(/model_usage_backend_name/);
  });
});

describe('REQ-EGR-003 基准宿主只经运维函数登记（规格 022 AC15）', () => {
  it('REQ-EGR-003 ops_bench_host_pin：只接受 bench- 前缀、不接管他租户、固定行内容', async () => {
    await d.owner.withOwner((tx) => tx.query("select ops_bench_host_pin('bench-egress', $1, $2, 'benchkey01')", [tenant, pem]));
    const row = (await d.owner.withOwner((tx) => tx.query<{ host_class: string; supervisor_instance: string; tenant_id: string }>("select host_class, supervisor_instance, tenant_id from runtime_host_pins where host_id = 'bench-egress'"))).rows[0]!;
    expect(row).toEqual({ host_class: 'personal', supervisor_instance: 'bench:bench-egress', tenant_id: tenant });
    await expect(d.owner.withOwner((tx) => tx.query("select ops_bench_host_pin('runtime-dsh-p1', $1, $2, 'benchkey01')", [tenant, pem]))).rejects.toThrow(/bench-/);
    await expect(d.owner.withOwner((tx) => tx.query("select ops_bench_host_pin('bench-egress', $1, $2, 'benchkey01')", [other, pem]))).rejects.toThrow(/host-pinned-elsewhere/);
    // Service roles cannot run it at all.
    for (const role of ['guling_app', 'guling_dataplane', 'guling_gateway'] as const) await expect(d.as(role).withTenant(tenant, (tx) => tx.query("select ops_bench_host_pin('bench-x', $1, $2, 'benchkey01')", [tenant, pem])), role).rejects.toThrow(/permission denied/);
  });
});
