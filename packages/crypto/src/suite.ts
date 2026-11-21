// The deployment's crypto suite (spec 021 AC1, ADR-0026): `intl` (default) or `sm`, chosen by GULING_CRYPTO and checked
// against the platform record at start-up. Business code takes primitives and formats from the suite and branches on
// its capabilities (checkpointVersion, columnAlg, handleScheme …), never on its name.
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, type BinaryLike } from 'node:crypto';
import { aead2Open, aead2Seal } from './aead2.ts';
import { hkdfSm3, hmacSm3, sm3 } from './sm-primitives.ts';

export type SuiteId = 'intl' | 'sm';
export type HashName = 'sha256' | 'sm3';

export interface HashFn {
  readonly name: HashName;
  digest(data: BinaryLike): Buffer;
  hex(data: BinaryLike): string;
}
export interface AeadFn {
  readonly name: 'aes-256-gcm' | 'sm4-ctr-hmac-sm3';
  /** 32-byte key; output nonce ‖ ct ‖ tag. */
  seal(key: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Buffer;
  open(key: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Buffer;
}

export interface CryptoSuite {
  /** Logs, start-up checks and tests only. */
  readonly id: SuiteId;
  readonly hash: HashFn;
  hmac(key: BinaryLike, data: BinaryLike): Buffer;
  hkdf(ikm: Uint8Array, salt: Uint8Array, info: string, length: number): Buffer;
  readonly columnAlg: 1 | 2;
  readonly aead: AeadFn;
  readonly checkpoint: { readonly version: 2 | 3; readonly sigAlg: 'Ed25519' | 'SM2'; readonly hashAlg: HashName };
  readonly handleScheme: 1 | 2;
  readonly credentialPrefixes: { readonly webSession: 'gws' | 'gws2'; readonly kernel: 'gls' | 'gls2' };
  readonly packageFormat: 'guling-forensic-package-v1' | 'guling-forensic-package-v2';
  readonly serviceTokenAlg: 'EdDSA' | 'SM2SM3';
  /** Relay stamp version = its algorithm identifier (spec 021 table A A1 / A2): 1 Ed25519 + SHA-256; 2 SM2 + SM3. */
  readonly stampVersion: 1 | 2;
  readonly modelToken: { readonly prefix: 'glm3_' | 'glm4_'; readonly keyAlg: 'ed25519' | 'sm2' };
  readonly passwordScheme: 'scrypt' | 'pbkdf2-sm3';
  /** OIDC state cookie prefix (spec 016 / 021). */
  readonly stateCookie: 'v1.' | 'v2.';
  /** What the console shows (GET /api/admin/crypto). */
  readonly algorithms: { readonly signature: 'Ed25519' | 'SM2'; readonly hash: HashName; readonly cipher: AeadFn['name'] };
  /** The start-up known-answer self-test runs (sm: the self-implemented and OpenSSL SM primitives). */
  readonly selfTest: boolean;
}

const sha256: HashFn = { name: 'sha256', digest: (d) => createHash('sha256').update(d).digest(), hex: (d) => createHash('sha256').update(d).digest('hex') };
const sm3Fn: HashFn = { name: 'sm3', digest: (d) => sm3(d), hex: (d) => sm3(d).toString('hex') };

const aesGcm: AeadFn = {
  name: 'aes-256-gcm',
  seal(key, aad, pt) {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(aad);
    const ct = Buffer.concat([c.update(pt), c.final()]);
    return Buffer.concat([iv, ct, c.getAuthTag()]);
  },
  open(key, aad, sealed) {
    if (sealed.length < 28) throw new Error('aes-256-gcm: too short');
    const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
    d.setAAD(aad);
    d.setAuthTag(sealed.subarray(sealed.length - 16));
    return Buffer.concat([d.update(sealed.subarray(12, sealed.length - 16)), d.final()]);
  },
};
const sm4Aead: AeadFn = { name: 'sm4-ctr-hmac-sm3', seal: (k, aad, pt) => aead2Seal(k, aad, pt), open: (k, aad, s) => aead2Open(k, aad, s) };

export const INTL: CryptoSuite = Object.freeze({
  id: 'intl',
  hash: sha256,
  hmac: (key, data) => createHmac('sha256', key).update(data).digest(),
  hkdf: (ikm, salt, info, length) => Buffer.from(hkdfSync('sha256', ikm, salt, info, length)),
  columnAlg: 1,
  aead: aesGcm,
  checkpoint: { version: 2, sigAlg: 'Ed25519', hashAlg: 'sha256' },
  handleScheme: 1,
  credentialPrefixes: { webSession: 'gws', kernel: 'gls' },
  packageFormat: 'guling-forensic-package-v1',
  serviceTokenAlg: 'EdDSA',
  stampVersion: 1,
  modelToken: { prefix: 'glm3_', keyAlg: 'ed25519' },
  passwordScheme: 'scrypt',
  stateCookie: 'v1.',
  algorithms: { signature: 'Ed25519', hash: 'sha256', cipher: 'aes-256-gcm' },
  selfTest: false,
} satisfies CryptoSuite);

export const SM: CryptoSuite = Object.freeze({
  id: 'sm',
  hash: sm3Fn,
  hmac: (key, data) => hmacSm3(key, data),
  hkdf: (ikm, salt, info, length) => hkdfSm3(ikm, salt, info, length),
  columnAlg: 2,
  aead: sm4Aead,
  checkpoint: { version: 3, sigAlg: 'SM2', hashAlg: 'sm3' },
  handleScheme: 2,
  credentialPrefixes: { webSession: 'gws2', kernel: 'gls2' },
  packageFormat: 'guling-forensic-package-v2',
  serviceTokenAlg: 'SM2SM3',
  stampVersion: 2,
  modelToken: { prefix: 'glm4_', keyAlg: 'sm2' },
  passwordScheme: 'pbkdf2-sm3',
  stateCookie: 'v2.',
  algorithms: { signature: 'SM2', hash: 'sm3', cipher: 'sm4-ctr-hmac-sm3' },
  selfTest: true,
} satisfies CryptoSuite);

export class CryptoSuiteError extends Error {
  override name = 'CryptoSuiteError';
  readonly code: 'crypto-suite-unknown' | 'crypto-suite-mismatch' | 'crypto-selftest-failed' | 'crypto.sm-not-enabled';
  constructor(code: CryptoSuiteError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

export function suiteById(id: string): CryptoSuite {
  if (id === 'intl') return INTL;
  if (id === 'sm') return SM;
  throw new CryptoSuiteError('crypto-suite-unknown', `GULING_CRYPTO must be intl or sm (got ${JSON.stringify(id).slice(0, 20)})`);
}
/**
 * Step 4.3c is split (2026-11-16): part 1 delivers the SM primitives, formats and adapters behind the CryptoSuite
 * abstraction, unit-tested but not selectable; the switch, the full sm test run and the sm stack are part 2. Until then
 * GULING_CRYPTO=sm refuses to start (fail closed). Flip this only together with part 2.
 */
export const SM_SUITE_ENABLED = false;
export const SM_NOT_ENABLED_MESSAGE = '国密模式尚未启用（4.3c 第二部分）';

/** GULING_CRYPTO: intl (default); sm is refused while SM_SUITE_ENABLED is false; anything else throws (refuse to start). */
export function suiteFromEnv(env: NodeJS.ProcessEnv, enabled = SM_SUITE_ENABLED): CryptoSuite {
  const suite = suiteById(env.GULING_CRYPTO ?? 'intl');
  if (suite.id === 'sm' && !enabled) throw new CryptoSuiteError('crypto.sm-not-enabled', SM_NOT_ENABLED_MESSAGE);
  return suite;
}

/** Test helpers (spec 021 T014): the suite the test run selects with GULING_CRYPTO (default intl). */
export const testSuite = (): CryptoSuite => suiteFromEnv(process.env);

/** The hash a stored credential uses, by its prefix (gws2_ / gls2_ → SM3; gws_ / gls_ → SHA-256). */
export function credentialHash(token: string): string {
  return (/^g[wl]s2_/.test(token) ? sm3Fn : sha256).hex(token);
}
/** Prefixes a suite accepts for presented credentials: intl only the old ones; sm both (old ones: database-enforced window). */
export function acceptsCredential(suite: CryptoSuite, token: string, kind: 'webSession' | 'kernel'): boolean {
  const old = kind === 'webSession' ? 'gws_' : 'gls_';
  const now = `${suite.credentialPrefixes[kind]}_`;
  return token.startsWith(now) || (now !== old && token.startsWith(old));
}
