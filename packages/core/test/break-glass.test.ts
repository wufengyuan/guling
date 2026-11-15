// Spec 017 AC11–AC16 (REQ-TEN-007, REQ-APR-001, REQ-AUD-001): break-glass access against an in-memory store that mimics
// the conditional SQL (real statements: apps/server/test/break-glass.isolation.test.ts).
import { describe, expect, it } from 'vitest';
import {
  BreakGlassService,
  DomainError,
  type AuditEvent,
  type BreakGlassEndReason,
  type BreakGlassRecord,
  type BreakGlassReportRow,
  type BreakGlassStore,
  type Principal,
  type ReviewOutcome,
  type SessionRecord,
} from '../src/index.ts';

const T = '11111111-1111-4111-8111-111111111111';
const S = '33333333-3333-4333-8333-333333333333';
const DOC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AUD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SESSION = '55555555-5555-4555-8555-555555555555';
const OTHER_SESSION = '66666666-6666-4666-8666-666666666666';
const REASON = '急诊抢救需要查看本病区全部患者，合成理由';

const principal = (memberId: string, o: { spaces?: Record<string, string[]>; tenantRoles?: string[]; grants?: string[] } = {}): Principal => {
  const spaces = o.spaces ?? {};
  return {
    tenantId: T,
    memberId,
    platformAdmin: false,
    tenantRoles: o.tenantRoles ?? [],
    spaceRoles: new Map(Object.entries(spaces)),
    memberships: new Set(Object.keys(spaces).filter((s) => !(o.grants ?? []).includes(s))),
    spaceGrants: new Map((o.grants ?? []).map((s) => [s, { grantId: 'g-1', expiresAt: new Date(Date.now() + 3600_000) }])),
  };
};
const doctor = principal(DOC, { spaces: { [S]: ['doctor'] } });
const auditor = principal(AUD, { tenantRoles: ['auditor'] });
const owner = principal(OWNER, { spaces: { [S]: ['space_owner'] } });

class MemoryBreakGlass implements BreakGlassStore {
  rows = new Map<string, BreakGlassRecord>();
  now = Date.now();
  membership = true;
  capSelf = false;
  auditorIds = new Set([AUD]);
  private open(r: BreakGlassRecord) {
    return r.endedAt === null;
  }
  async lockMembership() {
    return this.membership;
  }
  async endStale(_t: string, sessionId: string, cap: number) {
    const out: { id: string; reason: BreakGlassEndReason }[] = [];
    for (const r of this.rows.values()) {
      if (r.sessionId !== sessionId || !this.open(r)) continue;
      const elapsed = (this.now - r.startedAt.getTime()) / 1000;
      const reason: BreakGlassEndReason | undefined = r.expiresAt.getTime() <= this.now ? 'expired' : cap === 0 ? 'disabled' : elapsed >= 60 * cap ? 'cap-lowered' : undefined;
      if (reason) {
        Object.assign(r, { endedAt: new Date(this.now), endReason: reason });
        out.push({ id: r.id, reason });
      }
    }
    return out;
  }
  async countRecent(_t: string, memberId: string, spaceId: string) {
    return [...this.rows.values()].filter((r) => r.memberId === memberId && r.spaceId === spaceId && r.startedAt.getTime() > this.now - 24 * 3600_000).length;
  }
  async capSetBySelf() {
    return this.capSelf;
  }
  async insert(tenantId: string, r: { sessionId: string; spaceId: string; memberId: string; reason: string; minutes: number; capSetBySelf: boolean }) {
    if ([...this.rows.values()].some((x) => x.sessionId === r.sessionId && this.open(x))) throw Object.assign(new Error('dup'), { code: '23505' });
    const id = crypto.randomUUID();
    const rec: BreakGlassRecord = { id, tenantId, ...r, startedAt: new Date(this.now), expiresAt: new Date(this.now + r.minutes * 60_000), endedAt: null, endReason: null, reviewStatus: 'pending', reviewedBy: null, reviewedAt: null, reviewNote: null, active: true };
    this.rows.set(id, rec);
    return { id, expiresAt: rec.expiresAt };
  }
  async activeFor(_t: string, sessionId: string) {
    const r = [...this.rows.values()].find((x) => x.sessionId === sessionId && this.open(x) && x.expiresAt.getTime() > this.now);
    return r && { id: r.id, minutes: r.minutes, elapsedSeconds: (this.now - r.startedAt.getTime()) / 1000 };
  }
  async endForSession(_t: string, sessionId: string, reason: BreakGlassEndReason) {
    const r = [...this.rows.values()].find((x) => x.sessionId === sessionId && this.open(x));
    if (r === undefined) return undefined;
    const stored: BreakGlassEndReason = r.expiresAt.getTime() <= this.now ? 'expired' : reason;
    Object.assign(r, { endedAt: new Date(this.now), endReason: stored });
    return { id: r.id, reason: stored };
  }
  async endIfDue(_t: string, id: string) {
    const r = this.rows.get(id);
    if (r === undefined || !this.open(r) || r.expiresAt.getTime() > this.now) return undefined;
    Object.assign(r, { endedAt: new Date(this.now), endReason: 'expired' });
    return { sessionId: r.sessionId, reason: 'expired' as const };
  }
  async get(_t: string, id: string) {
    const r = this.rows.get(id);
    return r && { ...r, active: this.open(r) && r.expiresAt.getTime() > this.now };
  }
  private reportOf(r: BreakGlassRecord): BreakGlassReportRow {
    return { ...r, spaceName: '急诊', memberLogin: 'doc', memberDisplayName: '医生', overdue: r.endedAt !== null && r.reviewStatus === 'pending', reviewerAuditorSince: null, reviewerRecentAuditor: false, recentCount: 1, limitHits: 0 };
  }
  async list(_t: string, f: { review: 'pending' | 'all'; spaceIds: readonly string[] | 'all' }) {
    return [...this.rows.values()].filter((r) => (f.spaceIds === 'all' || f.spaceIds.includes(r.spaceId)) && (f.review === 'all' || r.reviewStatus === 'pending')).map((r) => this.reportOf(r));
  }
  async report(_t: string, id: string) {
    const r = this.rows.get(id);
    return r && this.reportOf(r);
  }
  async review(_t: string, id: string, reviewerId: string, outcome: ReviewOutcome, note: string | null) {
    const r = this.rows.get(id);
    if (r === undefined || r.reviewStatus !== 'pending' || r.endedAt === null || r.memberId === reviewerId || !this.auditorIds.has(reviewerId)) return false;
    Object.assign(r, { reviewStatus: outcome, reviewedBy: reviewerId, reviewedAt: new Date(this.now), reviewNote: note });
    return true;
  }
  async sessionAudit() {
    return [];
  }
}

