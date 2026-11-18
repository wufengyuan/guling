// Spec 040 AC10 (server part, T014) against the compose PostgreSQL: the fake kernel in personal mode asks for permission
// before its native `fake_write` tool runs (the shape of DSH's `session/request_permission`). The card, who may answer,
// the decide / expire race, the reject paths and the audit failure. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { capStack, until, type CapStack } from './personal-cap-stack.ts';

let s: CapStack;
interface Approval {
  id: string;
  sessionId: string;
  kind: string;
  status: string;
  reportedBy?: string;
  toolName?: string;
  title: string;
  question: string;
  options: string[];
}
const newSession = async () => {
  const r = await s.req('POST', '/api/sessions', s.cookies.a!, { spaceId: s.spaceId, purpose: 'clinical' });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().id as string;
};
/** Sends a turn that calls the native tool and waits for its permission card. */
const ask = async (sessionId: string, path: string) => {
  expect((await s.req('POST', `/api/sessions/${sessionId}/messages`, s.cookies.a!, { text: `[[call:fake_write {"path":"${path}"}]]` })).statusCode).toBeLessThan(300);
  return until(async () => ((await s.req('GET', '/api/approvals', s.cookies.a!)).json() as Approval[]).find((x) => x.sessionId === sessionId && x.kind === 'kernel-permission' && x.status === 'pending' && x.question.includes(path)), 15_000, 'permission card');
};
const decide = (id: string, action: string, who = 'a') => s.req('POST', `/api/approvals/${id}/decision`, s.cookies[who]!, { action });
/** The tool result the fake kernel handed back to the model for `path`. */
const toolResult = (path: string) => until(async () => {
  const hit = s.sim.requests.map((r) => JSON.stringify(r.body)).find((b) => b.includes(`fake-write: done ${path}`) || (b.includes('fake-write: rejected') && b.includes(path)));
  return hit === undefined ? undefined : hit.includes(`fake-write: done ${path}`) ? 'done' : 'rejected';
}, 15_000, `tool result for ${path}`);
const status = async (id: string) => (await s.owner.withOwner((tx) => tx.query<{ status: string }>('select status from approvals where id = $1', [id]))).rows[0]!.status;

beforeAll(async () => {
  s = await capStack('kperm');
}, 120_000);
afterAll(async () => s?.close());

