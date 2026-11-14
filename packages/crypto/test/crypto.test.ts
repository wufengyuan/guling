import { describe, expect, it } from 'vitest';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { DUMMY_PASSWORD_HASH, Ed25519TokenSigner, TokenError, hashPassword, randomToken, sha256Hex, verifyPassword } from '../src/index.ts';

describe('NFR-SEC-002 随机令牌与哈希', () => {
  it('creates prefixed 256-bit tokens that never repeat', () => {
    const a = randomToken('gls');
    expect(a).toMatch(/^gls_[A-Za-z0-9_-]{43}$/);
    expect(new Set(Array.from({ length: 200 }, () => randomToken('gls'))).size).toBe(200);
  });
  it('hashes deterministically', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('REQ-TEN-003 密码哈希', () => {
  it('verifies the right password only, with salted encodings', async () => {
    const h1 = await hashPassword('正确的马电池钉');
    const h2 = await hashPassword('正确的马电池钉');
    expect(h1).not.toBe(h2);
    expect(h1).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(await verifyPassword('正确的马电池钉', h1)).toBe(true);
    expect(await verifyPassword('wrong', h1)).toBe(false);
  });
  it('treats malformed hashes as a mismatch and offers a dummy hash for unknown accounts', async () => {
    expect(await verifyPassword('x', 'garbage')).toBe(false);
    expect(await verifyPassword('anything', DUMMY_PASSWORD_HASH)).toBe(false);
  });
});

describe('NFR-SEC-002 服务令牌（EdDSA）', () => {
  const signer = Ed25519TokenSigner.generate('k1');
  const now = 1_800_000_000;

  it('round-trips claims for the right audience', () => {
    const token = signer.sign({ sub: 'server', aud: 'data-plane', scope: 'tool-bus' }, 300, now);
    expect(signer.verify(token, 'data-plane', now + 10)).toMatchObject({ sub: 'server', aud: 'data-plane', scope: 'tool-bus', iat: now, exp: now + 300 });
  });

  it.each([
    ['expired', (t: string) => t, 'data-plane', now + 301, 'expired'],
    ['wrong audience', (t: string) => t, 'model-gateway', now + 1, 'audience'],
    ['tampered payload', (t: string) => { const [h, p, s] = t.split('.'); const claims = JSON.parse(Buffer.from(p!, 'base64url').toString()) as Record<string, unknown>; claims.scope = 'admin'; return [h, Buffer.from(JSON.stringify(claims)).toString('base64url'), s].join('.'); }, 'data-plane', now + 1, 'signature'],
    ['alg none', (t: string) => { const [, p] = t.split('.'); return [Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT', kid: 'k1' })).toString('base64url'), p, ''].join('.'); }, 'data-plane', now + 1, 'algorithm'],
    ['malformed', () => 'not.a.token.at.all', 'data-plane', now + 1, 'malformed'],
  ])('rejects a %s token', (_name, mutate, aud, at, code) => {
    const token = mutate(signer.sign({ sub: 'server', aud: 'data-plane' }, 300, now));
    try {
      signer.verify(token, aud, at);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(TokenError);
      expect((error as TokenError).code).toBe(code);
    }
  });

  it('rejects tokens signed by another key or kid', () => {
    const other = Ed25519TokenSigner.generate('k1');
    const token = other.sign({ sub: 's', aud: 'data-plane' }, 60, now);
    expect(() => signer.verify(token, 'data-plane', now)).toThrow(TokenError);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const k2 = new Ed25519TokenSigner('k2', privateKey, publicKey);
    expect(() => signer.verify(k2.sign({ sub: 's', aud: 'data-plane' }, 60, now), 'data-plane', now)).toThrow(/未知/);
  });
});

describe('NFR-SEC-002 服务令牌：受众、签发方与类型同时校验（规格 010 AC6）', () => {
  it('rejects a token whose subject or type differs, even with the right audience', () => {
    const signer = Ed25519TokenSigner.generate('dp-1');
    const token = signer.sign({ sub: 'data-plane', aud: 'guling-server', typ: 'connector' }, 60);
    expect(() => signer.verify(token, { aud: 'guling-server', sub: 'data-plane', typ: 'internal' })).toThrow(expect.objectContaining({ code: 'type' }));
    expect(() => signer.verify(token, { aud: 'guling-server', sub: 'evil', typ: 'connector' })).toThrow(expect.objectContaining({ code: 'subject' }));
    expect(signer.verify(token, { aud: 'guling-server', sub: 'data-plane', typ: 'connector' }).typ).toBe('connector');
  });

  it('loads keys from PEM; a public-only signer verifies but cannot sign', () => {
    const { privatePem, publicPem } = Ed25519TokenSigner.generate('k').exportPem();
    const full = Ed25519TokenSigner.fromPem('k', privatePem, publicPem);
    const verifyOnly = Ed25519TokenSigner.fromPem('k', undefined, publicPem);
    const token = full.sign({ sub: 's', aud: 'a' }, 60);
    expect(verifyOnly.verify(token, 'a').sub).toBe('s');
    expect(() => verifyOnly.sign({ sub: 's', aud: 'a' }, 60)).toThrow();
    const other = Ed25519TokenSigner.generate('k').exportPem();
    expect(() => Ed25519TokenSigner.fromPem('k', other.privatePem, publicPem)).toThrow(/mismatch/);
  });

  it('refuses long-lived or future-dated tokens even when the signature is valid; will not sign them either', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const s = new Ed25519TokenSigner('k', privateKey, publicKey);
    const forge = (iat: number, exp: number) => {
      const head = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: 'k' })).toString('base64url');
      const body = Buffer.from(JSON.stringify({ sub: 's', aud: 'a', iat, exp })).toString('base64url');
      return `${head}.${body}.${cryptoSign(null, Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
    };
    const now = 1_800_000_000;
    expect(s.verify(forge(now, now + 300), 'a', now).sub).toBe('s');
    expect(() => s.verify(forge(now, now + 86_400), 'a', now)).toThrow(expect.objectContaining({ code: 'lifetime' }));
    expect(() => s.verify(forge(now + 120, now + 180), 'a', now)).toThrow(expect.objectContaining({ code: 'lifetime' }));
    expect(() => s.sign({ sub: 's', aud: 'a' }, 3600)).toThrow();
  });
});