function setup(o: { config?: Record<string, unknown>; purpose?: string; status?: string; owner?: string; auditors?: number; auditFails?: (e: AuditEvent) => boolean; eventFails?: boolean } = {}) {
  const store = new MemoryBreakGlass();
  const audits: AuditEvent[] = [];
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  const logs: Record<string, unknown>[] = [];
  const signals: string[] = [];
  const session = (id: string): SessionRecord => ({ id, tenantId: T, spaceId: S, memberId: o.owner ?? DOC, instanceId: 'i', kernelSessionId: 'k', purpose: (o.purpose ?? 'clinical') as never, preset: null, status: (o.status ?? 'active') as never, title: null, createdAt: new Date(), expiresAt: new Date(Date.now() + 3600_000) });
  const tx = {
    inTenant: async <R>(_t: string, fn: () => Promise<R>) => {
      const snapshot = new Map([...store.rows].map(([k, v]) => [k, { ...v }]));
      const eventCount = events.length;
      try {
        return await fn();
      } catch (error) {
        store.rows = snapshot;
        events.length = eventCount;
        throw error;
      }
    },
  };
  const svc = new BreakGlassService({
    store,
    sessions: { get: async (_t, id) => (id === SESSION || id === OTHER_SESSION ? session(id) : undefined) },
    events: {
      append: async (_t, _s, type, payload) => {
        if (o.eventFails) throw new Error('events down');
        events.push({ type, payload });
      },
    },
    tenancy: { assertCanEnterSpace: async (p) => {
      if (!p.spaceRoles.has(S)) throw new DomainError('forbidden', 'no');
      return undefined as never;
    } },
    configs: { read: async () => ({ raw: { defaultScope: 'own', breakGlassMaxMinutes: 60, ...o.config }, revision: 1 }) },
    auditors: { countActiveAuditors: async () => o.auditors ?? 1 },
    notifier: { reviewChanged: async () => void signals.push('review') },
    audit: {
      record: (e) => {
        if (o.auditFails?.(e)) throw new DomainError('unavailable', '审计暂不可用');
        audits.push(e);
      },
    },
    tx,
    log: (e) => void logs.push(e),
  });
  return { svc, store, audits, events, logs, signals };
}
const start = (s: ReturnType<typeof setup>, p = doctor, over: Partial<{ reason: string; minutes: number }> = {}, sessionId = SESSION) => s.svc.start(p, sessionId, { reason: REASON, minutes: 30, ...over });

