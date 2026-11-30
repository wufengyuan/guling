// Spec 056 package D: the reply of one turn, read from the session's stored events on the server (feedback, artifacts and
// eval runs never trust reply text sent by a client). Mirrors the workbench reducer (timeline/model.ts): a turn starts at
// a `user.message` event (its seq names the turn), `message.delta` text goes to the first open turn, `turn.end` /
// `turn.failed` close it, and a session's terminal event closes every turn.
import { DomainError } from '../errors.ts';
import type { Principal } from '../authz.ts';
import type { Purpose, SessionRecord, StoredEvent } from '../sessions.ts';

export interface TurnReply {
  /** The `user.message` event with this seq exists. */
  found: boolean;
  /** The turn ended normally (`turn.end`); false while open, failed or cut off by the session's end. */
  ended: boolean;
  failed: boolean;
  reply: string;
}

interface OpenTurn {
  seq: number;
  reply: string;
  done: boolean;
  ended: boolean;
  failed: boolean;
}

export function replyOfTurn(events: readonly StoredEvent[], seq: number): TurnReply {
  const turns: OpenTurn[] = [];
  const current = () => turns.find((t) => !t.done) ?? turns.at(-1);
  for (const e of events) {
    switch (e.type) {
      case 'user.message':
        turns.push({ seq: e.seq, reply: '', done: false, ended: false, failed: false });
        break;
      case 'message.delta': {
        const t = current();
        if (t !== undefined && typeof e.payload.text === 'string') t.reply += e.payload.text;
        break;
      }
      case 'turn.end': {
        const t = turns.find((x) => !x.done);
        if (t !== undefined) Object.assign(t, { done: true, ended: true });
        break;
      }
      case 'turn.failed': {
        const t = turns.find((x) => !x.done);
        if (t !== undefined) Object.assign(t, { done: true, failed: true });
        break;
      }
      case 'session.closed':
      case 'session.interrupted':
        for (const t of turns) t.done = true;
        break;
      default:
        break;
    }
  }
  const t = turns.find((x) => x.seq === seq);
  return t === undefined ? { found: false, ended: false, failed: false, reply: '' } : { found: true, ended: t.ended, failed: t.failed, reply: t.reply };
}

/** The caller's own session and its events (the session service decides who may read a session: its owner only). */
export interface SessionTurnSource {
  /** `purpose` (spec 057 P0-3: shares must match the activity's purpose) — absent from sources that do not know it. */
  session(p: Principal, sessionId: string): Promise<{ id: string; spaceId: string; memberId: string; model: string | null; purpose?: Purpose }>;
  events(tenantId: string, sessionId: string): Promise<StoredEvent[]>;
}

/** Every stored event is read in pages; a session longer than this is refused (fail closed, never a partial reply). */
export const MAX_TURN_EVENTS = 50_000;

/** Adapter over the session service (`get` refuses sessions the caller does not own with 404). */
export function sessionTurnSource(sessions: {
  get(p: Principal, sessionId: string): Promise<SessionRecord>;
  events: { after(tenantId: string, sessionId: string, seq: number, limit?: number): Promise<StoredEvent[]> };
}): SessionTurnSource {
  return {
    session: async (p, sessionId) => {
      const s = await sessions.get(p, sessionId);
      return { id: s.id, spaceId: s.spaceId, memberId: s.memberId, model: s.model ?? null, purpose: s.purpose };
    },
    events: async (tenantId, sessionId) => {
      const out: StoredEvent[] = [];
      let after = 0;
      for (;;) {
        const page = await sessions.events.after(tenantId, sessionId, after, 500);
        out.push(...page);
        if (page.length < 500) return out;
        if (out.length >= MAX_TURN_EVENTS) throw new DomainError('invalid', '会话过长，无法读取该轮回复', { publicCode: 'invalid' });
        after = page.at(-1)!.seq;
      }
    },
  };
}
