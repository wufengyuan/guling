// Spec 057 P0-3 (migration 0073, PgActivityStore): activities, members, messages and favourites under tenant RLS; message
// bodies stored only as ciphertext bound to the tenant and the message id; insert-only messages; the membership backstops
// (activity members belong to the space, authors belong to an open activity) and one publication per summary session.
// Runs on a scratch database (the isolation suite; never on the shared test server's database). Synthetic data only.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACTIVITY_MESSAGE_BODY, rowKeys } from '@guling/core';
import { Database, migrate, PgActivityStore, PgToolFreeSessions } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { columnCrypto, seedTenant, type Seed } from './envelope-fixtures.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const crypto = columnCrypto(app);
const store = new PgActivityStore(app, crypto);
let A: Seed;
let B: Seed;
let nurseA: string;

const asTenant = <T>(s: Seed, fn: Parameters<Database['withTenant']>[1]) => app.withTenant(s.tenantId, fn) as Promise<T>;
const newActivity = (s: Seed, members: { memberId: string; role: 'lead' | 'secretary' | 'member' }[]) =>
  store.create(s.tenantId, { spaceId: s.spaceId, title: '合成 MDT', kind: 'mdt', leadMemberId: s.memberId, secretaryMemberId: s.memberId, createdBy: s.memberId }, members);

beforeAll(async () => {
  await migrate(owner);
  A = await seedTenant(owner, 'act-a');
  B = await seedTenant(owner, 'act-b');
  nurseA = randomUUID();
  await owner.withOwner(async (tx) => {
    await tx.query("insert into members (id, tenant_id, login, display_name, tenant_roles) values ($1, $2, 'nurse', '护士（合成）', '{}')", [nurseA, A.tenantId]);
    await tx.query("insert into space_members (tenant_id, space_id, member_id, roles) values ($1, $2, $3, '{member}')", [A.tenantId, A.spaceId, nurseA]);
  });
});
afterAll(async () => {
  await Promise.all([owner.close(), app.close()]);
});

