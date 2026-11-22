// Spec 017 AC11–AC16 (REQ-TEN-007, NFR-SEC-001, REQ-AUD-001) against the compose PostgreSQL: break-glass access end to
// end (server → data plane PEP → recording connector), database time, trigger, conditional review, report.
import { localDbConfig } from '@guling/db/local';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '@guling/crypto';
import { Database, PgAuditSink, PgBreakGlassStore, PgToolContextSource } from '@guling/db';
import { accessStack, type AccessStack } from './access-stack.ts';

// auth_tool_context belongs to the data plane's role (spec 019).
const dataPlaneDb = new Database(localDbConfig('guling_dataplane'));

let s: AccessStack;
const REASON = '急诊抢救需要查看本科室全部患者，合成理由';
beforeAll(async () => {
  s = await accessStack('bg');
});
afterAll(async () => {
  await dataPlaneDb.close();
  await s?.close();
});

const start = (cookie: string, sessionId: string, minutes = 30) => s.req('POST', `/api/sessions/${sessionId}/break-glass`, cookie, { reason: REASON, minutes });
const rows = async (cookie: string, sessionId: string) => JSON.parse((await s.call(cookie, sessionId, 'rec_rows'))!) as { scope: string; rows: number };
const record = async (id: string) =>
  (await s.owner.withOwner((tx) => tx.query<{ ended_at: Date | null; end_reason: string | null; cap_set_by_self: boolean; review_status: string }>('select ended_at, end_reason, cap_set_by_self, review_status from break_glass where id = $1', [id]))).rows[0]!;
/** Moves a record back in time by `minutes` (as the table owner), keeping expires_at = started_at + minutes. */
const age = (id: string, minutes: number) => s.owner.withOwner((tx) => tx.query('update break_glass set started_at = started_at - make_interval(mins => $2), expires_at = expires_at - make_interval(mins => $2) where id = $1', [id, minutes]));

