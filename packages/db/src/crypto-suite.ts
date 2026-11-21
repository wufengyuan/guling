// Start-up and periodic check of the platform crypto record (spec 021 AC1): the record must exist, equal the process's
// GULING_CRYPTO and, for sm, be finalized; the server also checks the database's SM3 (GB/T 32905 example 1).
import { CryptoSuiteError, type CryptoSuite } from '@guling/crypto';
import type { Database } from './pool.ts';

export interface PlatformSuite {
  suite: 'intl' | 'sm';
  switchedAt: Date | null;
  finalizedAt: Date | null;
}
type Reader = Pick<Database, 'withPlatform'>;

export async function readPlatformSuite(db: Reader): Promise<PlatformSuite | undefined> {
  const { rows } = await db.withPlatform((tx) => tx.query<{ suite: 'intl' | 'sm'; switched_at: Date | null; finalized_at: Date | null }>('select suite, switched_at, finalized_at from platform_crypto_suite'));
  const r = rows[0];
  return r && { suite: r.suite, switchedAt: r.switched_at, finalizedAt: r.finalized_at };
}

const SM3_ABC = '66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0';

/** Throws CryptoSuiteError (`crypto-suite-mismatch` / `crypto-selftest-failed`) naming both values; never a secret. */
export async function assertPlatformSuite(db: Reader, suite: CryptoSuite, o: { checkDatabaseSm3?: boolean } = {}): Promise<PlatformSuite> {
  const p = await readPlatformSuite(db);
  if (p === undefined) throw new CryptoSuiteError('crypto-suite-mismatch', `platform_crypto_suite is missing (GULING_CRYPTO=${suite.id})`);
  if (p.suite !== suite.id) throw new CryptoSuiteError('crypto-suite-mismatch', `platform suite ${p.suite}, GULING_CRYPTO=${suite.id}`);
  if (p.finalizedAt === null) throw new CryptoSuiteError('crypto-suite-mismatch', `platform suite ${p.suite} is not finalized (pnpm crypto:switch-sm --resume)`);
  if (o.checkDatabaseSm3 === true && suite.hash.name === 'sm3') {
    const { rows } = await db.withPlatform((tx) => tx.query<{ h: string }>("select encode(guling_sm3('abc'::bytea), 'hex') as h"));
    if (rows[0]?.h !== SM3_ABC) throw new CryptoSuiteError('crypto-selftest-failed', 'crypto self-test failed: database sm3');
  }
  return p;
}

/** Re-reads every interval (60 s); a mismatch or an unreadable record calls `onMismatch` once (the caller alerts and exits). */
export function watchPlatformSuite(db: Reader, suite: CryptoSuite, onMismatch: (error: Error) => void, intervalMs = 60_000): () => void {
  let done = false;
  const timer = setInterval(() => {
    assertPlatformSuite(db, suite).catch((error: unknown) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      onMismatch(error instanceof Error ? error : new Error(String(error)));
    });
  }, intervalMs);
  timer.unref();
  return () => {
    done = true;
    clearInterval(timer);
  };
}

/**
 * The common start-up step of every service that uses the suite (spec 021 AC1 / AC13): GULING_CRYPTO, self-test, the
 * platform record (and the database SM3 for the server), the 60-second re-read (when `onMismatch` is given), and the
 * one-time notice of the provider and "software implementation, not a certified module" under sm. Throws on refusal.
 */
export async function startCryptoSuite(
  db: Reader,
  env: NodeJS.ProcessEnv,
  o: { log: (e: Record<string, unknown>) => void; provider: string; checkDatabaseSm3?: boolean; onMismatch?: (error: Error) => void },
): Promise<{ suite: CryptoSuite; platform: PlatformSuite; stop: () => void }> {
  const { runSelfTest, suiteFromEnv } = await import('@guling/crypto');
  const suite = suiteFromEnv(env);
  runSelfTest(suite);
  const platform = await assertPlatformSuite(db, suite, { checkDatabaseSm3: o.checkDatabaseSm3 === true });
  if (suite.passwordScheme === 'pbkdf2-sm3') o.log({ level: 'warn', event: 'crypto.software-implementation', suite: suite.id, provider: o.provider, message: '国密算法为软件实现，不是经认证的密码模块' });
  const stop = o.onMismatch === undefined ? () => undefined : watchPlatformSuite(db, suite, o.onMismatch);
  return { suite, platform, stop };
}
