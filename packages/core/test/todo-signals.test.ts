// Spec 017 AC17 (REQ-APR-001): to-do signals carry only the kind, go to the right members, never break business code.
import { describe, expect, it } from 'vitest';
import { InProcessTodoHub, MAX_TODO_STREAMS_PER_MEMBER, TodoNotifier, type TodoKind } from '../src/index.ts';

describe('REQ-APR-001 待办信号（规格 017 AC17）', () => {
  it('REQ-APR-001 grant changes go to the space owners and the requester; reviews to the auditors; other tenants never', async () => {
    const hub = new InProcessTodoHub();
    const got: string[] = [];
    for (const [t, m] of [['t1', 'owner'], ['t1', 'alice'], ['t1', 'auditor'], ['t1', 'bob'], ['t2', 'owner']]) hub.subscribe(t!, m!, (kind: TodoKind) => void got.push(`${t}:${m}:${kind}`), () => undefined);
    const n = new TodoNotifier({ signals: hub, recipients: { spaceOwners: async () => ['owner'], auditors: async () => ['auditor'] } });
    await n.grantChanged('t1', 's1', 'alice');
    await n.reviewChanged('t1');
    expect(got.toSorted()).toEqual(['t1:alice:space-grant', 't1:auditor:break-glass-review', 't1:owner:space-grant']);
  });

  it('REQ-APR-001 a failing recipient lookup or subscriber is only logged', async () => {
    const hub = new InProcessTodoHub();
    hub.subscribe('t1', 'owner', () => { throw new Error('broken stream'); }, () => undefined);
    const logs: Record<string, unknown>[] = [];
    const n = new TodoNotifier({ signals: hub, recipients: { spaceOwners: async () => ['owner'], auditors: async () => Promise.reject(new Error('db down')) }, log: (e) => void logs.push(e) });
    await expect(n.grantChanged('t1', 's1', 'alice')).resolves.toBeUndefined();
    await expect(n.reviewChanged('t1')).resolves.toBeUndefined();
    expect(logs).toEqual([expect.objectContaining({ event: 'todo.signal-failed', kind: 'break-glass-review' })]);
  });

  it('REQ-APR-001 at most five streams per member: the oldest is closed; unsubscribe removes the stream', () => {
    const hub = new InProcessTodoHub();
    const closed: number[] = [];
    const offs = Array.from({ length: MAX_TODO_STREAMS_PER_MEMBER + 1 }, (_, i) => hub.subscribe('t1', 'm', () => undefined, () => void closed.push(i)));
    expect(closed).toEqual([0]);
    expect(hub.size()).toBe(MAX_TODO_STREAMS_PER_MEMBER);
    for (const off of offs) off();
    expect(hub.size()).toBe(0);
  });
});