describe('REQ-TEN-007 紧急访问提升什么、不提升什么（规格 017 AC12/AC13/AC15）', () => {
  it('REQ-TEN-007 reads go from own to space; L3, allowlist and writes are unchanged; other sessions and executors unaffected', async () => {
    const s1 = await s.session(s.cookies.x!, s.A);
    const s2 = await s.session(s.cookies.x!, s.A);
    expect(await rows(s.cookies.x!, s1.id)).toMatchObject({ scope: 'own', rows: 4 });
    const started = await start(s.cookies.x!, s1.id);
    expect(started.statusCode, started.body).toBe(201);
    const bg = started.json() as { id: string; sessionId: string; expiresAt: string };
    expect(bg.sessionId).toBe(s1.id);
    const dto = (await s.req('GET', `/api/sessions/${s1.id}`, s.cookies.x!)).json();
    expect(dto).toMatchObject({ breakGlass: { id: bg.id, expiresAt: bg.expiresAt }, breakGlassUsed: true });
    expect((await s.eventsOf(s1.id)).find((e) => e.type === 'break-glass.started')).toMatchObject({ breakGlassId: bg.id, expiresAt: bg.expiresAt });
    expect((await s.audits('break-glass.started')).at(-1)).toMatchObject({ actor: s.ids.x, target: s1.id, after: { breakGlassId: bg.id, minutes: 30, spaceId: s.A } });
    expect(JSON.stringify(await s.audits('break-glass.started'))).not.toContain(REASON);

    expect(await rows(s.cookies.x!, s1.id)).toMatchObject({ scope: 'space', rows: 12 });
    expect((await s.toolAudits(s1.id)).at(-1)).toMatchObject({ tool: 'rec_rows', decision: 'allow', scope: 'space', policy: 3, breakGlassId: bg.id });
    await expect.poll(async () => (await s.eventsOf(s1.id)).filter((e) => e.type === 'pep.decision').at(-1)).toMatchObject({ tool: 'rec_rows', breakGlass: true });
    // Levels are not raised: L3 still redacted.
    expect(JSON.parse((await s.call(s.cookies.x!, s1.id, 'rec_l3'))!)).toEqual({ ward: 'C3', secret: '[已裁剪：L3]' });
    // Writes are never raised: the to-do and its execution stay at the default scope.
    expect(await s.call(s.cookies.x!, s1.id, 'rec_note_save', { text: '合成备注' })).toContain('已提交审批');
    const todo = (await s.toolAudits(s1.id)).at(-1)!;
    expect(todo).toMatchObject({ decision: 'needs_approval', scope: 'own' });
    expect(todo).not.toHaveProperty('breakGlassId');
    const decided = await s.req('POST', `/api/approvals/${todo.approvalId}/decision`, s.cookies.x!, { action: 'approve' });
    expect(decided.statusCode, decided.body).toBe(200);
    await expect.poll(() => s.seen.filter((c) => c.tool === 'note_save').length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(s.seen.filter((c) => c.tool === 'note_save').at(-1)!.context.scope).toBe('own');
    await expect.poll(async () => (await s.audits('tool.write-executed')).filter((a) => a.target === todo.approvalId).length, { timeout: 10_000 }).toBe(1);
    for (const type of ['tool.write-started', 'tool.write-executed']) {
      const a = (await s.audits(type)).find((x) => x.target === todo.approvalId)!;
      expect(a.after).toMatchObject({ scope: 'own', policy: 3 });
      expect(a.after).not.toHaveProperty('breakGlassId');
    }
    // Same member, other session: not raised. Executor credential of this session: not raised (database join).
    expect(await rows(s.cookies.x!, s2.id)).toMatchObject({ scope: 'own' });
    // Spec 024 (migration 0039): an executor runs only on an executor-pool instance, as a child session with a running
    // executor_tasks row; its credential's context never carries the parent's break-glass record.
    const pool = `bgx-${crypto.randomUUID().slice(0, 12)}`;
    const childId = crypto.randomUUID();
    await s.owner.withOwner(async (tx) => {
      await tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, executor_routing, status) values ($1, $2, 'ek', 'v', 'd', 'http://exec', 'executor', 'per-session', 'ready')", [pool, s.tenantId]);
      await tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status, parent_session_id) values ($1, $2, $3, $4, $5, 'clinical', 'active', $6)", [childId, s.tenantId, s.A, s.ids.x, pool, s1.id]);
      await tx.query("insert into executor_tasks (id, tenant_id, parent_session_id, child_session_id, number, member_id, space_id, routing, model, in_domain_at_start, parent_route_in_domain_at_start, status) values ($1, $2, $3, $4, 1, $5, $6, 'per-session', 'guling-default', true, true, 'running')", [crypto.randomUUID(), s.tenantId, s1.id, childId, s.ids.x, s.A]);
    });
    const executor = await s.deps.credentials.issue({ tenantId: s.tenantId, memberId: s.ids.x!, spaceId: s.A, sessionId: childId, instanceId: pool, parentSessionId: s1.id });
    const executorCtx = await new PgToolContextSource(dataPlaneDb).lookup(sha256Hex(executor));
    expect(executorCtx).toMatchObject({ breakGlassId: null, instanceClass: 'executor' });
    expect(executorCtx!.executor).not.toBeNull();
    const own = await s.deps.credentials.issue({ tenantId: s.tenantId, memberId: s.ids.x!, spaceId: s.A, sessionId: s1.id, instanceId: s1.instanceId, parentSessionId: null });
    expect((await new PgToolContextSource(dataPlaneDb).lookup(sha256Hex(own)))!).toMatchObject({ breakGlassId: bg.id, breakGlassMinutes: 30, regularMember: true, grantId: null });

    // AC14: expiry by database time restores own on the next call, without any sweep.
    await age(bg.id, 31);
    expect(await rows(s.cookies.x!, s1.id)).toMatchObject({ scope: 'own' });
    expect((await s.req('GET', `/api/sessions/${s1.id}`, s.cookies.x!)).json()).toMatchObject({ breakGlass: null, breakGlassUsed: true });
    await s.deps.access.breakGlass.sweep();
    expect(await record(bg.id)).toMatchObject({ end_reason: 'expired' });
    await expect.poll(async () => (await s.eventsOf(s1.id)).find((e) => e.type === 'break-glass.ended')).toMatchObject({ breakGlassId: bg.id, reason: 'expired' });
    expect((await s.audits('break-glass.ended')).at(-1)).toMatchObject({ actor: 'system', target: s1.id, after: { breakGlassId: bg.id, reason: 'expired' } });

    // The user ends it (idempotent); closing the session ends it (session-closed).
    const again = (await start(s.cookies.x!, s1.id)).json();
    expect((await s.req('DELETE', `/api/sessions/${s1.id}/break-glass`, s.cookies.x!)).statusCode).toBe(204);
    expect((await s.req('DELETE', `/api/sessions/${s1.id}/break-glass`, s.cookies.x!)).statusCode).toBe(204);
    expect(await record(again.id)).toMatchObject({ end_reason: 'user' });
    const third = (await start(s.cookies.x!, s2.id)).json();
    expect((await s.req('DELETE', `/api/sessions/${s2.id}`, s.cookies.x!)).statusCode).toBe(204);
    expect(await record(third.id)).toMatchObject({ end_reason: 'session-closed' });
    expect((await s.eventsOf(s2.id)).map((e) => e.type).slice(-2)).toEqual(['break-glass.ended', 'session.closed']);
    // Fourth start within 24 hours: 429 and a limit-hit audit.
    const limited = await start(s.cookies.x!, s1.id);
    expect([limited.statusCode, limited.json().code]).toEqual([429, 'break-glass-rate-limited']);
    expect((await s.audits('break-glass.limit-hit')).at(-1)).toMatchObject({ actor: s.ids.x, target: s1.id, after: { spaceId: s.A } });
    await s.req('DELETE', `/api/sessions/${s1.id}`, s.cookies.x!);
  });

  it('REQ-TEN-007 a lowered cap restores own on the next call and the sweep ends it (cap-lowered); cap 0 → disabled; cap_set_by_self', async () => {
    const session = await s.session(s.cookies.oa!, s.A);
    const first = (await start(s.cookies.oa!, session.id, 60)).json();
    expect(await record(first.id)).toMatchObject({ cap_set_by_self: false }); // the cap was set by the tenant admin
    await age(first.id, 20);
    expect((await s.setConfig(s.A, { breakGlassMaxMinutes: 10 }, s.cookies.oa!)).statusCode).toBe(200);
    expect(await rows(s.cookies.oa!, session.id)).toMatchObject({ scope: 'own' });
    await s.deps.access.breakGlass.sweep();
    expect(await record(first.id)).toMatchObject({ end_reason: 'cap-lowered' });
    expect((await s.setConfig(s.A, { breakGlassMaxMinutes: 60 }, s.cookies.oa!)).statusCode).toBe(200);
    const second = (await start(s.cookies.oa!, session.id, 30)).json();
    expect(await record(second.id)).toMatchObject({ cap_set_by_self: true }); // oa changed the cap within 24 hours
    expect(await rows(s.cookies.oa!, session.id)).toMatchObject({ scope: 'space' });
    expect((await s.setConfig(s.A, { breakGlassMaxMinutes: 0 }, s.cookies.oa!)).statusCode).toBe(200);
    expect(await rows(s.cookies.oa!, session.id)).toMatchObject({ scope: 'own' });
    await s.deps.access.breakGlass.sweep();
    expect(await record(second.id)).toMatchObject({ end_reason: 'disabled' });
    expect((await s.setConfig(s.A, { breakGlassMaxMinutes: 60 })).statusCode).toBe(200);
    await s.req('DELETE', `/api/sessions/${session.id}`, s.cookies.oa!);
  });

  it('REQ-TEN-007 ending still takes effect when its audit fails (alert)', async () => {
    const session = await s.session(s.cookies.y!, s.A);
    const bg = (await start(s.cookies.y!, session.id)).json();
    s.failAudit.add('break-glass.ended');
    try {
      expect((await s.req('DELETE', `/api/sessions/${session.id}/break-glass`, s.cookies.y!)).statusCode).toBe(204);
    } finally {
      s.failAudit.delete('break-glass.ended');
    }
    expect(await record(bg.id)).toMatchObject({ end_reason: 'user' });
    expect(s.logs.some((l) => l.includes('audit.write-failed') && l.includes('break-glass.ended'))).toBe(true);
    await s.req('DELETE', `/api/sessions/${session.id}`, s.cookies.y!);
  });

  it('REQ-TEN-007 concurrent starts by one member stay within the daily limit (row lock)', async () => {
    const member = s.cookies.ob!; // owner of B, regular member of B
    await s.setConfig(s.B, { breakGlassMaxMinutes: 30 });
    const sessions = await Promise.all(Array.from({ length: 5 }, () => s.session(member, s.B)));
    const results = await Promise.all(sessions.map((x) => start(member, x.id, 5)));
    expect(results.filter((r) => r.statusCode === 201).length).toBe(3);
    expect(results.filter((r) => r.statusCode !== 201).every((r) => r.statusCode === 429)).toBe(true);
    for (const x of sessions) await s.req('DELETE', `/api/sessions/${x.id}`, member);
    await s.setConfig(s.B, { breakGlassMaxMinutes: 0 });
  });

  it('REQ-TEN-007 the database refuses a break-glass record started by an auditor (trigger), bypassing the application', async () => {
    const insert = s.db.withTenant(s.tenantId, (tx) =>
      tx.query("insert into break_glass (id, tenant_id, session_id, space_id, member_id, reason_enc, minutes, expires_at) values (gen_random_uuid(), $1, gen_random_uuid(), $2, $3, decode(repeat('01', 40), 'hex'), 5, now() + interval '5 minutes')", [s.tenantId, s.A, s.ids.aud]),
    );
    await expect(insert).rejects.toMatchObject({ message: expect.stringContaining('auditor') });
  });
});

