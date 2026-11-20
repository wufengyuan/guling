// Relay stamps (spec 039 design 6; from the PX-E13 prototype `experiments/px-gates/host/stamp.ts`). Each request the
// relay forwards carries `X-Guling-Stamp: <base64url(payload JSON)>.<base64url(Ed25519 signature)>`, binding the host,
// its pinned tenant, the instance, method, raw request target, body digest, a 16-byte nonce and the issue time.
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

export const STAMP_HEADER = 'x-guling-stamp';
export const STAMP_TTL_MS = 30_000;
export const STAMP_SKEW_MS = 2_000;
export const STAMP_MAX_LENGTH = 2048;

export interface StampClaims {
  v: 1;
  host: string;
  tenant: string;
  inst: string;
  m: string;
  p: string;
  /** SHA-256 of the request body, hex. */
  bd: string;
  /** 16 random bytes, hex. */
  n: string;
  /** Issue time, ms since epoch. */
  iat: number;
  /**
   * Package-source view (spec 040 AC4, `pkg` upstream only): the archive SHA-256s of this preparation, sorted, unique,
   * ≤ 64. Model gateway and data plane refuse any stamp carrying it.
   */
  vw?: string[];
  /** Profile generation of the preparation (with `vw`). */
  gen?: number;
  /**
   * Spec 043 AC5: the kind of package view (`pkg` upstream only, always present there): `prep` — a preparation's view (with
   * `vw` and `gen`); `author` — an authoring instance's (or its packing sandbox's) author view, computed by the package
   * source from the database (never `vw` or `gen`).
   */
  vk?: 'prep' | 'author';
}

/** The view part of a `pkg` stamp. */
export type StampView = { vk: 'prep'; vw: string[]; gen: number } | { vk: 'author' };

export const STAMP_VIEW_MAX = 64;

export interface StampKey {
  keyId: string;
  privateKey: KeyObject;
  publicKeyPem: string;
}

/** A fresh Ed25519 key; the host process generates one per start and never exports the private half. */
export function newStampKey(): StampKey {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { keyId: createHash('sha256').update(publicKeyPem).digest('base64url').slice(0, 16), privateKey, publicKeyPem };
}

export const sha256Hex = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const b64u = (b: Uint8Array | string) => Buffer.from(b).toString('base64url');

export function signStamp(key: StampKey, claims: Omit<StampClaims, 'v' | 'n' | 'iat' | 'bd' | 'vw' | 'gen' | 'vk'> & { body: Uint8Array; now?: number; nonce?: string; view?: StampView }): string {
  if (claims.view !== undefined && claims.view.vk === 'prep' && !validView(claims.view.vw, claims.view.gen)) throw new Error('stamp view must be sorted unique sha256 hex (≤ 64) with a generation ≥ 1');
  if (claims.view !== undefined && claims.view.vk !== 'prep' && claims.view.vk !== 'author') throw new Error('stamp view kind');
  const payload: StampClaims = {
    v: 1,
    host: claims.host,
    tenant: claims.tenant,
    inst: claims.inst,
    m: claims.m,
    p: claims.p,
    bd: sha256Hex(claims.body),
    n: claims.nonce ?? randomBytes(16).toString('hex'),
    iat: claims.now ?? Date.now(),
    ...(claims.view === undefined ? {} : claims.view.vk === 'prep' ? { vk: 'prep' as const, vw: [...claims.view.vw], gen: claims.view.gen } : { vk: 'author' as const }),
  };
  const enc = b64u(JSON.stringify(payload));
  return `${enc}.${b64u(sign(null, Buffer.from(enc), key.privateKey))}`;
}

const HOST = /^[a-z0-9][a-z0-9-]{2,62}$/;
const SHA = /^[0-9a-f]{64}$/;

/** A view claim is well formed: ≤ 64 sha256 hex strings, strictly ascending (sorted and unique), generation ≥ 1. */
export function validView(vw: unknown, gen: unknown): boolean {
  if (!Array.isArray(vw) || vw.length > STAMP_VIEW_MAX || typeof gen !== 'number' || !Number.isSafeInteger(gen) || gen < 1) return false;
  for (let i = 0; i < vw.length; i++) if (typeof vw[i] !== 'string' || !SHA.test(vw[i]) || (i > 0 && !(vw[i - 1] < vw[i]))) return false;
  return true;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const B64U = /^[A-Za-z0-9_-]+$/;

export interface ParsedStamp {
  encoded: string;
  signature: Buffer;
  claims: StampClaims;
}

/** Strict parse: exactly two base64url parts, a JSON object with exactly the claim keys and well-formed values. */
export function parseStamp(stamp: string): ParsedStamp | undefined {
  if (stamp.length === 0 || stamp.length > STAMP_MAX_LENGTH) return undefined;
  const parts = stamp.split('.');
  if (parts.length !== 2 || !B64U.test(parts[0]!) || !B64U.test(parts[1]!)) return undefined;
  let c: Record<string, unknown>;
  try {
    c = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (c === null || typeof c !== 'object' || Array.isArray(c)) return undefined;
  const keys = Object.keys(c).toSorted().join(',');
  // Spec 043 AC5: a view claim always names its kind; `prep` carries the view and generation, `author` neither.
  const prep = keys === 'bd,gen,host,iat,inst,m,n,p,tenant,v,vk,vw';
  const author = keys === 'bd,host,iat,inst,m,n,p,tenant,v,vk';
  if (keys !== 'bd,host,iat,inst,m,n,p,tenant,v' && !prep && !author) return undefined;
  if (prep && (c.vk !== 'prep' || !validView(c.vw, c.gen))) return undefined;
  if (author && c.vk !== 'author') return undefined;
  const str = (k: string) => typeof c[k] === 'string';
  if (c.v !== 1 || !str('host') || !str('tenant') || !str('inst') || !str('m') || !str('p') || !str('bd') || !str('n')) return undefined;
  if (!HOST.test(c.host as string) || !UUID.test(c.tenant as string) || !HOST.test(c.inst as string)) return undefined;
  if (!/^[0-9a-f]{64}$/.test(c.bd as string) || !/^[0-9a-f]{32}$/.test(c.n as string)) return undefined;
  if (typeof c.iat !== 'number' || !Number.isSafeInteger(c.iat)) return undefined;
  const signature = Buffer.from(parts[1]!, 'base64url');
  if (signature.length !== 64) return undefined;
  return { encoded: parts[0]!, signature, claims: c as unknown as StampClaims };
}
