import { hashPassword, testSuite } from '@guling/crypto';
import { describe, expect, it } from 'vitest';
import { AuthService, LocalIdentityProvider, WebSessionService, type AuditEvent, type Member } from '../src/index.ts';
import { MemoryLoginStore, MemoryWebSessionStore, fixedClock } from './fakes.ts';

const T = '00000000-0000-4000-8000-0000000000a1';

async function setup(options: { failAudit?: boolean; passwordLoginDisabled?: boolean } = {}) {
  const logins = new MemoryLoginStore();
  const hash = await hashPassword('correct horse');
  logins.records.set('hosp/alice', { tenantId: T, memberId: 'm1', passwordHash: hash, status: 'active', lockedUntil: null, failedLogins: 0 });
  logins.records.set('hosp/root', { tenantId: T, memberId: 'm0', passwordHash: hash, status: 'active', lockedUntil: null, failedLogins: 0 });
  const clock = fixedClock('2026-11-14T00:00:00Z');
  logins.now = clock.now;
  const sessionStore = new MemoryWebSessionStore();
  const events: AuditEvent[] = [];
  const logs: Record<string, unknown>[] = [];
  const members: Record<string, Member> = {
    m1: { id: 'm1', tenantId: T, login: 'alice', displayName: 'A', tenantRoles: [], platformAdmin: false, status: 'active', ssoEnabled: true },
    m0: { id: 'm0', tenantId: T, login: 'root', displayName: 'R', tenantRoles: ['tenant_admin'], platformAdmin: false, status: 'active', ssoEnabled: false },
  };
  const svc = new AuthService({
    identity: new LocalIdentityProvider(logins, clock),
    sessions: new WebSessionService(sessionStore, clock, testSuite()),
    tenants: { byCode: async (code) => (code === 'hosp' ? { id: T, status: 'active' } : undefined) },
    members: { getMember: async (_t, id) => members[id] },
    audit: {
      record: (e) => {
        if (options.failAudit) throw new Error('audit down');
        events.push(e);
      },
    },
    log: (e) => void logs.push(e),
    // Rolls back the session rows like the ambient database transaction.
    tx: {
      async inTenant(_t, fn) {
        const rows = new Map(sessionStore.rows);
        try {
          return await fn();
        } catch (error) {
          sessionStore.rows = rows;
          throw error;
        }
      },
    },
    ...(options.passwordLoginDisabled ? { passwordLoginDisabled: new Set(['hosp']) } : {}),
  });
  return { svc, logins, sessionStore, events, logs };
}

const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e: { status?: number; message?: string }) => `${e.status} ${e.message}`);

describe('REQ-AUD-001 口令登录审计（规格 016 AC5）', () => {
  it('REQ-AUD-001 writes one auth.login-failed per failure whether or not the account exists, and auth.login on success', async () => {
    const { svc, events } = await setup();
    const answers = [await outcome(svc.passwordLogin('hosp', 'alice', 'wrong')), await outcome(svc.passwordLogin('hosp', 'nobody', 'wrong'))];
    expect(new Set(answers)).toEqual(new Set(['401 租户、账号或密码不正确']));
    expect(events.map((e) => [e.type, e.actor, e.target, e.after])).toEqual([
      ['auth.login-failed', 'system', T, { method: 'password', reason: 'invalid-credentials', memberId: 'm1' }],
      ['auth.login-failed', 'system', T, { method: 'password', reason: 'invalid-credentials' }],
    ]);
    // Unknown tenant: no tenant to audit into, same answer.
    expect(await outcome(svc.passwordLogin('elsewhere', 'alice', 'correct horse'))).toBe('401 租户、账号或密码不正确');
    expect(events).toHaveLength(2);
    const ok = await svc.passwordLogin('hosp', 'alice', 'correct horse');
    expect(ok).toMatchObject({ tenantId: T, memberId: 'm1' });
    expect(events.at(-1)).toMatchObject({ type: 'auth.login', actor: 'm1', target: 'm1', after: { method: 'password' } });
    // The attempted login and password never enter the audit payload.
    expect(JSON.stringify(events)).not.toMatch(/alice|nobody|wrong|correct horse/);
  });

  it('REQ-AUD-001 an audit failure is 503 for existing and unknown accounts alike, issues no session, and keeps the failure count', async () => {
    const { svc, logins, sessionStore } = await setup({ failAudit: true });
    const answers = [await outcome(svc.passwordLogin('hosp', 'alice', 'wrong')), await outcome(svc.passwordLogin('hosp', 'nobody', 'wrong')), await outcome(svc.passwordLogin('hosp', 'alice', 'correct horse'))];
    expect(answers.map((a) => a.slice(0, 3))).toEqual(['503', '503', '503']);
    expect(sessionStore.rows.size).toBe(0);
    // The failure counter was committed by the identity provider before the audit and is not rolled back; the
    // successful attempt reset it (its own commit), but issued no session.
    for (let i = 0; i < 5; i++) await outcome(svc.passwordLogin('hosp', 'alice', 'wrong'));
    expect(logins.records.get('hosp/alice')!.lockedUntil).not.toBeNull();
  });

  it('REQ-AUD-001 a locked account is audited as locked', async () => {
    const { svc, events } = await setup();
    for (let i = 0; i < 5; i++) await outcome(svc.passwordLogin('hosp', 'alice', 'wrong'));
    expect(await outcome(svc.passwordLogin('hosp', 'alice', 'correct horse'))).toBe('401 租户、账号或密码不正确');
    expect(events.at(-1)!.after).toEqual({ method: 'password', reason: 'locked', memberId: 'm1' });
  });

  it('REQ-TEN-003 passwordLogin: false refuses non-privileged members like a wrong password; administrators keep their password', async () => {
    const { svc, events, sessionStore } = await setup({ passwordLoginDisabled: true });
    expect(await outcome(svc.passwordLogin('hosp', 'alice', 'correct horse'))).toBe('401 租户、账号或密码不正确');
    expect(events.at(-1)!.after).toEqual({ method: 'password', reason: 'password-disabled', memberId: 'm1' });
    expect(sessionStore.rows.size).toBe(0);
    expect(await outcome(svc.passwordLogin('hosp', 'root', 'correct horse'))).toBe('ok');
  });

  it('REQ-AUD-001 logout always revokes; an audit failure only raises an alert', async () => {
    const { svc, sessionStore, logs } = await setup({ failAudit: true });
    const sessions = new WebSessionService(sessionStore, undefined, testSuite());
    const { token } = await sessions.issue(T, 'm1');
    const session = (await sessions.authenticate(token))!;
    await svc.logout(session);
    expect(await sessions.authenticate(token)).toBeUndefined();
    expect(logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'audit.write-failed', auditType: 'auth.logout' }));
  });
});
