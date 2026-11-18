// Spec 040 (AC13, AC14) against the compose PostgreSQL: the data plane's one-lookup tool context of a personal session —
// the turn marker must have been refreshed within 120 s, and the instance's own sticky executable fact
// (`kernel_instances.executable_since_rebuild`) reaches the bus. Synthetic data only.
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate, PgToolContextSource } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { seedTenant, type Seed } from '../../../packages/db/test/envelope-fixtures.ts';

const owner = new Database(localDbConfig());
const dataPlane = new Database(localDbConfig('guling_dataplane'));
const contexts = new PgToolContextSource(dataPlane);
let A: Seed;
let instance = '';
let sessionId = '';
const credential = createHash('sha256').update(randomUUID()).digest('hex');
const sql = (q: string, p: unknown[] = []) => owner.withOwner((tx) => tx.query(q, p));

beforeAll(async () => {
  await migrate(owner);
  A = await seedTenant(owner, 'dpctx');
  instance = `pi-dpctx-${randomUUID().slice(0, 8)}`;
  sessionId = randomUUID();
  await sql(
    `insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, purpose, composition_hash, status, capability_policy)
     values ($1, $2, 'pk', 'v', 'd', 'http://h', 'personal', 'runtime-dsh-p1', $3, $4, 'clinical', $5, 'ready', 'personal')`,
    [instance, A.tenantId, A.memberId, A.spaceId, createHash('sha256').update(instance).digest()],
  );
  await sql("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status) values ($1, $2, $3, $4, $5, 'clinical', 'active')", [sessionId, A.tenantId, A.spaceId, A.memberId, instance]);
  await sql('insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id) values ($1, $2, $3, $4, $5, $6)', [credential, A.tenantId, A.memberId, A.spaceId, sessionId, instance]);
}, 60_000);
afterAll(async () => {
  await dataPlane.close();
  await owner.close();
});

describe('NFR-SEC-008 数据平面的个人会话上下文（规格 040）', () => {
  it('NFR-SEC-008 回合标记超过 120 秒未刷新即视为不在回合中', async () => {
    await sql('update sessions set turn_id = gen_random_uuid(), turn_started_at = now() where id = $1', [sessionId]);
    expect((await contexts.lookup(credential))?.turnActive).toBe(true);
    await sql("update sessions set turn_seen_at = now() - interval '121 seconds' where id = $1", [sessionId]);
    expect((await contexts.lookup(credential))?.turnActive).toBe(false);
    // The server's refresh brings the turn back.
    await sql('update sessions set turn_seen_at = now() where id = $1', [sessionId]);
    expect((await contexts.lookup(credential))?.turnActive).toBe(true);
  });

  it('REQ-EGR-005 实例自上次重建起可执行的事实经工具上下文到达数据平面', async () => {
    expect((await contexts.lookup(credential))?.executableSinceRebuild).toBe(false);
    await sql('update kernel_instances set executable_since_rebuild = true where id = $1', [instance]);
    expect((await contexts.lookup(credential))?.executableSinceRebuild).toBe(true);
  });
});