describe('REQ-TEN-007 发起紧急访问（规格 017 AC11/AC12）', () => {
  it('REQ-TEN-007 starts: record, session event and audit (target = session id), no reason in the audit', async () => {
    const s = setup();
    const r = await start(s);
    expect(r.sessionId).toBe(SESSION);
    expect(r.expiresAt.getTime() - s.store.now).toBe(30 * 60_000);
    expect(s.events).toEqual([{ type: 'break-glass.started', payload: { breakGlassId: r.id, expiresAt: r.expiresAt.toISOString() } }]);
    expect(s.audits).toEqual([expect.objectContaining({ type: 'break-glass.started', actor: DOC, target: SESSION, after: { breakGlassId: r.id, spaceId: S, minutes: 30, expiresAt: r.expiresAt.toISOString() } })]);
    expect(JSON.stringify(s.audits)).not.toContain(REASON);
  });

  const refusals: [string, Parameters<typeof setup>[0], Principal, Partial<{ reason: string; minutes: number }>, number, string | undefined][] = [
    ['another member’s session', { owner: OWNER }, doctor, {}, 404, undefined],
    ['session not active', { status: 'interrupted' }, doctor, {}, 409, undefined],
    ['qc_audit purpose', { purpose: 'qc_audit' }, doctor, {}, 403, 'break-glass-purpose'],
    ['research purpose', { purpose: 'research' }, doctor, {}, 403, 'break-glass-purpose'],
    ['grant-only member', {}, principal(DOC, { spaces: { [S]: ['doctor'] }, grants: [S] }), {}, 403, 'break-glass-grant-only'],
    ['regular member with a valid grant', {}, { ...doctor, spaceGrants: new Map([[S, { grantId: 'g', expiresAt: new Date() }]]) }, {}, 403, 'break-glass-grant-only'],
    ['unknown membership', {}, { ...doctor, memberships: undefined }, {}, 403, 'break-glass-grant-only'],
    ['holder of the auditor role', {}, principal(DOC, { spaces: { [S]: ['doctor'] }, tenantRoles: ['auditor'] }), {}, 409, 'break-glass-auditor'],
    ['cap 0', { config: { breakGlassMaxMinutes: 0 } }, doctor, {}, 403, 'break-glass-disabled'],
    ['invalid cap counts as 0', { config: { breakGlassMaxMinutes: '60' } }, doctor, {}, 403, 'break-glass-disabled'],
    ['above the cap', {}, doctor, { minutes: 61 }, 400, undefined],
    ['zero minutes', {}, doctor, { minutes: 0 }, 400, undefined],
    ['defaultScope space', { config: { defaultScope: 'space' } }, doctor, {}, 409, 'break-glass-not-needed'],
    ['no other active auditor', { auditors: 0 }, doctor, {}, 409, 'no-auditor'],
    ['identifier in the reason', {}, doctor, { reason: '抢救 13800000000 的患者需要' }, 400, 'reason-has-identifier'],
    ['short reason', {}, doctor, { reason: '急' }, 400, undefined],
  ];
  for (const [label, o, p, over, status, code] of refusals) {
    it(`REQ-TEN-007 refused: ${label} (${status}${code ? ` ${code}` : ''})`, async () => {
      const s = setup(o);
      const error = await start(s, p, over).catch((e: unknown) => e as DomainError);
      expect(error).toMatchObject({ status, ...(code ? { publicCode: code } : {}) });
      expect(s.store.rows.size).toBe(0);
      expect(s.events).toEqual([]);
      if (code === 'reason-has-identifier') expect((error as DomainError).message).not.toContain('13800000000');
    });
  }

  it('REQ-TEN-007 already active → 409 break-glass-active; an expired record not yet swept is ended first (expired)', async () => {
    const s = setup();
    await start(s);
    await expect(start(s)).rejects.toMatchObject({ status: 409, publicCode: 'break-glass-active' });
    s.store.now += 31 * 60_000;
    await start(s);
    expect([...s.store.rows.values()].map((r) => r.endReason)).toEqual(['expired', null]);
    expect(s.audits.filter((a) => a.type === 'break-glass.ended').map((a) => (a.after as { reason: string }).reason)).toEqual(['expired']);
  });

  it('REQ-TEN-007 a record past the lowered cap is ended at start (cap-lowered)', async () => {
    const s = setup({ config: { breakGlassMaxMinutes: 60 } });
    await start(s, doctor, { minutes: 60 });
    s.store.now += 20 * 60_000;
    const lowered = setup({ config: { breakGlassMaxMinutes: 10 } });
    lowered.store.rows = s.store.rows;
    lowered.store.now = s.store.now;
    const second = await start(lowered, doctor, { minutes: 5 });
    expect(lowered.store.rows.get(second.id)!.endReason).toBeNull();
    expect([...lowered.store.rows.values()].map((r) => r.endReason)).toEqual(['cap-lowered', null]);
  });

  it('REQ-TEN-007 the fourth start in 24 hours → 429 with a limit-hit audit (also when that audit fails: alert)', async () => {
    const s = setup();
    for (let i = 0; i < 3; i++) {
      await start(s, doctor, {}, i % 2 === 0 ? SESSION : OTHER_SESSION);
      await s.svc.end(doctor, i % 2 === 0 ? SESSION : OTHER_SESSION);
    }
    await expect(start(s)).rejects.toMatchObject({ status: 429, publicCode: 'break-glass-rate-limited' });
    expect(s.audits.at(-1)).toMatchObject({ type: 'break-glass.limit-hit', actor: DOC, target: SESSION, after: { spaceId: S } });
    expect(s.store.rows.size).toBe(3);
    const failing = setup({ auditFails: (e) => e.type === 'break-glass.limit-hit' });
    failing.store.rows = s.store.rows;
    await expect(start(failing)).rejects.toMatchObject({ status: 429 });
    expect(failing.logs).toContainEqual(expect.objectContaining({ level: 'alert', auditType: 'break-glass.limit-hit' }));
    s.store.now += 24 * 3600_000 + 1;
    await expect(start(s)).resolves.toBeDefined();
  });

  it('REQ-TEN-007 an audit failure → 503: no record, no session event', async () => {
    const s = setup({ auditFails: (e) => e.type === 'break-glass.started' });
    await expect(start(s)).rejects.toMatchObject({ status: 503 });
    expect(s.store.rows.size).toBe(0);
    expect(s.events).toEqual([]);
  });

  it('REQ-TEN-007 cap_set_by_self is recorded from the store (derived from space.config audit events)', async () => {
    const s = setup();
    s.store.capSelf = true;
    const r = await start(s);
    expect(s.store.rows.get(r.id)!.capSetBySelf).toBe(true);
  });
});

