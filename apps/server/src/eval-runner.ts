// Spec 056 package D: the evaluation runner's adapter over the existing session service. Each case is a normal session of
// the run's initiator: `create` (access, space routes, models, egress gate and audit exactly as for the member), `prompt`
// (the same queue and turn), the stored event stream (the reply), `cancel` on timeout and `close` afterwards. No new egress
// path and no direct kernel or gateway access: everything goes through SessionService.
import type { Principal, SessionService, StoredEvent } from '@guling/core';
import { replyOfTurn, sessionTurnSource, type EvalSessionPort } from '../../../packages/core/src/evaluation/index.ts';

type Sessions = Pick<SessionService, 'create' | 'prompt' | 'cancel' | 'close' | 'get' | 'events'>;

export function sessionEvalPort(sessions: Sessions): EvalSessionPort {
  const stored = sessionTurnSource(sessions);
  return {
    async open(p, input) {
      const s = await sessions.create(p, { spaceId: input.spaceId, purpose: input.purpose, ...(input.preset === undefined ? {} : { preset: input.preset }) });
      return { sessionId: s.id, model: s.model ?? null };
    },
    ask(p: Principal, sessionId: string, prompt: string, timeoutMs: number) {
      return new Promise((resolve) => {
        const seen: StoredEvent[] = [];
        let turnSeq: number | undefined;
        let settled = false;
        const finish = (r: { reply: string } | { failure: 'timeout' | 'turn-failed' | 'session-ended' }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          unsubscribe();
          resolve(r);
        };
        const check = () => {
          // The first user message after subscribing is this case's prompt (a fresh session: nobody else writes to it).
          turnSeq ??= seen.find((e) => e.type === 'user.message')?.seq;
          if (turnSeq === undefined) return;
          const live = replyOfTurn(seen, turnSeq);
          if (live.ended) {
            // The reply is re-read from the stored events (the live stream may carry transient events only).
            const seq = turnSeq;
            void stored.events(p.tenantId, sessionId).then(
              (events) => finish({ reply: replyOfTurn(events, seq).reply || live.reply }),
              () => finish({ reply: live.reply }),
            );
          } else if (live.failed) finish({ failure: 'turn-failed' });
          else if (seen.some((e) => e.type === 'session.closed' || e.type === 'session.interrupted')) finish({ failure: 'session-ended' });
        };
        // Subscribe before prompting so no event of the turn is missed.
        const unsubscribe = sessions.events.subscribe(sessionId, (e) => {
          seen.push(e);
          check();
        });
        const timer = setTimeout(() => {
          void sessions.cancel(p, sessionId).catch(() => undefined);
          finish({ failure: 'timeout' });
        }, timeoutMs);
        timer.unref?.();
        sessions.prompt(p, sessionId, prompt).catch(() => finish({ failure: 'turn-failed' }));
      });
    },
    close: (p, sessionId) => sessions.close(p, sessionId),
  };
}
