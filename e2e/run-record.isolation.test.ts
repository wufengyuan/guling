// Spec 045 security review L2: the e2e clean-up only acts on a run record of the exact shape (synthetic tenant codes, member
// UUIDs) and refuses anything else; the personal instance clean-up never marks a row stopped when the drop failed (here: a
// host without a recorded secret) and reports the failure. Real PostgreSQL, synthetic data only.
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { seedTenant, type Seed } from '../packages/db/test/envelope-fixtures.ts';
import { dropMemberInstances } from './personal/cleanup.ts';
import { clearRun, validRunRecord, type RunRecord } from './run-record.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const host = `rr-${randomUUID().slice(0, 6)}`;
let A: Seed;
const good = (): RunRecord => ({ runId: `browser-${Date.now()}-abcdef`, suite: 'browser', startedAt: new Date().toISOString(), tenantCodes: ['e2e-0123abcd'], memberIds: [randomUUID()], disableTenants: true });

beforeAll(async () => {
  A = await seedTenant(owner, 'rrec');
  await app.withTenant(A.tenantId, (tx) => tx.query("select runtime_host_pin($1, $2, 'personal', $3, $4, $5)", [host, A.tenantId, '-----BEGIN PUBLIC KEY-----\nsynthetic\n-----END PUBLIC KEY-----', `kid${randomUUID().slice(0, 8)}`, `sup-${host}`]));
}, 120_000);
afterAll(async () => {
  await owner.withOwner((tx) => tx.query('delete from runtime_host_pins where host_id = $1', [host]));
  await app.close();
  await owner.close();
});

describe('规格 045 安全审查 L2：端到端清理', () => {
  it('REQ-CH-009 运行记录只接受确切形状与合成租户代码，其余一律拒绝', async () => {
    expect(validRunRecord(good())).toMatchObject({ suite: 'browser' });
    expect(validRunRecord({ ...good(), runId: `market-${Date.now()}-abcdef`, suite: 'market', tenantCodes: ['mk-0123abcd'], disableTenants: false })).toMatchObject({ suite: 'market' });
    const bad: unknown[] = [
      null, [], 'x',
      { ...good(), tenantCodes: ['demo-hospital'] },
      { ...good(), tenantCodes: ['e2e-0123ABCD'] },
      { ...good(), tenantCodes: ["e2e-0123abcd' or true"] },
      { ...good(), tenantCodes: ['mk-0123abcd9'] },
      { ...good(), memberIds: ['not-a-uuid'] },
      { ...good(), memberIds: [42] },
      { ...good(), suite: 'other' },
      { ...good(), runId: '../../etc' },
      { ...good(), runId: `market-${Date.now()}-abcdef` },
      { ...good(), disableTenants: 'yes' },
      { ...good(), extra: 1 },
      { ...good(), startedAt: 'never' },
    ];
    for (const b of bad) expect(() => validRunRecord(b), JSON.stringify(b)).toThrow(/运行记录不合规/);
    // clearRun refuses before touching the database
    await expect(clearRun(owner, { ...good(), tenantCodes: ['demo-hospital'] })).rejects.toThrow(/运行记录不合规/);
  });

  it('REQ-SES-010 个人实例清理失败时不把行标为已停止并报告失败', async () => {
    const id = `rr-${randomUUID().slice(0, 12)}`;
    await owner.withOwner((tx) => tx.query(
      `insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, purpose, composition_hash, status, data_retained)
       values ($1, $2, 'pk', 'v', 'd', 'http://h', 'personal', $3, $4, $5, 'clinical', $6, 'stopped', true)`,
      [id, A.tenantId, host, A.memberId, A.spaceId, createHash('sha256').update(id).digest()]));
    await expect(dropMemberInstances(owner, [A.memberId], async () => undefined)).rejects.toThrow(/个人实例清理失败/);
    const row = (await owner.withOwner((tx) => tx.query<{ status: string; data_retained: boolean }>('select status, data_retained from kernel_instances where id = $1', [id]))).rows[0]!;
    expect(row).toEqual({ status: 'stopped', data_retained: true });
  });
});