describe('REQ-TEN-007 结束与清扫（规格 017 AC14）', () => {
  it('REQ-TEN-007 the user ends it (idempotent); always takes effect when the audit fails; auditors are signalled', async () => {
    const s = setup({ auditFails: (e) => e.type === 'break-glass.ended' });
    const r = await start(s);
    await s.svc.end(doctor, SESSION);
    await s.svc.end(doctor, SESSION);
    expect(s.store.rows.get(r.id)!.endReason).toBe('user');
    expect(s.events.map((e) => e.type)).toEqual(['break-glass.started', 'break-glass.ended']);
    expect(s.logs).toContainEqual(expect.objectContaining({ level: 'alert', auditType: 'break-glass.ended' }));
    expect(s.signals).toEqual(['review']);
    await expect(s.svc.end(principal(OWNER, { spaces: { [S]: ['space_owner'] } }), SESSION)).rejects.toMatchObject({ status: 404 });
  });

  it('REQ-TEN-007 session close ends it inside the close transaction (session-closed)', async () => {
    const s = setup();
    const r = await start(s);
    const e = await s.svc.endForSession(T, SESSION);
    expect(e).toEqual({ id: r.id, reason: 'session-closed' });
    await s.svc.ended(T, SESSION, e!);
    expect(s.store.rows.get(r.id)!.endReason).toBe('session-closed');
    expect(s.audits.at(-1)).toMatchObject({ type: 'break-glass.ended', actor: 'system', target: SESSION, after: { reason: 'session-closed' } });
    expect(s.events.at(-1)).toEqual({ type: 'break-glass.ended', payload: { breakGlassId: r.id, reason: 'session-closed' } });
  });
});

describe('REQ-TEN-007 结束时记录的是存储的结束原因（安全审查 L3）', () => {
  it('REQ-TEN-007 a user end of an already expired record audits and emits expired, not user', async () => {
    const s = setup();
    const r = await start(s);
    s.store.now += 31 * 60_000;
    await s.svc.end(doctor, SESSION);
    expect(s.audits.at(-1)).toMatchObject({ type: 'break-glass.ended', after: { breakGlassId: r.id, reason: 'expired' } });
    expect(s.events.at(-1)).toEqual({ type: 'break-glass.ended', payload: { breakGlassId: r.id, reason: 'expired' } });
  });

  it('REQ-TEN-007 a session close of an already expired record audits and emits expired', async () => {
    const s = setup();
    const r = await start(s);
    s.store.now += 31 * 60_000;
    const e = await s.svc.endForSession(T, SESSION);
    expect(e).toEqual({ id: r.id, reason: 'expired' });
    await s.svc.ended(T, SESSION, e!);
    expect(s.audits.at(-1)).toMatchObject({ after: { reason: 'expired' } });
    expect(s.events.at(-1)!.payload).toMatchObject({ reason: 'expired' });
  });
});

