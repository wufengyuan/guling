// Spec 021 AC11 (NFR-SEC-002): SM2SM3 service tokens — header alg fixed by the verifier, r ‖ s signature, tamper and
// cross-algorithm refusal, the suite factory. Synthetic keys only.
import { describe, expect, it } from 'vitest';
import { Ed25519TokenSigner, generateServiceTokenSigner, INTL, serviceTokenSignerFromPem, SM, SM2_ID, Sm2PublicKey, Sm2TokenSigner, TokenError } from '../src/index.ts';

const code = (f: () => unknown) => {
  try {
    f();
    return 'ok';
  } catch (e) {
    return (e as TokenError).code;
  }
};

describe('NFR-SEC-002 SM2SM3 令牌', () => {
  const s = Sm2TokenSigner.generate('data-plane');
  const now = 1_800_000_000;

  it('header alg SM2SM3, 64-byte r ‖ s signature over head.body with the default user id; claims verified', () => {
    const t = s.sign({ sub: 'data-plane', aud: 'server', typ: 'bus' }, 60, now);
    const [head, body, sig] = t.split('.') as [string, string, string];
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({ alg: 'SM2SM3', typ: 'JWT', kid: 'data-plane' });
    expect(Buffer.from(sig, 'base64url').length).toBe(64);
    expect(s.publicKey.verify(SM2_ID.serviceToken, Buffer.from(`${head}.${body}`), Buffer.from(sig, 'base64url'))).toBe(true);
    expect(s.verify(t, { aud: 'server', sub: 'data-plane', typ: 'bus' }, now)).toMatchObject({ sub: 'data-plane', iat: now, exp: now + 60 });
  });

  it('tampering, another key, another kid, expiry and claim mismatches are refused', () => {
    const t = s.sign({ sub: 'data-plane', aud: 'server' }, 60, now);
    const [head, body, sig] = t.split('.') as [string, string, string];
    const flipped = Buffer.from(sig, 'base64url');
    flipped[10]! ^= 1;
    expect(code(() => s.verify(`${head}.${body}.${flipped.toString('base64url')}`, 'server', now))).toBe('signature');
    expect(code(() => s.verify(`${head}.${Buffer.from(JSON.stringify({ sub: 'x', aud: 'server', iat: now, exp: now + 60 })).toString('base64url')}.${sig}`, 'server', now))).toBe('signature');
    expect(code(() => Sm2TokenSigner.generate('data-plane').verify(t, 'server', now))).toBe('signature');
    expect(code(() => Sm2TokenSigner.fromPem('server', undefined, s.publicKey.pem()).verify(t, 'server', now))).toBe('unknown-key');
    expect(code(() => s.verify(t, 'server', now + 61))).toBe('expired');
    expect(code(() => s.verify(t, 'gateway', now))).toBe('audience');
    // Non-canonical or wrong-length signatures.
    expect(code(() => s.verify(`${head}.${body}.${sig}A`, 'server', now))).toBe('signature');
    expect(code(() => s.verify(`${head}.${body}.${sig.slice(0, -2)}`, 'server', now))).toBe('signature');
  });

  it('the verifier fixes the algorithm: an sm verifier refuses EdDSA tokens, an intl verifier SM2SM3 tokens', () => {
    const ed = Ed25519TokenSigner.generate('data-plane');
    const edToken = ed.sign({ sub: 'data-plane', aud: 'server' }, 60, now);
    expect(code(() => s.verify(edToken, 'server', now))).toBe('algorithm');
    expect(code(() => ed.verify(s.sign({ sub: 'data-plane', aud: 'server' }, 60, now), 'server', now))).toBe('algorithm');
    // alg swapped in the header without re-signing.
    const [, body, sig] = edToken.split('.') as [string, string, string];
    const forged = `${Buffer.from(JSON.stringify({ alg: 'SM2SM3', typ: 'JWT', kid: 'data-plane' })).toString('base64url')}.${body}.${sig}`;
    expect(code(() => s.verify(forged, 'server', now))).toBe('signature');
  });

  it('the suite factory: intl → EdDSA, sm → SM2SM3; PEM round trip; a mismatched pair is refused', () => {
    const g = generateServiceTokenSigner(SM, 'server');
    const pem = g.exportPem();
    const back = serviceTokenSignerFromPem(SM, 'server', pem.privatePem, pem.publicPem);
    expect(back).toBeInstanceOf(Sm2TokenSigner);
    expect(back.verify(g.sign({ sub: 'server', aud: 'data-plane' }, 60, now), 'data-plane', now).sub).toBe('server');
    expect(generateServiceTokenSigner(INTL, 'server')).toBeInstanceOf(Ed25519TokenSigner);
    expect(() => serviceTokenSignerFromPem(SM, 'server', pem.privatePem, Sm2TokenSigner.generate('x').exportPem().publicPem)).toThrow();
    expect(() => serviceTokenSignerFromPem(SM, 'server', undefined, Ed25519TokenSigner.generate('x').exportPem().publicPem)).toThrow();
    expect(Sm2PublicKey.fromPem(pem.publicPem).fingerprint()).toMatch(/^[0-9a-f]{64}$/);
  });
});
