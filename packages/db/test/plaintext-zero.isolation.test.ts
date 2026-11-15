// Spec 020 AC17 (REQ-OPS-004), read as the database owner after migration 0020: no R12 plaintext column exists, a
// synthetic sentinel written through the repositories appears in no ciphertext column and nowhere in pg_stats, and
// reads back as the original through the repositories.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { envelopeMode, migrate, PgApprovalStore, PgBreakGlassStore, PgEventStore, PgSessionStore, PgSpaceGrantStore, PgToolWriteStore, Database } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { closeShared, seedTenant, sharedCrypto, type Seed } from './envelope-fixtures.ts';

const owner = new Database(localDbConfig());
let A: Seed;
beforeAll(async () => {
  await migrate(owner);
  A = await seedTenant(owner, 'pz');
});
afterAll(async () => {
  await closeShared();
  await owner.close();
});

describe('REQ-OPS-004 明文为零（规格 020 AC17）', () => {
  it('after 0020: no plaintext column; the sentinel is in no ciphertext column and not in pg_stats; it reads back', async () => {
    expect(await envelopeMode(owner)).toBe('sealed');
    const plain = (await owner.withOwner((tx) => tx.query("select attrelid::regclass::text || '.' || attname as c from pg_attribute where attnum > 0 and not attisdropped and (attrelid::regclass::text, attname) in (('sessions', 'title'), ('session_events', 'payload'), ('approvals', 'title'), ('approvals', 'question'), ('approvals', 'options'), ('approvals', 'answer'), ('tool_writes', 'args'), ('tool_writes', 'result'), ('space_grants', 'reason'), ('break_glass', 'reason'), ('break_glass', 'review_note'), ('entity_handles', 'sealed'))"))).rows;
    expect(plain).toEqual([]);
    const sentinel = `SENTINEL-${randomBytes(12).toString('hex')}`;
    const { app, app_cc, dataPlane } = sharedCrypto();
    const sid = randomUUID();
    const sessions = new PgSessionStore(app, app_cc);
    await sessions.insert({ id: sid, tenantId: A.tenantId, spaceId: A.spaceId, memberId: A.memberId, instanceId: A.instanceId, purpose: 'clinical', preset: null });
    await app.withTenant(A.tenantId, (tx) => tx.query("update sessions set status = 'active' where id = $1", [sid]));
    await sessions.setTitle(A.tenantId, sid, sentinel);
    await new PgEventStore(app, app_cc).append(A.tenantId, sid, 'user.message', { text: sentinel });
    const ap = randomUUID();
    const approvals = new PgApprovalStore(app, app_cc);
    await approvals.insert({ id: ap, tenantId: A.tenantId, sessionId: sid, spaceId: A.spaceId, memberId: A.memberId, kind: 'write', title: sentinel.slice(0, 40), question: sentinel, options: [sentinel.slice(0, 100)], expiresAt: new Date(Date.now() + 3_600_000) }, 10);
    await new PgToolWriteStore(app, app_cc).insert(A.tenantId, ap, { connector: 'his', tool: 'note_add', args: { text: sentinel } });
    await approvals.resolve(A.tenantId, ap, 'answered', A.memberId, sentinel);
    const grant = await new PgSpaceGrantStore(app, app_cc).insert(A.tenantId, { spaceId: A.spaceId, memberId: A.auditorId, reason: `合成理由 ${sentinel}`, durationMinutes: 60 });
    const bg = await new PgBreakGlassStore(app, app_cc).insert(A.tenantId, { sessionId: sid, spaceId: A.spaceId, memberId: A.memberId, reason: `合成紧急访问理由 ${sentinel}`, minutes: 10, capSetBySelf: false });
    void dataPlane;
    await owner.withOwner((tx) => tx.query('analyze sessions, session_events, approvals, tool_writes, space_grants, break_glass'));
    // Byte search over every ciphertext column (as text and as bytes) and the planner statistics.
    const hex = Buffer.from(sentinel).toString('hex');
    const hits = (
      await owner.withOwner((tx) =>
        tx.query<{ n: string }>(
          `select (select count(*) from sessions where position(decode($1, 'hex') in title_enc) > 0)
                + (select count(*) from session_events where position(decode($1, 'hex') in payload_enc) > 0)
                + (select count(*) from approvals where position(decode($1, 'hex') in coalesce(title_enc, '') || coalesce(question_enc, '') || coalesce(options_enc, '') || coalesce(answer_enc, '')) > 0)
                + (select count(*) from tool_writes where position(decode($1, 'hex') in coalesce(args_enc, '') || coalesce(result_enc, '')) > 0)
                + (select count(*) from space_grants where position(decode($1, 'hex') in reason_enc) > 0)
                + (select count(*) from break_glass where position(decode($1, 'hex') in coalesce(reason_enc, '') || coalesce(review_note_enc, '')) > 0) as n`,
          [hex],
        ),
      )
    ).rows[0]!.n;
    expect(Number(hits)).toBe(0);
    const stats = (await owner.withOwner((tx) => tx.query("select count(*)::int as n from pg_stats where schemaname = 'public' and (most_common_vals::text like $1 or histogram_bounds::text like $1)", [`%${sentinel}%`]))).rows[0]!.n;
    expect(stats).toBe(0);
    // Read back through the repositories.
    expect((await sessions.get(A.tenantId, sid))!.title).toBe(sentinel);
    expect((await approvals.get(A.tenantId, ap))).toMatchObject({ question: sentinel, answer: sentinel });
    expect((await new PgToolWriteStore(app, app_cc).get(A.tenantId, ap))!.args).toEqual({ text: sentinel });
    expect(grant !== 'exists' && grant.reason).toContain(sentinel);
    expect((await new PgBreakGlassStore(app, app_cc).get(A.tenantId, bg.id))!.reason).toContain(sentinel);
  });
});