describe('REQ-TEN-007 事后审查与报表（规格 017 AC16）', () => {
  it('REQ-TEN-007 review SQL re-checks the reviewer; self-review refused by a constraint; report filtered by role; whole-session audit', async () => {
    const session = await s.session(s.cookies.y!, s.A);
    const bg = (await start(s.cookies.y!, session.id)).json();
    await rows(s.cookies.y!, session.id);
    const early = await s.req('POST', `/api/break-glass/${bg.id}/review`, s.cookies.aud!, { outcome: 'appropriate' });
    expect(early.statusCode).toBe(409); // still in progress
    await s.req('DELETE', `/api/sessions/${session.id}/break-glass`, s.cookies.y!);
    const store = new PgBreakGlassStore(s.db, s.columns);
    expect(await store.review(s.tenantId, bg.id, s.ids.x!, 'appropriate', null)).toBe(false); // not an auditor
    expect(await store.review(s.tenantId, bg.id, s.ids.y!, 'appropriate', null)).toBe(false); // the initiator
    // An auditor who owns the record's space (security review L2): refused by the statement itself.
    await s.owner.withOwner((tx) => tx.query("insert into space_members (tenant_id, space_id, member_id, roles) values ($1, $2, $3, '{space_owner}')", [s.tenantId, s.A, s.ids.aud]));
    try {
      expect(await store.review(s.tenantId, bg.id, s.ids.aud!, 'appropriate', null)).toBe(false);
      const ownerAuditor = await s.login('aud');
      expect((await s.req('POST', `/api/break-glass/${bg.id}/review`, ownerAuditor, { outcome: 'appropriate' })).statusCode).toBe(403);
    } finally {
      await s.owner.withOwner((tx) => tx.query('delete from space_members where space_id = $1 and member_id = $2', [s.A, s.ids.aud]));
    }
    await expect(s.owner.withOwner((tx) => tx.query("update break_glass set review_status = 'appropriate', reviewed_by = member_id, reviewed_at = now() where id = $1", [bg.id]))).rejects.toMatchObject({ code: '23514' });
    expect((await s.req('PUT', `/api/admin/members/${s.ids.aud2}/status`, s.cookies.admin!, { status: 'disabled' })).statusCode).toBe(200);
    expect(await store.review(s.tenantId, bg.id, s.ids.aud2!, 'appropriate', null)).toBe(false); // disabled auditor
    for (const cookie of [s.cookies.oa!, s.cookies.y!, s.cookies.admin!]) expect((await s.req('POST', `/api/break-glass/${bg.id}/review`, cookie, { outcome: 'appropriate' })).statusCode).toBe(403);

    // Report: the auditor sees reasons; the owner of A only metadata; the owner of B nothing of A; members 403.
    const forAuditor = (await s.req('GET', '/api/break-glass?review=pending', s.cookies.aud!)).json() as { id: string; reason: string | null; overdue: boolean; recentCount: number }[];
    expect(forAuditor.find((r) => r.id === bg.id)).toMatchObject({ reason: REASON, overdue: true, recentCount: 2 }) // y's second start in 24 hours;
    const forOwner = (await s.req('GET', `/api/break-glass?review=all&spaceId=${s.A}`, s.cookies.oa!)).json() as { id: string; reason: string | null; reviewNote: string | null }[];
    expect(forOwner.find((r) => r.id === bg.id)).toMatchObject({ reason: null, reviewNote: null });
    expect((await s.req('GET', `/api/break-glass?spaceId=${s.A}`, s.cookies.ob!)).statusCode).toBe(403);
    expect(((await s.req('GET', '/api/break-glass?review=all', s.cookies.ob!)).json() as { spaceId: string }[]).every((r) => r.spaceId === s.B)).toBe(true);
    expect((await s.req('GET', '/api/break-glass', s.cookies.y!)).statusCode).toBe(403);
    expect((await s.req('GET', '/api/break-glass', s.cookies.otherX!)).statusCode).toBe(403);

    // Whole-session audit for the review (auditors only).
    const trail = (await s.req('GET', `/api/break-glass/${bg.id}/audit`, s.cookies.aud!)).json() as { type: string; target: string }[];
    expect(trail.some((e) => e.type === 'tool.called' && e.target === session.id)).toBe(true);
    expect((await s.req('GET', `/api/break-glass/${bg.id}/audit`, s.cookies.oa!)).statusCode).toBe(403);
    expect((await s.req('GET', `/api/break-glass/${crypto.randomUUID()}/audit`, s.cookies.aud!)).statusCode).toBe(404);
    const leaked = await s.req('POST', `/api/break-glass/${bg.id}/review`, s.cookies.aud!, { outcome: 'appropriate', note: '电话 13800000000 合成' });
    expect([leaked.statusCode, leaked.json().code]).toEqual([400, 'reason-has-identifier']);
    expect(leaked.body).not.toContain('13800000000');
    const reviewed = await s.req('POST', `/api/break-glass/${bg.id}/review`, s.cookies.aud!, { outcome: 'appropriate', note: '与抢救记录一致，合成说明' });
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    expect(reviewed.json()).toMatchObject({ reviewStatus: 'appropriate', reviewedBy: s.ids.aud, overdue: false, reviewerRecentAuditor: true, reviewNote: '与抢救记录一致，合成说明' });
    expect(reviewed.json().reviewerAuditorSince).not.toBeNull();
    expect((await s.req('POST', `/api/break-glass/${bg.id}/review`, s.cookies.aud!, { outcome: 'appropriate' })).statusCode).toBe(409);
    expect((await s.audits('break-glass.reviewed')).at(-1)).toEqual({ actor: s.ids.aud, target: bg.id, after: { breakGlassId: bg.id, outcome: 'appropriate' } });
    // Reasons and notes never reach the audit chain or the logs.
    const chain = JSON.stringify(await s.owner.withOwner((tx) => tx.query('select payload from audit_events where tenant_id = $1', [s.tenantId])).then((r) => r.rows));
    expect(chain).not.toContain(REASON);
    expect(chain).not.toContain('合成说明');
    expect(s.logs.join('\n')).not.toContain(REASON);
    // Other tenants see nothing.
    expect((await s.db.withTenant(s.otherTenantId, (tx) => tx.query('select 1 from break_glass where id = $1', [bg.id]))).rows).toEqual([]);
    await s.req('DELETE', `/api/sessions/${session.id}`, s.cookies.y!);
  });
});

describe('REQ-TEN-007 显示审计进入紧急访问审查（规格 023 AC5）', () => {
  it('REQ-TEN-007 getBreakGlassAudit 包含 handle.revealed', async () => {
    const session = await s.session(s.cookies.x!, s.A);
    const started = await start(s.cookies.x!, session.id);
    expect(started.statusCode, started.body).toBe(201);
    const bg = started.json() as { id: string };
    // As the data plane writes it (its own role, the tenant's chain).
    await new PgAuditSink(dataPlaneDb).record({ type: 'handle.revealed', tenantId: s.tenantId, actor: s.ids.x!, target: session.id, after: { path: 'session', purpose: 'clinical', policy: 2, scope: 'space', breakGlassId: bg.id, revealed: [`h_${'a'.repeat(20)}`], withheld: [] } });
    const trail = (await s.req('GET', `/api/break-glass/${bg.id}/audit`, s.cookies.aud!)).json() as { type: string; target: string }[];
    expect(trail.some((e) => e.type === 'handle.revealed' && e.target === session.id)).toBe(true);
    await s.req('DELETE', `/api/sessions/${session.id}/break-glass`, s.cookies.x!);
    await s.req('DELETE', `/api/sessions/${session.id}`, s.cookies.x!);
  });
});
