// Smoke: the development stack has two personal hosts with a few instances each. The sequential checks that each open
// sessions in a space of their own (one personal instance per check) would exhaust them (429 personal-capacity) long
// before the instances' idle time; such a check releases the capacity after it ran (instances stopped, data kept).
import type { Check } from './check-types.ts';

export function releasingPersonal(check: Check, release: (env: Record<string, string>) => Promise<void>): Check {
  return async (env, ctx) => {
    try {
      return await check(env, ctx);
    } finally {
      await release(env).catch(() => undefined);
    }
  };
}
