// Spec 020 AC6 / M7 (NFR-SEC-001): the mutable encrypted columns are written once — sessions.title,
// approvals.answer, tool_writes.result, break_glass.review_note. A second write through the repository changes
// nothing, even after the owner reset the row's status (the WHERE condition is "ciphertext still empty").
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate, PgApprovalStore, PgBreakGlassStore, PgSessionStore, PgToolWriteStore } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { closeShared, columnCrypto, seedTenant, sharedCrypto, type Seed } from './envelope-fixtures.ts';

const owner = new Database(localDbConfig());
let A: Seed;
let sid = '';
const asOwner = (sql: string, params: unknown[] = []) => owner.withOwner((tx) => tx.query(sql, params));

beforeAll(async () => {
  await migrate(owner);
  A = await seedTenant(owner, 'wo');
  const { app, app_cc } = sharedCrypto();
  sid = randomUUID();
  await new PgSessionStore(app, app_cc).insert({ id: sid, tenantId: A.tenantId, spaceId: A.spaceId, memberId: A.memberId, instanceId: A.instanceId, purpose: 'clinical', preset: null });
  await app.withTenant(A.tenantId, (tx) => tx.query("update sessions set status = 'active' where id = $1", [sid]));
});
afterAll(async () => {
  await closeShared();
  await owner.close();
});

describe('NFR-SEC-001 可变列只写一次（规格 020 AC6、M7）', () => {
  it('sessions.title: the second setTitle changes nothing', async () => {
    const { app, app_cc } = sharedCrypto();
    const s = new PgSessionStore(app, app_cc);
    await s.setTitle(A.tenantId, sid, '合成标题（首次）');
    await s.setTitle(A.tenantId, sid, '合成标题（第二次）');
    expect((await s.get(A.tenantId, sid))!.title).toBe('合成标题（首次）');
  });

  it('approvals.answer: once answered, a reset status still does not let a new answer in', async () => {
    const { app, app_cc } = sharedCrypto();
    const ap = new PgApprovalStore(app, app_cc);
    const id = randomUUID();
    await ap.insert({ id, tenantId: A.tenantId, sessionId: sid, spaceId: A.spaceId, memberId: A.memberId, kind: 'question', title: '合成待办', question: '合成问题？', options: [], expiresAt: new Date(Date.now() + 3_600_000) }, 10);
    expect((await ap.resolve(A.tenantId, id, 'answered', A.memberId, '合成答复一'))!.answer).toBe('合成答复一');
    await asOwner("update approvals set status = 'pending' where id = $1", [id]);
    expect(await ap.resolve(A.tenantId, id, 'answered', A.memberId, '合成答复二')).toBeUndefined();
    expect((await ap.get(A.tenantId, id))!.answer).toBe('合成答复一');
  });

  it('tool_writes.result: written by the first transition that carries one; later transitions keep it (server and data plane)', async () => {
    const { app, app_cc, dataPlane } = sharedCrypto();
    const ap = new PgApprovalStore(app, app_cc);
    const id = randomUUID();
    await ap.insert({ id, tenantId: A.tenantId, sessionId: sid, spaceId: A.spaceId, memberId: A.memberId, kind: 'write', title: '合成写操作', question: '是否执行？', options: [], expiresAt: new Date(Date.now() + 3_600_000) }, 10);
    const serverWrites = new PgToolWriteStore(app, app_cc);
    await serverWrites.insert(A.tenantId, id, { connector: 'his', tool: 'note_add', args: { text: '合成参数' } });
    const dpWrites = new PgToolWriteStore(dataPlane, columnCrypto(dataPlane, 'columns', false));
    expect(await dpWrites.transition(A.tenantId, id, ['awaiting'], 'executing', undefined, sid)).toBe(true);
    expect(await dpWrites.transition(A.tenantId, id, ['executing'], 'executed', '合成结果一', sid)).toBe(true);
    await asOwner("update tool_writes set status = 'executing' where approval_id = $1", [id]);
    expect(await dpWrites.transition(A.tenantId, id, ['executing'], 'failed', '合成结果二', sid)).toBe(true);
    const w = (await serverWrites.get(A.tenantId, id))!;
    expect(w).toMatchObject({ status: 'failed', result: '合成结果一', args: { text: '合成参数' } });
    // L5: the data plane's session must equal the stored to-do's session.
    await expect(dpWrites.transition(A.tenantId, id, ['failed'], 'failed', undefined, randomUUID())).rejects.toMatchObject({ publicCode: 'crypto-integrity' });
  });

  it('break_glass.review_note: one review; a reset review status does not let a second note in', async () => {
    const { app, app_cc } = sharedCrypto();
    const bg = new PgBreakGlassStore(app, app_cc);
    const { id } = await bg.insert(A.tenantId, { sessionId: sid, spaceId: A.spaceId, memberId: A.memberId, reason: '合成紧急访问理由，仅供测试', minutes: 10, capSetBySelf: false });
    await asOwner("update break_glass set ended_at = now(), end_reason = 'user' where id = $1", [id]);
    expect(await bg.review(A.tenantId, id, A.auditorId, 'appropriate', '合成审查说明一')).toBe(true);
    await asOwner("update break_glass set review_status = 'pending', reviewed_by = null, reviewed_at = null where id = $1", [id]);
    expect(await bg.review(A.tenantId, id, A.auditorId, 'appropriate', '合成审查说明二')).toBe(false);
    expect((await bg.get(A.tenantId, id))!.reviewNote).toBe('合成审查说明一');
  });
});
