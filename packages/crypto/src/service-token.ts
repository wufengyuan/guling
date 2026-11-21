// Service tokens between platform services (ADR-0010: never enter the kernel). JWS compact: EdDSA (intl) or SM2SM3
// (sm, spec 021 AC11: SM2 with SM3 and the default user id, signature r ‖ s). The verifier fixes the algorithm; the
// token's header never chooses it, so an sm verifier refuses EdDSA and the other way round.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { SM2_ID, Sm2PrivateKey, Sm2PublicKey } from './sm2.ts';
import type { CryptoSuite } from './suite.ts';

export type TokenErrorCode = 'malformed' | 'algorithm' | 'unknown-key' | 'signature' | 'expired' | 'audience' | 'subject' | 'type' | 'lifetime';

const MESSAGES: Record<TokenErrorCode, string> = {
  malformed: '令牌格式错误',
  algorithm: '令牌算法不被接受',
  'unknown-key': '未知的令牌密钥',
  signature: '令牌签名无效',
  expired: '令牌已过期',
  audience: '令牌受众不符',
  subject: '令牌签发方不符',
  type: '令牌类型不符',
  lifetime: '令牌有效期不被接受',
};

/** Service tokens are short-lived: a longer one is refused even with a valid signature. */
export const MAX_TOKEN_TTL_SECONDS = 300;
const CLOCK_SKEW_SECONDS = 30;

/** What a verifier requires: the audience always; subject and type when given (spec 010: all three for services). */
export interface TokenExpectation {
  aud: string;
  sub?: string;
  typ?: string;
}

export class TokenError extends Error {
  readonly code: TokenErrorCode;
  constructor(code: TokenErrorCode) {
    super(MESSAGES[code]);
    this.name = 'TokenError';
    this.code = code;
  }
}

export interface ServiceClaims {
  sub: string;
  aud: string;
  [key: string]: unknown;
}

export interface VerifiedClaims extends ServiceClaims {
  iat: number;
  exp: number;
}

export interface ServiceTokenSigner {
  readonly kid: string;
  sign(claims: ServiceClaims, ttlSeconds: number, now?: number): string;
  verify(token: string, expect: string | TokenExpectation, now?: number): VerifiedClaims;
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const nowSeconds = () => Math.floor(Date.now() / 1000);
const spki = (k: KeyObject) => k.export({ type: 'spki', format: 'der' });

export class Ed25519TokenSigner implements ServiceTokenSigner {
  readonly kid: string;
  private readonly privateKey: KeyObject | undefined;
  private readonly publicKey: KeyObject;

  constructor(kid: string, privateKey: KeyObject | undefined, publicKey: KeyObject) {
    this.kid = kid;
    this.privateKey = privateKey;
    this.publicKey = publicKey;
  }

  static generate(kid: string): Ed25519TokenSigner {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    return new Ed25519TokenSigner(kid, privateKey, publicKey);
  }

  /** From PEM files (stack secrets). Without the private key the signer can only verify. */
  static fromPem(kid: string, privatePem: string | undefined, publicPem: string): Ed25519TokenSigner {
    const publicKey = createPublicKey(publicPem);
    if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('service token key must be Ed25519');
    if (privatePem === undefined) return new Ed25519TokenSigner(kid, undefined, publicKey);
    const privateKey = createPrivateKey(privatePem);
    if (privateKey.asymmetricKeyType !== 'ed25519' || !spki(createPublicKey(privateKey)).equals(spki(publicKey))) throw new Error('service token key pair mismatch');
    return new Ed25519TokenSigner(kid, privateKey, publicKey);
  }

  /** PEM export (stack key generation and tests). */
  exportPem(): { privatePem: string | undefined; publicPem: string } {
    return {
      privatePem: this.privateKey?.export({ type: 'pkcs8', format: 'pem' }).toString(),
      publicPem: this.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    };
  }

  sign(claims: ServiceClaims, ttlSeconds: number, now = nowSeconds()): string {
    if (this.privateKey === undefined) throw new Error('verify-only signer');
    const key = this.privateKey;
    return signJws('EdDSA', this.kid, claims, ttlSeconds, now, (data) => sign(null, data, key));
  }

