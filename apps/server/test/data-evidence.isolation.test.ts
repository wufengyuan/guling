// Spec 044 AC15 (server): the session data evidence is built only from `data.called` audit rows; the reported tool name
// is judged with the adapter of the kernel version recorded in the row; two servers' same-named tools never mix; only
// the session's own member sees it; metadata only. Synthetic only.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataStack, type DataStack } from './data-stack.ts';

let s: DataStack;
let sessionId: string;
beforeAll(async () => {
  s = await dataStack('devd');
  const r = await s.req('POST', '/api/sessions', s.cookies.a!, { spaceId: s.spaceId, purpose: 'clinical' });
  expect(r.statusCode, r.body).toBe(201);
  sessionId = r.json().id as string;
}, 180_000);
afterAll(async () => s?.close());

const called = (server: string, tool: string, extra: Record<string, unknown> = {}) => s.deps.audit.record({
  type: 'data.called', tenantId: s.tenantId, actor: s.members.a!, target: sessionId,
  after: { callId: randomUUID(), sessionId, instanceId: 'pi-synth', origin: 'personal-instance', kernelVersion: '1.0.0', installId: randomUUID(), entryId: randomUUID(), archiveSha256: 'a'.repeat(64), server, tool, decision: 'redact', reason: 'redact', level: 'L2', redacted: 2, handles: 3, undeclared: { phone: 1 }, resultBytes: 120, durationMs: 9, ...extra },
});

describe('AC15 数据证据', () => {
  it('REQ-CH-008 数据证据按内核版本的适配器判定工具名', async () => {
    await called('synth', 'list_ward_patients');
    await called('other', 'list_ward_patients');
    const toolCallId = `tc-${randomUUID().slice(0, 8)}`;
    await s.deps.sessions.events.append(s.tenantId, sessionId, 'tool.call', { toolCallId, title: 'mcp__synth__list_ward_patients', toolName: 'mcp__synth__list_ward_patients', status: 'completed' });
    const r = await s.req('GET', `/api/sessions/${sessionId}/data-evidence?toolCallId=${toolCallId}`, s.cookies.a!);
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json() as { association: string; note: string; records: { server: string; tool: string; decision: string; redacted: number; handles: number; undeclared: number; origin: string }[] };
    expect(body.association).toBe('tool-name-and-time');
    expect(body.note).toContain('对应关系不可验证');
    // Only the `synth` server's record: the same tool name of `other` is not mixed in.
    expect(body.records.map((x) => [x.server, x.tool])).toEqual([['synth', 'list_ward_patients']]);
    expect(body.records[0]).toMatchObject({ decision: 'redact', redacted: 2, handles: 3, undeclared: 1, origin: 'personal-instance' });
    // A name the adapter does not attribute to an MCP server matches nothing.
    const plain = `tc-${randomUUID().slice(0, 8)}`;
    await s.deps.sessions.events.append(s.tenantId, sessionId, 'tool.call', { toolCallId: plain, title: 'list_ward_patients', toolName: 'list_ward_patients', status: 'completed' });
    expect((await s.req('GET', `/api/sessions/${sessionId}/data-evidence?toolCallId=${plain}`, s.cookies.a!)).json().records).toEqual([]);
  });

  it('REQ-CH-008 数据证据接口只对会话本人可用且不含参数与结果', async () => {
    await called('synth', 'count_by_ward', { argsHint: 'never-shown' });
    for (const who of ['b', 'ta1', 'u0']) {
      const r = await s.req('GET', `/api/sessions/${sessionId}/data-evidence`, s.cookies[who]!);
      expect([r.statusCode, r.json().code], who).toEqual([404, 'session-not-found']);
    }
    const all = await s.req('GET', `/api/sessions/${sessionId}/data-evidence`, s.cookies.a!);
    expect(all.json().association).toBe('session');
    expect(all.json().records.length).toBeGreaterThanOrEqual(3);
    expect(all.body).not.toContain('never-shown');
    expect(Object.keys(all.json().records[0]).toSorted()).toEqual(['archiveSha256Prefix', 'at', 'callId', 'decision', 'durationMs', 'entryTitle', 'handles', 'level', 'origin', 'reason', 'redacted', 'resultBytes', 'server', 'tool', 'undeclared']);
  });
});
