// To-do center signals (spec 017 AC17, REQ-APR-001): a member-level push that only says "this list changed".
// Lists stay the source of truth; a lost signal is caught by the workbench's 30 s polling.

export type TodoKind = 'space-grant' | 'break-glass-review';

/** Delivers `todo.changed` to members; never throws into business code. */
export interface TodoSignals {
  publish(tenantId: string, memberIds: readonly string[], kind: TodoKind): void;
}

/** Who receives a signal, looked up when it is published. */
export interface TodoRecipients {
  /** Active members holding `space_owner` in the space (regular membership). */
  spaceOwners(tenantId: string, spaceId: string): Promise<string[]>;
  /** Active members holding the tenant auditor role. */
  auditors(tenantId: string): Promise<string[]>;
}

/** Recipient rules: grant changes → the target space's owners and the requester; reviews → the tenant's auditors. */
export class TodoNotifier {
  private readonly signals: TodoSignals;
  private readonly recipients: TodoRecipients;
  private readonly log: (event: Record<string, unknown>) => void;

  constructor(deps: { signals: TodoSignals; recipients: TodoRecipients; log?: (event: Record<string, unknown>) => void }) {
    this.signals = deps.signals;
    this.recipients = deps.recipients;
    this.log = deps.log ?? (() => undefined);
  }

  async grantChanged(tenantId: string, spaceId: string, requesterId: string): Promise<void> {
    try {
      const owners = await this.recipients.spaceOwners(tenantId, spaceId);
      this.signals.publish(tenantId, [...new Set([...owners, requesterId])], 'space-grant');
    } catch (error) {
      this.log({ event: 'todo.signal-failed', kind: 'space-grant', tenantId, error: String(error) });
    }
  }

  async reviewChanged(tenantId: string): Promise<void> {
    try {
      this.signals.publish(tenantId, await this.recipients.auditors(tenantId), 'break-glass-review');
    } catch (error) {
      this.log({ event: 'todo.signal-failed', kind: 'break-glass-review', tenantId, error: String(error) });
    }
  }
}

/** Per member at most this many open streams; a new one evicts the oldest. */
export const MAX_TODO_STREAMS_PER_MEMBER = 5;

/** In-process subscription table (single server replica; multi-replica fan-out is not in scope, spec 017). */
export class InProcessTodoHub implements TodoSignals {
  private readonly subscribers = new Map<string, { fn: (kind: TodoKind) => void; close: () => void }[]>();

  /** `close` is called when the subscriber is evicted by a newer stream of the same member. */
  subscribe(tenantId: string, memberId: string, fn: (kind: TodoKind) => void, close: () => void): () => void {
    const key = `${tenantId}:${memberId}`;
    const list = this.subscribers.get(key) ?? [];
    const entry = { fn, close };
    list.push(entry);
    this.subscribers.set(key, list);
    while (list.length > MAX_TODO_STREAMS_PER_MEMBER) {
      const oldest = list.shift()!;
      try {
        oldest.close();
      } catch {
        // the stream is gone anyway
      }
    }
    return () => {
      const current = this.subscribers.get(key);
      if (current === undefined) return;
      const i = current.indexOf(entry);
      if (i >= 0) current.splice(i, 1);
      if (current.length === 0) this.subscribers.delete(key);
    };
  }

  publish(tenantId: string, memberIds: readonly string[], kind: TodoKind): void {
    for (const memberId of memberIds) {
      // A copy: a callback may end its stream (and unsubscribe) while we iterate.
      for (const s of (this.subscribers.get(`${tenantId}:${memberId}`) ?? []).slice()) {
        try {
          s.fn(kind);
        } catch {
          // a broken stream must not stop the others
        }
      }
    }
  }

  /** Open streams (tests and metrics). */
  size(): number {
    let n = 0;
    for (const list of this.subscribers.values()) n += list.length;
    return n;
  }
}