  verify(token: string, expect: string | TokenExpectation, now = nowSeconds()): VerifiedClaims {
    return verifyJws(token, expect, now, 'EdDSA', this.kid, (data, sig) => verify(null, data, this.publicKey, sig));
  }
}

function signJws(alg: 'EdDSA' | 'SM2SM3', kid: string, claims: ServiceClaims, ttlSeconds: number, now: number, sig: (data: Buffer) => Buffer): string {
  if (ttlSeconds <= 0 || ttlSeconds > MAX_TOKEN_TTL_SECONDS) throw new Error('service token lifetime out of range');
  const head = b64({ alg, typ: 'JWT', kid });
  const body = b64({ ...claims, iat: now, exp: now + ttlSeconds });
  return `${head}.${body}.${sig(Buffer.from(`${head}.${body}`)).toString('base64url')}`;
}

const B64URL = /^[A-Za-z0-9_-]*$/;
function verifyJws(token: string, expect: string | TokenExpectation, now: number, alg: 'EdDSA' | 'SM2SM3', kid: string, check: (data: Buffer, sig: Buffer) => boolean): VerifiedClaims {
  const want: TokenExpectation = typeof expect === 'string' ? { aud: expect } : expect;
  const parts = token.split('.');
  if (parts.length !== 3) throw new TokenError('malformed');
  const [head, body, signature] = parts as [string, string, string];
  let header: { alg?: unknown; kid?: unknown };
  let claims: VerifiedClaims;
  try {
    header = JSON.parse(Buffer.from(head, 'base64url').toString()) as typeof header;
    claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as VerifiedClaims;
  } catch {
    throw new TokenError('malformed');
  }
  // Algorithm is fixed by the verifier, never taken from the token.
  if (header.alg !== alg) throw new TokenError('algorithm');
  if (header.kid !== kid) throw new TokenError('unknown-key');
  const sig = Buffer.from(signature, 'base64url');
  // SM2SM3: the signature must be the canonical base64url of exactly 64 bytes (r ‖ s).
  if (alg === 'SM2SM3' && (!B64URL.test(signature) || sig.length !== 64 || sig.toString('base64url') !== signature)) throw new TokenError('signature');
  if (!check(Buffer.from(`${head}.${body}`), sig)) throw new TokenError('signature');
  if (typeof claims.exp !== 'number' || claims.exp <= now) throw new TokenError('expired');
  if (typeof claims.iat !== 'number' || claims.iat > now + CLOCK_SKEW_SECONDS || claims.exp - claims.iat > MAX_TOKEN_TTL_SECONDS) throw new TokenError('lifetime');
  if (claims.aud !== want.aud) throw new TokenError('audience');
  if (want.sub !== undefined && claims.sub !== want.sub) throw new TokenError('subject');
  if (want.typ !== undefined && claims.typ !== want.typ) throw new TokenError('type');
  return claims;
}

/** SM2SM3 service tokens (spec 021 AC11): SM2 over SM3 with the default user id; signature r ‖ s (64 bytes). */
export class Sm2TokenSigner implements ServiceTokenSigner {
  readonly kid: string;
  private readonly privateKey: Sm2PrivateKey | undefined;
  readonly publicKey: Sm2PublicKey;

  constructor(kid: string, privateKey: Sm2PrivateKey | undefined, publicKey: Sm2PublicKey) {
    if (privateKey !== undefined && !privateKey.publicKey.point.equals(publicKey.point)) throw new Error('service token key pair mismatch');
    this.kid = kid;
    this.privateKey = privateKey;
    this.publicKey = publicKey;
  }

  static generate(kid: string): Sm2TokenSigner {
    const k = Sm2PrivateKey.generate();
    return new Sm2TokenSigner(kid, k, k.publicKey);
  }

  static fromPem(kid: string, privatePem: string | undefined, publicPem: string): Sm2TokenSigner {
    const publicKey = Sm2PublicKey.fromPem(publicPem);
    return new Sm2TokenSigner(kid, privatePem === undefined ? undefined : Sm2PrivateKey.fromPem(privatePem), publicKey);
  }

  exportPem(): { privatePem: string | undefined; publicPem: string } {
    return { privatePem: this.privateKey?.pem(), publicPem: this.publicKey.pem() };
  }

  sign(claims: ServiceClaims, ttlSeconds: number, now = nowSeconds()): string {
    const key = this.privateKey;
    if (key === undefined) throw new Error('verify-only signer');
    return signJws('SM2SM3', this.kid, claims, ttlSeconds, now, (data) => key.sign(SM2_ID.serviceToken, data));
  }

  verify(token: string, expect: string | TokenExpectation, now = nowSeconds()): VerifiedClaims {
    return verifyJws(token, expect, now, 'SM2SM3', this.kid, (data, sig) => this.publicKey.verify(SM2_ID.serviceToken, data, sig));
  }
}

/** The suite's service-token signer / verifier from PEM (without the private key: verify only). */
export function serviceTokenSignerFromPem(suite: Pick<CryptoSuite, 'serviceTokenAlg'>, kid: string, privatePem: string | undefined, publicPem: string): ServiceTokenSigner & { exportPem(): { privatePem: string | undefined; publicPem: string } } {
  return suite.serviceTokenAlg === 'SM2SM3' ? Sm2TokenSigner.fromPem(kid, privatePem, publicPem) : Ed25519TokenSigner.fromPem(kid, privatePem, publicPem);
}
/** A fresh key pair of the suite's algorithm (tests and local key generation). */
export function generateServiceTokenSigner(suite: Pick<CryptoSuite, 'serviceTokenAlg'>, kid: string): ServiceTokenSigner & { exportPem(): { privatePem: string | undefined; publicPem: string } } {
  return suite.serviceTokenAlg === 'SM2SM3' ? Sm2TokenSigner.generate(kid) : Ed25519TokenSigner.generate(kid);
}

/** The SPKI PEM of a service-token private key (SM2 parsed here: Node cannot name OpenSSL 3's SM2 key type). */
export function servicePublicPem(privatePem: string): string {
  let sm2: Sm2PrivateKey | undefined;
  try {
    sm2 = Sm2PrivateKey.fromPem(privatePem);
  } catch {
    sm2 = undefined;
  }
  return sm2 !== undefined ? sm2.publicKey.pem() : createPublicKey(privatePem).export({ type: 'spki', format: 'pem' }).toString();
}
