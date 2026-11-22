// Spec 024 AC23 / security review M1 (REQ-SES-006): the server's approval-creation path refuses on its own when the
// session's current turn was opened by an executor's result, or when the context is an executor session. Synthetic data.
import { describe, expect, it } from 'vitest';
import { buildInternalApp } from '../src/internal.ts';
import { stubDeps } from './stubs.ts';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const context = (parentSessionId: string | null = null) => ({ tenantId: ID(1), memberId: ID(2), spaceId: ID(3), sessionId: ID(4), instanceId: 'g1111-space-1', parentSessionId });

async function appWith(origin: 'human' | 'executor' | undefined) {
  const asked: unknown[] = [];
  const deps = {
    ...stubDeps(),
    internalVerifier: { verify: () => ({}) } as never,
    sessions: { isLiveContext: async () => true, turnOf: () => (origin === undefined ? undefined : { id: 't1', origin }) } as never,
    approvals: {
      ask: async (_c: unknown, q: unknown, id: string) => (asked.push(q), { id }),
      requestWrite: async (_c: unknown, w: unknown, id: string) => (asked.push(w), { id }),
    } as never,
  };
  return { app: await buildInternalApp(deps, { logLevel: 'silent' }), asked };
}

const post = (app: Awaited<ReturnType<typeof buildInternalApp>>, body: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/internal/v1/approvals', headers: { authorization: 'Bearer x', 'content-type': 'application/json' }, payload: body });

describe('REQ-SES-006 server 拒绝执行者回合中的待办', () => {
  it('REQ-SES-006 执行者回合中需要审批的操作被拒绝（server 一侧）', async () => {
    const question = { approvalId: ID(9), kind: 'question', question: '合成问题' };
    const write = { approvalId: ID(10), kind: 'write', connector: 'rec', tool: 'note_save', title: '合成写入', args: { text: '合成' } };
    const exec = await appWith('executor');
    for (const body of [question, write]) {
      const res = await post(exec.app, { ...body, context: context() });
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({ code: 'executor-turn-restricted' });
    }
    expect(exec.asked).toEqual([]);
    // An executor session's own context is refused too.
    const human = await appWith('human');
    const child = await post(human.app, { ...question, context: context(ID(5)) });
    expect(child.statusCode).toBe(403);
    expect(human.asked).toEqual([]);
    // A human turn creates the approval as before.
    expect((await post(human.app, { ...question, context: context() })).statusCode).toBe(201);
    expect(human.asked.length).toBe(1);
    await exec.app.close();
    await human.app.close();
  });
});
