// pnpm stack:up (spec 021 AC1): crypto_suite_init(<GULING_CRYPTO>) after the migrations, before the first tenant.
// An existing volume keeps its record: the same value is a no-op, another value refuses the start.
import { CryptoSuiteError, SM_NOT_ENABLED_MESSAGE, SM_SUITE_ENABLED } from '@guling/crypto';
import { ownerSql, type Runner } from './openbao.ts';

export function initCryptoSuite(r: Runner, suite: 'intl' | 'sm', log: (s: string) => void = console.log): string {
  const result = ownerSql(r, `select crypto_suite_init('${suite === 'sm' ? 'sm' : 'intl'}');\n`).trim();
  if (result === 'initialised') log(`平台密码套件已初始化：${suite}`);
  return result;
}

/**
 * Step 4.3c part 1 (2026-11-16): the sm suite is not selectable until part 2 (`SM_SUITE_ENABLED`). The OpenBao policy
 * set follows the platform record of an existing volume, else the requested suite; the sm set is loaded only when sm is
 * enabled — a volume recording sm (or a request for sm) refuses the start otherwise (crypto.sm-not-enabled).
 */
export function policySetFor(recorded: 'intl' | 'sm' | undefined, requested: 'intl' | 'sm', enabled: boolean = SM_SUITE_ENABLED): 'openbao/policies' | 'openbao/policies/sm' {
  if ((recorded ?? requested) !== 'sm') return 'openbao/policies';
  if (!enabled) throw new CryptoSuiteError('crypto.sm-not-enabled', SM_NOT_ENABLED_MESSAGE);
  return 'openbao/policies/sm';
}

/** `secrets:` commands that create, rotate or retire sm-suite keys (spec 021); refused until part 2. */
const SM_SECRET_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  'init-sm': [''],
  rotate: ['tenant-kek-sm', 'instruction-hmac-sm', 'model-token-sm2', 'checkpoint-sm2'],
  retire: ['tenant-kek-sm', 'model-token-sm2'],
};

export const isSmSecretCommand = (cmd: string, target: string): boolean => cmd === 'init-sm' || (SM_SECRET_COMMANDS[cmd]?.includes(target) ?? false);

/** Throws crypto.sm-not-enabled for an sm-suite secrets command while the sm suite is not enabled (fail closed). */
export function assertSmSecretCommandAllowed(cmd: string, target: string, enabled: boolean = SM_SUITE_ENABLED): void {
  if (isSmSecretCommand(cmd, target) && !enabled) throw new CryptoSuiteError('crypto.sm-not-enabled', SM_NOT_ENABLED_MESSAGE);
}
