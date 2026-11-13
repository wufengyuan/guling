// Service tokens between platform services (ADR-0010: never enter the kernel). JWS compact, EdDSA.
// The `ServiceTokenSigner` interface lets step 4.3 add an SM2 implementation without changing callers.
import { generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';

export type TokenErrorCode = 'malformed' | 'algorithm' | 'unknown-key' | 'signature' | 'expired' | 'audience';

const MESSAGES: Record<TokenErrorCode, string> = {
  malformed: '令牌格式错误',
  algorithm: '令牌算法不被接受',
  'unknown-key': '未知的令牌密钥',
  signature: '令牌签名无效',
  expired: '令牌已过期',
  audience: '令牌受众不符',
};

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
  verify(token: string, audience: string, now?: number): VerifiedClaims;
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const nowSeconds = () => Math.floor(Date.now() / 1000);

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

  sign(claims: ServiceClaims, ttlSeconds: number, now = nowSeconds()): string {
    if (this.privateKey === undefined) throw new Error('verify-only signer');
    const head = b64({ alg: 'EdDSA', typ: 'JWT', kid: this.kid });
    const body = b64({ ...claims, iat: now, exp: now + ttlSeconds });
    const signature = sign(null, Buffer.from(`${head}.${body}`), this.privateKey).toString('base64url');
    return `${head}.${body}.${signature}`;
  }

  verify(token: string, audience: string, now = nowSeconds()): VerifiedClaims {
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
    if (header.alg !== 'EdDSA') throw new TokenError('algorithm');
    if (header.kid !== this.kid) throw new TokenError('unknown-key');
    if (!verify(null, Buffer.from(`${head}.${body}`), this.publicKey, Buffer.from(signature, 'base64url'))) throw new TokenError('signature');
    if (typeof claims.exp !== 'number' || claims.exp <= now) throw new TokenError('expired');
    if (claims.aud !== audience) throw new TokenError('audience');
    return claims;
  }
}