describe('REQ-TEN-001 空间活动（迁移 0073）', () => {
  it('REQ-TEN-001 他租户的活动、成员、消息与收藏读不到、写不进', async () => {
    const a = await newActivity(A, [{ memberId: A.memberId, role: 'lead' }]);
    const m = await store.insertMessage(A.tenantId, { activityId: a.id, authorId: A.memberId, kind: 'text', body: '合成发言', sourceSessionId: null, sourceSeq: null });
    expect(m).not.toBe('duplicate');
    expect(await store.get(B.tenantId, a.id)).toBeUndefined();
    expect(await store.messages(B.tenantId, a.id, 0, 50, B.memberId)).toEqual([]);
    expect(await store.members(B.tenantId, a.id)).toEqual([]);
    for (const q of ['space_activities', 'activity_members', 'activity_messages', 'activity_favorites']) {
      expect((await asTenant<{ rows: unknown[] }>(B, (tx) => tx.query(`select 1 from ${q} where tenant_id = $1`, [A.tenantId]))).rows).toEqual([]);
    }
    await expect(asTenant(B, (tx) => tx.query("insert into space_activities (tenant_id, space_id, title, kind, lead_member_id, secretary_member_id, created_by) values ($1, $2, 'x', 'mdt', $3, $3, $3)", [A.tenantId, A.spaceId, A.memberId]))).rejects.toThrow(/row-level security/);
    // B's own row pointing at A's activity: the composite foreign key refuses it.
    await expect(asTenant(B, (tx) => tx.query('insert into activity_favorites (tenant_id, member_id, activity_id) values ($1, $2, $3)', [B.tenantId, B.memberId, a.id]))).rejects.toThrow(/foreign key/);
  });

  it('REQ-TEN-001 消息正文只以密文存储，绑定租户与消息 id；换到别的行即完整性失败', async () => {
    const a = await newActivity(A, [{ memberId: A.memberId, role: 'lead' }]);
    const body = '合成讨论：患者甲（句柄 P-AB12）建议复查合成指标。';
    const m1 = (await store.insertMessage(A.tenantId, { activityId: a.id, authorId: A.memberId, kind: 'text', body, sourceSessionId: null, sourceSeq: null })) as { id: string };
    const raw = (await owner.withOwner((tx) => tx.query<{ body_enc: Buffer }>('select body_enc from activity_messages where id = $1', [m1.id]))).rows[0]!.body_enc;
    expect(raw.includes(Buffer.from('合成讨论'))).toBe(false);
    expect((await store.messages(A.tenantId, a.id, 0, 50, A.memberId)).map((x) => x.body)).toEqual([body]);
    // The ciphertext under another message id (row key) or tenant does not open.
    await expect(crypto.open(A.tenantId, ACTIVITY_MESSAGE_BODY, rowKeys.id(randomUUID()), null, raw)).rejects.toMatchObject({ publicCode: 'crypto-integrity' });
    await expect(crypto.open(B.tenantId, ACTIVITY_MESSAGE_BODY, rowKeys.id(m1.id), null, raw)).rejects.toThrow();
  });

  it('REQ-TEN-001 应用角色不能改或删消息，活动只能改状态与汇总会话', async () => {
    const a = await newActivity(A, [{ memberId: A.memberId, role: 'lead' }]);
    await store.insertMessage(A.tenantId, { activityId: a.id, authorId: A.memberId, kind: 'text', body: '合成', sourceSessionId: null, sourceSeq: null });
    await expect(asTenant(A, (tx) => tx.query('update activity_messages set kind = kind'))).rejects.toThrow(/permission denied/);
    await expect(asTenant(A, (tx) => tx.query('delete from activity_messages'))).rejects.toThrow(/permission denied/);
    await expect(asTenant(A, (tx) => tx.query('update space_activities set title = title'))).rejects.toThrow(/permission denied/);
    await expect(asTenant(A, (tx) => tx.query('update activity_members set role = role'))).rejects.toThrow(/permission denied/);
  });

  it('REQ-TEN-001 兜底：不是空间成员不能入活动；不是活动成员或活动已结束不能发言；一份汇总只发回一次', async () => {
    // The auditor of A is not a member of A's space.
    await expect(newActivity(A, [{ memberId: A.memberId, role: 'lead' }, { memberId: A.auditorId, role: 'member' }])).rejects.toThrow(/belong to the activity's space/);
    const a = await newActivity(A, [{ memberId: A.memberId, role: 'lead' }]);
    await expect(store.insertMessage(A.tenantId, { activityId: a.id, authorId: nurseA, kind: 'text', body: '越权', sourceSessionId: null, sourceSeq: null })).rejects.toThrow(/member of an open activity/);
    expect(await store.addMembers(A.tenantId, a.id, [nurseA, nurseA], A.memberId)).toBe(1);
    await store.insertMessage(A.tenantId, { activityId: a.id, authorId: nurseA, kind: 'text', body: '合成', sourceSessionId: null, sourceSeq: null });
    const sid = randomUUID();
    expect(await store.insertMessage(A.tenantId, { activityId: a.id, authorId: A.memberId, kind: 'summary', body: '合成纪要', sourceSessionId: sid, sourceSeq: 2 })).not.toBe('duplicate');
    expect(await store.insertMessage(A.tenantId, { activityId: a.id, authorId: A.memberId, kind: 'summary', body: '合成纪要', sourceSessionId: sid, sourceSeq: 2 })).toBe('duplicate');
    await expect(store.insertMessage(A.tenantId, { activityId: a.id, authorId: A.memberId, kind: 'text', body: '带来源', sourceSessionId: sid, sourceSeq: 2 })).rejects.toThrow(/check/);
    expect((await store.close(A.tenantId, a.id))?.status).toBe('closed');
    expect(await store.close(A.tenantId, a.id)).toBeUndefined();
    await expect(store.insertMessage(A.tenantId, { activityId: a.id, authorId: A.memberId, kind: 'text', body: '晚了', sourceSessionId: null, sourceSeq: null })).rejects.toThrow(/member of an open activity/);
  });

  it('REQ-TEN-001 汇总会话：他租户查不到；数据面只能读两列，据此拒绝工具调用', async () => {
    const a = await newActivity(A, [{ memberId: A.memberId, role: 'lead' }]);
    const sid = randomUUID();
    await store.addSummarySession(A.tenantId, { sessionId: sid, activityId: a.id, requestedBy: A.memberId, promptNonce: 'n_abcdefghijkl' });
    expect(await store.isSummarySession(A.tenantId, sid)).toBe(true);
    expect(await store.isSummarySession(B.tenantId, sid)).toBe(false);
    expect((await store.summarySession(A.tenantId, sid))?.activityId).toBe(a.id);
    const dataPlane = new Database(localDbConfig('guling_dataplane'));
    try {
      const lookup = new PgToolFreeSessions(dataPlane);
      expect(await lookup.isToolFree(A.tenantId, sid)).toBe(true);
      expect(await lookup.isToolFree(B.tenantId, sid)).toBe(false);
      expect(await lookup.isToolFree(A.tenantId, randomUUID())).toBe(false);
      await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query('select prompt_nonce from activity_summary_sessions'))).rejects.toThrow(/permission denied/);
      await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query('select 1 from activity_messages'))).rejects.toThrow(/permission denied/);
    } finally {
      await dataPlane.close();
    }
    await expect(asTenant(A, (tx) => tx.query('delete from activity_summary_sessions'))).rejects.toThrow(/permission denied/);
  });

  it('REQ-TEN-001 列表只含本人参加的活动；收藏只对本人，收藏列表只含仍是成员的活动', async () => {
    const a = await newActivity(A, [{ memberId: A.memberId, role: 'lead' }]);
    const m = (await store.insertMessage(A.tenantId, { activityId: a.id, authorId: A.memberId, kind: 'text', body: '合成结论', sourceSessionId: null, sourceSeq: null })) as { id: string };
    expect((await store.listForMember(A.tenantId, A.spaceId, nurseA)).map((x) => x.id)).not.toContain(a.id);
    await store.setFavorite(A.tenantId, A.memberId, a.id, null, true);
    await store.setFavorite(A.tenantId, A.memberId, a.id, m.id, true);
    await store.setFavorite(A.tenantId, A.memberId, a.id, m.id, true);
    expect((await store.listForMember(A.tenantId, A.spaceId, A.memberId)).find((x) => x.id === a.id)).toMatchObject({ favorite: true, myRole: 'lead', memberCount: 1 });
    expect((await store.favoriteMessages(A.tenantId, A.memberId, A.spaceId)).map((x) => x.body)).toContain('合成结论');
    expect(await store.favoriteMessages(A.tenantId, nurseA, A.spaceId)).toEqual([]);
    await store.setFavorite(A.tenantId, A.memberId, a.id, m.id, false);
    expect((await store.favoriteMessages(A.tenantId, A.memberId, A.spaceId)).map((x) => x.id)).not.toContain(m.id);
    const people = await store.spacePeople(A.tenantId, A.spaceId);
    expect(people.map((x) => x.memberId).toSorted()).toEqual([A.memberId, nurseA].toSorted());
  });
});
