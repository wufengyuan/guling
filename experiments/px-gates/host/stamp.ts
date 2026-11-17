// PX-E13 prototype (NOT product): per-request stamps signed by the runtime host's Ed25519 key (ADR-0044 "中继").
// Payload binds instance, tenant, host, method, path, body digest, nonce and issue time; validity <= 30 s.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto';

export const STAMP_HEADER = 'x-guling-stamp';
export const STAMP_TTL_MS = 30_000;

export interface StampPayload {
  v: 1;
  host: string; // runtime host id
  tenant: string; // tenant the host is currently pinned to
  inst: string; // instance id
  m: string; // method
  p: string; // path (request-target)
  bd: string; // sha256 of the request body (hex)
  n: string; // nonce
  iat: number; // ms since epoch
}

export interface HostKey {
  hostId: string;
  tenant: string;
  privateKey: KeyObject;
  publicKeyPem: string;
}

export function newHostKey(hostId: string, tenant: string): HostKey {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { hostId, tenant, privateKey, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
}

export function hostKeyFromPem(hostId: string, tenant: string, privatePem: string): HostKey {
  const privateKey = createPrivateKey(privatePem);
  return { hostId, tenant, privateKey, publicKeyPem: createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString() };
}

export const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function makeStamp(key: HostKey, inst: string, method: string, path: string, body: Buffer, now = Date.now(), nonce = randomBytes(16).toString('hex')): string {
  const payload: StampPayload = { v: 1, host: key.hostId, tenant: key.tenant, inst, m: method, p: path, bd: sha256(body), n: nonce, iat: now };
  const enc = b64u(JSON.stringify(payload));
  return `${enc}.${b64u(sign(null, Buffer.from(enc), key.privateKey))}`;
}

/** Upstream registry entry: "host -> currently pinned tenant -> current public key" (ADR-0044). */
export interface HostRegistration { tenant: string; publicKeyPem: string }
/** What the upstream knows about a credential (model key or session credential). */
export interface CredentialInfo { inst: string; tenant: string }

export type VerifyResult = { ok: true; payload: StampPayload } | { ok: false; reason: string };

export class StampVerifier {
  private readonly seen = new Map<string, number>();
  private readonly hosts: Map<string, HostRegistration>;
  private readonly ttlMs: number;
  constructor(hosts: Map<string, HostRegistration>, ttlMs = STAMP_TTL_MS) { this.hosts = hosts; this.ttlMs = ttlMs; }

  verify(stamp: string | undefined, cred: CredentialInfo | undefined, method: string, path: string, body: Buffer, now = Date.now()): VerifyResult {
    if (!cred) return { ok: false, reason: 'unknown-credential' };
    if (!stamp) return { ok: false, reason: 'missing-stamp' };
    const [enc, sig, extra] = stamp.split('.');
    if (!enc || !sig || extra !== undefined) return { ok: false, reason: 'malformed-stamp' };
    let payload: StampPayload;
    try {
      payload = JSON.parse(Buffer.from(enc, 'base64url').toString('utf8')) as StampPayload;
    } catch {
      return { ok: false, reason: 'malformed-stamp' };
    }
    const reg = this.hosts.get(payload.host);
    if (!reg) return { ok: false, reason: 'unknown-host' };
    let good = false;
    try {
      good = verify(null, Buffer.from(enc), createPublicKey(reg.publicKeyPem), Buffer.from(sig, 'base64url'));
    } catch {
      good = false;
    }
    if (!good) return { ok: false, reason: 'bad-signature' };
    if (payload.tenant !== reg.tenant) return { ok: false, reason: 'host-not-pinned-to-tenant' };
    if (cred.tenant !== reg.tenant) return { ok: false, reason: 'credential-tenant-mismatch' };
    if (payload.inst !== cred.inst) return { ok: false, reason: 'instance-mismatch' };
    if (payload.m !== method || payload.p !== path) return { ok: false, reason: 'method-path-mismatch' };
    if (payload.bd !== sha256(body)) return { ok: false, reason: 'body-digest-mismatch' };
    if (typeof payload.iat !== 'number' || now - payload.iat > this.ttlMs || payload.iat - now > 2_000) return { ok: false, reason: 'expired' };
    for (const [n, exp] of this.seen) if (exp < now) this.seen.delete(n);
    const nk = `${payload.host}:${payload.n}`;
    if (this.seen.has(nk)) return { ok: false, reason: 'replayed-nonce' };
    this.seen.set(nk, payload.iat + this.ttlMs);
    return { ok: true, payload };
  }
}
