// Spec 024 AC11 / AC15 (NFR-PRIV-002): an executor's content — its task, its model output, tool arguments and results,
// the L3 values it saw — never reaches session_events (parent or child), audit rows or the server's logs. Synthetic data
// only; failures name the place, never the value.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accessStack, type AccessStack } from './access-stack.ts';

const NAME = '合成姓名甲'; // `rec_l3`'s L3 field
const TASK = `TASK-SENTINEL-${crypto.randomUUID().slice(0, 8)}`;
const OUTPUT = `OUTPUT-SENTINEL-${crypto.randomUUID().slice(0, 8)}`;
let s: AccessStack;

beforeAll(async () => {
  s = await accessStack('exl', { executor: { recDomain: 'in-domain' } });
  expect((await s.req('PUT', '/api/admin/models/local-exec', s.cookies.admin!, { backend: 'sim', backendModel: 'sim-executor', egress: false, keyRef: null })).statusCode).toBeLessThan(300);
  expect((await s.setConfig(s.A, { modelRoute: { executor: 'local-exec' } })).statusCode).toBe(200);
});
afterAll(async () => s?.close());

describe('NFR-PRIV-002 执行者的输出、参数与 L3 值不进 session_events、日志与审计', () => {
  it('NFR-PRIV-002 执行者的输出、参数与 L3 值不进 session_events、日志与审计', async () => {
    const p = await s.session(s.cookies.x!, s.A);
    await s.call(s.cookies.x!, p.id, 'delegate_executor', { task: `${TASK} [[call:mcp__guling__rec_rows {"q":"${TASK}"}]] [[call:mcp__guling__rec_l3 {}]] [[say:${OUTPUT} ${NAME}]]` });
    await expect.poll(async () => (await s.eventsOf(p.id)).some((e) => e.type === 'executor.ended'), { timeout: 30_000 }).toBe(true);
    const child = (await s.owner.withOwner((tx) => tx.query<{ child_session_id: string }>('select child_session_id from executor_tasks where parent_session_id = $1', [p.id]))).rows[0]!.child_session_id;
    // The child writes no events at all; the parent's events carry structure only (the delegate call's own arguments are
    // the parent's tool input, stored like any tool call of the parent — the task is excluded from this scan for them).
    expect((await s.eventsOf(child)).length).toBe(0);
    const parentEvents = (await s.eventsOf(p.id)).filter((e) => !(e.type === 'tool.call' || e.type === 'tool.update'));
    const text = JSON.stringify(parentEvents);
    expect(text.includes(OUTPUT), 'parent events: executor output').toBe(false);
    expect(text.includes(NAME), 'parent events: L3 value').toBe(false);
    const audits = (await s.owner.withOwner((tx) => tx.query<{ payload: string }>('select payload from audit_events where tenant_id = $1', [s.tenantId]))).rows.map((r) => r.payload).join('\n');
    for (const [label, value] of [['task', TASK], ['output', OUTPUT], ['L3 value', NAME]] as const) expect(audits.includes(value), `audit: ${label}`).toBe(false);
    const logs = s.logs.join('\n');
    for (const [label, value] of [['task', TASK], ['output', OUTPUT], ['L3 value', NAME]] as const) expect(logs.includes(value), `logs: ${label}`).toBe(false);
  });
});