describe('REQ-APR-005 内核权限待办（规格 040 AC10，server）', () => {
  it('REQ-APR-005 卡片标注由实例报告，只有会话本人能应答', async () => {
    const sid = await newSession();
    const card = await ask(sid, '/outside/a.txt');
    expect(card).toMatchObject({ kind: 'kernel-permission', reportedBy: 'instance', toolName: 'fake_write', options: ['允许一次', '拒绝'] });
    expect(card.question).toContain('path: /outside/a.txt');
    for (const who of ['b', 'admin']) expect((await decide(card.id, 'allow-once', who)).statusCode, who).toBe(404);
    // Only allow-once / reject for this kind.
    expect((await decide(card.id, 'approve')).statusCode).toBe(400);
    expect((await decide(card.id, 'allow-once')).statusCode).toBe(200);
    expect(await toolResult('/outside/a.txt')).toBe('done');
    const audits = await s.owner.withOwner((tx) => tx.query<{ type: string }>("select type from audit_events where tenant_id = $1 and type like 'kernel.permission-%' order by seq", [s.tenantId]));
    expect(audits.rows.map((r) => r.type)).toEqual(['kernel.permission-requested', 'kernel.permission-decided']);
  });

  it('REQ-APR-005 应答与过期竞争时只有一方生效', async () => {
    const sid = await newSession();
    const card = await ask(sid, '/outside/race.txt');
    const [x, y] = await Promise.all([decide(card.id, 'allow-once'), decide(card.id, 'reject')]);
    expect([x.statusCode, y.statusCode].toSorted()).toEqual([200, 409]);
    await toolResult('/outside/race.txt');
    // Expired in the database (the deadline passed): the member's answer no longer lands.
    const sid2 = await newSession();
    const late = await ask(sid2, '/outside/late.txt');
    await s.owner.withOwner((tx) => tx.query("update approvals set expires_at = now() - interval '1 second' where id = $1", [late.id]));
    expect((await decide(late.id, 'allow-once')).statusCode).toBe(409);
    expect(await status(late.id)).toBe('pending');
    // Closing the session answers it as a rejection (cancelled).
    expect((await s.req('DELETE', `/api/sessions/${sid2}`, s.cookies.a!)).statusCode).toBe(204);
    expect(await until(async () => ((await status(late.id)) === 'pending' ? undefined : status(late.id)))).toBe('cancelled');
  });

  it('REQ-APR-005 超时、会话关闭、回合取消与实例停止按拒绝应答', async () => {
    // Turn cancelled.
    const sid = await newSession();
    const card = await ask(sid, '/outside/cancel.txt');
    expect((await s.req('POST', `/api/sessions/${sid}/cancel`, s.cookies.a!, {})).statusCode).toBeLessThan(300);
    expect(await until(async () => ((await status(card.id)) === 'pending' ? undefined : status(card.id)))).toBe('cancelled');
    // Timeout: the deadline is the turn's remaining time when that is shorter.
    const cfg = (s.deps.sessions as unknown as { config: { personal: { turnTimeoutMs?: number } } }).config.personal;
    const original = cfg.turnTimeoutMs;
    cfg.turnTimeoutMs = 2000;
    try {
      const sid2 = await newSession();
      const timed = await ask(sid2, '/outside/timeout.txt');
      expect(['expired', 'cancelled']).toContain(await until(async () => ((await status(timed.id)) === 'pending' ? undefined : status(timed.id)), 10_000));
      expect((await decide(timed.id, 'allow-once')).statusCode).toBe(409);
    } finally {
      cfg.turnTimeoutMs = original;
    }
    // Instance stopped.
    const sid3 = await newSession();
    const stopped = await ask(sid3, '/outside/stop.txt');
    const inst = ((await s.req('GET', '/api/me/instances', s.cookies.a!)).json() as { id: string; status: string }[]).find((i) => i.status === 'ready')!;
    expect((await s.req('POST', `/api/admin/instances/${inst.id}/stop`, s.cookies.admin!)).statusCode).toBe(204);
    expect(await until(async () => ((await status(stopped.id)) === 'pending' ? undefined : status(stopped.id)))).toBe('cancelled');
    // Nothing was ever written for these requests.
    expect(s.sim.requests.some((r) => JSON.stringify(r.body).includes('fake-write: done /outside/cancel.txt'))).toBe(false);
  });

  it('REQ-APR-005 审计写入失败即拒绝', async () => {
    const sid = await newSession();
    const card = await ask(sid, '/outside/audit.txt');
    const audit = (s.deps.sessions as unknown as { audit: { record: (e: { type: string; actor: string }) => Promise<void> } }).audit;
    const original = audit.record;
    audit.record = async (e) => {
      if (e.type === 'kernel.permission-decided' && e.actor !== 'system') throw new Error('audit down');
      return original.call(audit, e as never);
    };
    try {
      const r = await decide(card.id, 'allow-once');
      expect(r.statusCode).toBe(503);
    } finally {
      audit.record = original;
    }
    expect(await toolResult('/outside/audit.txt')).toBe('rejected');
    expect(['cancelled', 'rejected']).toContain(await until(async () => ((await status(card.id)) === 'pending' ? undefined : status(card.id))));
  });

  it('REQ-APR-005 上一个进程留下的过期内核权限待办在启动与每分钟清扫时过期并审计，不向会话发事件', async () => {
    const sid = await newSession();
    const card = await ask(sid, '/outside/orphan.txt');
    // A previous server process: the waiter is gone and the deadline has passed.
    (s.deps.kernelPermissions as unknown as { waiters: Map<string, unknown> }).waiters.delete(card.id);
    await s.owner.withOwner((tx) => tx.query("update approvals set expires_at = now() - interval '1 second' where id = $1", [card.id]));
    expect(await s.deps.kernelPermissions!.sweepOverdue()).toBeGreaterThanOrEqual(1);
    expect(await status(card.id)).toBe('expired');
    const audit = await s.owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and type = 'kernel.permission-decided' and target = $2", [s.tenantId, card.id]));
    expect(audit.rows.map((r) => JSON.parse(r.payload).after)).toEqual([expect.objectContaining({ by: 'sweep', result: 'reject' })]);
    const decided = await s.owner.withOwner((tx) => tx.query("select 1 from session_events where session_id = $1 and type = 'permission.decided'", [sid]));
    expect(decided.rowCount).toBe(0);
    expect(s.sim.requests.some((r) => JSON.stringify(r.body).includes('fake-write: done /outside/orphan.txt'))).toBe(false);
  });
});
