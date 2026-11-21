// Upstream stamp verification (spec 039 design 6, AC5). Order: format, registration, signature, TLS client host,
// tenant (registration = payload = credential), instance and the instance row's host, method / raw target / body,
// issue time, and finally the shared nonce. Any mismatch is 403; an unavailable registry or nonce store is 503.
import { stampBodyDigest, verifyStampSignature, type StampVersion } from '@guling/crypto';
import { parseStamp, STAMP_SKEW_MS, STAMP_TTL_MS, type StampClaims } from './stamp.ts';

export interface HostRegistration {
  tenantId: string;
  hostClass: string;
  publicKeyPem: string;
  keyId: string;
}

export interface HostRegistry {
  /** The current pin of `host`, or undefined when the host is not registered. Throws when unavailable. */
  lookup(host: string): Promise<HostRegistration | undefined>;
}

export interface NonceStore {
  /** true: first use; false: replay. Throws when the store is unavailable (fail closed: 503). */
  claim(host: string, nonce: string): Promise<boolean>;
}

/** What the upstream resolved from the instance credential (model key or session credential). */
export interface CredentialFacts {
  tenantId: string;
  instanceId: string;
  /** `kernel_instances.host_id` of the credential's instance. */
  hostId: string | null;
}

export interface VerifyContext {
  credential: CredentialFacts;
  method: string;
  /** The raw request target as received (`req.url`), never normalised. */
  rawTarget: string;
  body: Uint8Array;
  /** SAN of the verified TLS client certificate. */
  tlsClientHost: string;
  now: number;
  /**
   * Spec 040 AC4 / spec 043 AC5: only the package source expects a view claim (`'pkg'`: a `vk` of `prep` with `vw` + `gen`,
   * or `author`); everywhere else (`'none'`, the default) a stamp carrying one is refused (`stamp-invalid`).
   */
  expectView?: 'none' | 'pkg';
  /**
   * Host classes this listener accepts (ADR-0043 listener classes; spec 043 AC2): `['personal']` by default; the authoring
   * listeners accept only `['personal-nonprod']`.
   */
  hostClasses?: readonly string[];
}

export type StampCode = 'stamp-missing' | 'stamp-invalid' | 'stamp-replayed' | 'stamp-host-mismatch' | 'stamp-target-mismatch' | 'stamp-store-unavailable';
export type StampVerdict = { ok: true; claims: StampClaims } | { ok: false; status: 403 | 503; code: StampCode; reason: string };

const deny = (code: StampCode, reason: string): StampVerdict => ({ ok: false, status: 403, code, reason });
const unavailable = (reason: string): StampVerdict => ({ ok: false, status: 503, code: 'stamp-store-unavailable', reason });

/** intl: only v 1 stamps (spec 021 A1); a listener passes `Verifiers.stampVersions` of its suite. */
const INTL_STAMP_VERSIONS: ReadonlySet<StampVersion> = new Set<StampVersion>([1]);

/**
 * `deps.versions`: the stamp versions (= algorithms) this verifier's suite allows (`verifiersFor(suite).stampVersions`);
 * the stamp's own `v` selects the algorithm and must be in the set — never retried with another (spec 021 AC5).
 */
export async function verifyStamp(stamp: string | undefined, ctx: VerifyContext, deps: { hosts: HostRegistry; nonces: NonceStore; versions?: ReadonlySet<StampVersion> }): Promise<StampVerdict> {
  if (stamp === undefined || stamp === '') return deny('stamp-missing', 'missing');
  const parsed = parseStamp(stamp);
  if (!parsed) return deny('stamp-invalid', 'malformed');
  const c = parsed.claims;
  if (!(deps.versions ?? INTL_STAMP_VERSIONS).has(c.v)) return deny('stamp-invalid', 'version-not-allowed');
  const hasView = c.vw !== undefined || c.gen !== undefined || c.vk !== undefined;
  if (hasView !== (ctx.expectView === 'pkg')) return deny('stamp-invalid', hasView ? 'view-not-allowed' : 'view-missing');
  let reg: HostRegistration | undefined;
  try {
    reg = await deps.hosts.lookup(c.host);
  } catch {
    return unavailable('registry-unavailable');
  }
  if (!reg || !(ctx.hostClasses ?? ['personal']).includes(reg.hostClass)) return deny('stamp-invalid', 'unknown-host');
  if (!verifyStampSignature(c.v, reg.publicKeyPem, Buffer.from(parsed.encoded), parsed.signature)) return deny('stamp-invalid', 'bad-signature');
  if (c.host !== ctx.tlsClientHost) return deny('stamp-host-mismatch', 'tls-client-mismatch');
  if (c.tenant !== reg.tenantId || ctx.credential.tenantId !== reg.tenantId) return deny('stamp-invalid', 'tenant-mismatch');
  if (c.inst !== ctx.credential.instanceId) return deny('stamp-invalid', 'instance-mismatch');
  if (ctx.credential.hostId !== c.host) return deny('stamp-host-mismatch', 'instance-host-mismatch');
  if (c.m !== ctx.method || c.p !== ctx.rawTarget) return deny('stamp-target-mismatch', 'method-target-mismatch');
  if (c.bd !== stampBodyDigest(c.v, ctx.body)) return deny('stamp-invalid', 'body-digest-mismatch');
  if (c.iat < ctx.now - STAMP_TTL_MS || c.iat > ctx.now + STAMP_SKEW_MS) return deny('stamp-invalid', 'expired');
  let first: boolean;
  try {
    first = await deps.nonces.claim(c.host, c.n);
  } catch {
    return unavailable('nonce-store-unavailable');
  }
  if (!first) return deny('stamp-replayed', 'replayed');
  return { ok: true, claims: c };
}

/** Registry cache (design 6: 5 s; a tenant change needs a recycle, which takes far longer). Misses are not cached. */
export class CachedHostRegistry implements HostRegistry {
  private readonly cache = new Map<string, { at: number; reg: HostRegistration | undefined }>();
  private readonly inner: HostRegistry;
  private readonly ttlMs: number;
  private readonly clock: () => number;
  constructor(inner: HostRegistry, ttlMs = 5_000, clock: () => number = Date.now) {
    this.inner = inner;
    this.ttlMs = ttlMs;
    this.clock = clock;
  }
  async lookup(host: string): Promise<HostRegistration | undefined> {
    const hit = this.cache.get(host);
    if (hit && this.clock() - hit.at < this.ttlMs) return hit.reg;
    const reg = await this.inner.lookup(host);
    if (reg) this.cache.set(host, { at: this.clock(), reg });
    else this.cache.delete(host);
    return reg;
  }
}
