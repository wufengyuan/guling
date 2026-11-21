// Spec 021 AC9 (REQ-OPS-004): the software KEK gate — three combinations plus the explicit production acceptance.
import { describe, expect, it } from 'vitest';
import { SoftKekRefused, softKekGate } from '@guling/secrets';

const run = (env: Record<string, string | undefined>) => {
  const logs: Record<string, unknown>[] = [];
  try {
    softKekGate(env, (e) => logs.push(e));
    return { ok: true, logs };
  } catch (error) {
    expect(error).toBeInstanceOf(SoftKekRefused);
    return { ok: false, logs };
  }
};

describe('REQ-OPS-004 软件 KEK 闸门', () => {

  it('refused without GULING_ALLOW_SOFT_SM_KEK=1 (any environment)', () => {
    expect(run({ NODE_ENV: 'development' }).ok).toBe(false);
    expect(run({ NODE_ENV: 'development', GULING_ALLOW_SOFT_SM_KEK: 'true' }).ok).toBe(false);
    expect(run({ NODE_ENV: 'production', GULING_ACCEPT_SOFT_SM_KEK_RISK: '1' }).ok).toBe(false);
  });

  it('development / test with the allowance: started with an alert log', () => {
    const r = run({ NODE_ENV: 'test', GULING_ALLOW_SOFT_SM_KEK: '1' });
    expect(r.ok).toBe(true);
    expect(r.logs).toEqual([expect.objectContaining({ level: 'alert', event: 'crypto.soft-kek', production: false })]);
  });

  it('production (NODE_ENV=production or unset) needs GULING_ACCEPT_SOFT_SM_KEK_RISK=1 as well', () => {
    expect(run({ NODE_ENV: 'production', GULING_ALLOW_SOFT_SM_KEK: '1' }).ok).toBe(false);
    expect(run({ GULING_ALLOW_SOFT_SM_KEK: '1' }).ok).toBe(false);
    const r = run({ GULING_ALLOW_SOFT_SM_KEK: '1', GULING_ACCEPT_SOFT_SM_KEK_RISK: '1' });
    expect(r.ok).toBe(true);
    expect(r.logs[0]).toMatchObject({ level: 'alert', production: true });
  });
});
