// Step 4.3c part 1 (spec 021, 2026-11-16 split): the sm suite is not selectable — `pnpm stack:up` never loads the sm
// OpenBao policy set and the sm-suite secrets commands refuse (crypto.sm-not-enabled) while SM_SUITE_ENABLED is false.
import { describe, expect, it } from 'vitest';
import { SM_SUITE_ENABLED } from '@guling/crypto';
import { assertSmSecretCommandAllowed, isSmSecretCommand, policySetFor } from '../src/crypto-suite.ts';

const refused = expect.objectContaining({ code: 'crypto.sm-not-enabled' });

describe('REQ-OPS-004 第一部分：国密未启用时不加载 sm 策略集、国密密钥命令拒绝', () => {
  it('SM_SUITE_ENABLED is false in part 1', () => {
    expect(SM_SUITE_ENABLED).toBe(false);
  });

  it('stack:up: intl (new or recorded volume) loads the intl set; a recorded or requested sm refuses unless enabled', () => {
    expect(policySetFor(undefined, 'intl')).toBe('openbao/policies');
    expect(policySetFor('intl', 'intl')).toBe('openbao/policies');
    expect(() => policySetFor('sm', 'intl')).toThrow(refused);
    expect(() => policySetFor(undefined, 'sm')).toThrow(refused);
    expect(() => policySetFor('sm', 'sm')).toThrow(refused);
    // Part 2 (enabled): the recorded suite still decides.
    expect(policySetFor('sm', 'intl', true)).toBe('openbao/policies/sm');
    expect(policySetFor('intl', 'sm', true)).toBe('openbao/policies');
  });

  it('secrets: init-sm and every sm rotate / retire target refuse; the intl commands pass', () => {
    for (const [cmd, target] of [
      ['init-sm', ''],
      ['rotate', 'tenant-kek-sm'],
      ['rotate', 'instruction-hmac-sm'],
      ['rotate', 'model-token-sm2'],
      ['rotate', 'checkpoint-sm2'],
      ['retire', 'tenant-kek-sm'],
      ['retire', 'model-token-sm2'],
    ] as const) {
      expect(isSmSecretCommand(cmd, target), `${cmd} ${target}`).toBe(true);
      expect(() => assertSmSecretCommandAllowed(cmd, target), `${cmd} ${target}`).toThrow(refused);
      expect(() => assertSmSecretCommandAllowed(cmd, target, true)).not.toThrow();
    }
    for (const [cmd, target] of [
      ['rotate', 'tenant-kek'],
      ['rotate', 'model-token'],
      ['rotate', 'audit-checkpoint'],
      ['rotate', 'db-guling_app'],
      ['retire', 'tenant-kek'],
      ['retire', 'model-token'],
      ['tenant-keys', ''],
    ] as const) {
      expect(() => assertSmSecretCommandAllowed(cmd, target), `${cmd} ${target}`).not.toThrow();
    }
  });
});
