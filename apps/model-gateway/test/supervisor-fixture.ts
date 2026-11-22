// Test supervisor (spec 022): the real Supervisor over an in-process scripted backend (markers [[sv:…]], as in
// packages/sim-model). Synthetic data only.
import { testSuite } from '@guling/crypto';
import { scriptedSupervisorReply, Supervisor, type SupervisorBackend } from '@guling/core';

export const TEST_CANARY_SEED = new Uint8Array(32).fill(7);

export function testSupervisor(o: { fail?: boolean; seen?: string[] } = {}): Supervisor {
  const suite = testSuite();
  const backend: SupervisorBackend = {
    async complete(req) {
      if (o.fail === true) throw new Error('supervisor down');
      for (const m of req.user.matchAll(/⟦[0-9a-f]{16}:\d+⟧([\s\S]*?)⟦\//g)) o.seen?.push(m[1]!);
      return scriptedSupervisorReply(req.user, TEST_CANARY_SEED, (k, d) => suite.hmac(k, d)).text;
    },
  };
  return new Supervisor({ backend, canarySeed: TEST_CANARY_SEED, suite, initialServiceMs: 5 });
}