describe('REQ-TEN-007 事后审查与报表（规格 017 AC16）', () => {
  it('REQ-TEN-007 only auditors review, only ended records, only once; the initiator and owners cannot', async () => {
    const s = setup();
    const r = await start(s);
    await expect(s.svc.review(auditor, r.id, { outcome: 'appropriate' })).rejects.toMatchObject({ status: 409 });
    await s.svc.end(doctor, SESSION);
    await expect(s.svc.review(owner, r.id, { outcome: 'appropriate' })).rejects.toMatchObject({ status: 403 });
    await expect(s.svc.review(doctor, r.id, { outcome: 'appropriate' })).rejects.toMatchObject({ status: 403 });
    const self = principal(DOC, { tenantRoles: ['auditor'] }); // initiator later made auditor
    await expect(s.svc.review(self, r.id, { outcome: 'appropriate' })).rejects.toMatchObject({ status: 403 });
    await expect(s.svc.review(auditor, r.id, { outcome: 'inappropriate', note: '电话 13800000000' })).rejects.toMatchObject({ status: 400, publicCode: 'reason-has-identifier' });
    const done = await s.svc.review(auditor, r.id, { outcome: 'appropriate', note: '抢救记录一致，合成说明' });
    expect(done).toMatchObject({ reviewStatus: 'appropriate', reason: REASON, reviewNote: '抢救记录一致，合成说明' });
    expect(s.audits.at(-1)).toEqual(expect.objectContaining({ type: 'break-glass.reviewed', actor: AUD, target: r.id, after: { breakGlassId: r.id, outcome: 'appropriate' } }));
    expect(JSON.stringify(s.audits)).not.toContain('合成说明');
    await expect(s.svc.review(auditor, r.id, { outcome: 'appropriate' })).rejects.toMatchObject({ status: 409 });
  });

  it('REQ-TEN-007 an auditor who owns the record\'s space cannot review it (safety review L2)', async () => {
    const s = setup();
    const r = await start(s);
    await s.svc.end(doctor, SESSION);
    const ownerAuditor = principal(AUD, { spaces: { [S]: ['space_owner'] }, tenantRoles: ['auditor'] });
    await expect(s.svc.review(ownerAuditor, r.id, { outcome: 'appropriate' })).rejects.toMatchObject({ status: 403 });
    expect(s.store.rows.get(r.id)!.reviewStatus).toBe('pending');
  });

  it('REQ-TEN-007 an auditor the store no longer accepts (disabled) → 403; an audit failure → 503 and no review', async () => {
    const s = setup();
    const r = await start(s);
    await s.svc.end(doctor, SESSION);
    s.store.auditorIds.clear();
    await expect(s.svc.review(auditor, r.id, { outcome: 'appropriate' })).rejects.toMatchObject({ status: 403 });
    s.store.auditorIds.add(AUD);
    const failing = setup({ auditFails: (e) => e.type === 'break-glass.reviewed' });
    failing.store.rows = s.store.rows;
    failing.store.auditorIds.add(AUD);
    await expect(failing.svc.review(auditor, r.id, { outcome: 'appropriate' })).rejects.toMatchObject({ status: 503 });
    expect(failing.store.rows.get(r.id)!.reviewStatus).toBe('pending');
  });

  it('REQ-TEN-007 report: auditors see reasons, owners only metadata of their spaces, others 403', async () => {
    const s = setup();
    await start(s);
    expect((await s.svc.list(auditor, {}))[0]).toMatchObject({ reason: REASON });
    expect((await s.svc.list(owner, {}))[0]).toMatchObject({ reason: null, reviewNote: null });
    await expect(s.svc.list(owner, { spaceId: '44444444-4444-4444-8444-444444444444' })).rejects.toMatchObject({ status: 403 });
    await expect(s.svc.list(doctor, {})).rejects.toMatchObject({ status: 403 });
    await expect(s.svc.sessionAudit(owner, [...s.store.rows.keys()][0]!)).rejects.toMatchObject({ status: 403 });
    await expect(s.svc.sessionAudit(auditor, '99999999-9999-4999-8999-999999999999')).rejects.toMatchObject({ status: 404 });
  });
});
