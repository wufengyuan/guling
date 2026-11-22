// Kernel session credentials (ADR-0010, spec 002 AC7/AC9): opaque `gls_` values mounted as a tool-bus header.
import { acceptsCredential, credentialHash, randomToken, type CryptoSuite } from '@guling/crypto';

export interface CredentialContext {
  tenantId: string;
  memberId: string;
  spaceId: string;
  sessionId: string;
  instanceId: string;
  parentSessionId: string | null;
}

export interface CredentialStore {
  /** `expiresAt` (spec 024 AC4): an executor credential expires at the executor's deadline; absent = the store default. */
  insert(hash: string, ctx: CredentialContext, expiresAt?: Date): Promise<void>;
  /** Unrevoked credentials of active members/spaces/tenants; no tenant context needed. */
  lookup(hash: string): Promise<CredentialContext | undefined>;
  revoke(tenantId: string, hash: string): Promise<void>;
  revokeSession(tenantId: string, sessionId: string): Promise<void>;
  revokeAllForMember(tenantId: string, memberId: string): Promise<void>;
  /**
   * Revokes the member's unrevoked credentials in one space (spec 017: a grant ended); returns the (root) session ids
   * whose credentials this call revoked, so the caller closes exactly those sessions.
   */
  revokeForMemberSpace(tenantId: string, memberId: string, spaceId: string): Promise<string[]>;
}

export type CredentialCheck = { ok: true; context: CredentialContext } | { ok: false; reason: 'malformed' | 'unknown' | 'instance-mismatch' | 'error' };

/** `gls_` (SHA-256 storage hash) or `gls2_` (sm suite, SM3; spec 021 AC11). */
export const CREDENTIAL_PATTERN = /^gls2?_[A-Za-z0-9_-]{43}$/;

export class CredentialService {
  private readonly store: CredentialStore;
  private readonly suite: CryptoSuite;

  /** `suite` (spec 021 AC11): sm issues `gls2_`; `gls_` stays accepted until the database expires it (switch + 24 h). */
  /** `suite`: required (spec 021 review M2) — the deployment's suite from the composition root, never a default. */
  constructor(store: CredentialStore, suite: CryptoSuite) {
    this.store = store;
    this.suite = suite;
  }

  /** The storage hash of a presented credential, or undefined when its form or prefix is not accepted by the suite. */
  hashOf(credential: string | undefined): string | undefined {
    if (credential === undefined || !CREDENTIAL_PATTERN.test(credential) || !acceptsCredential(this.suite, credential, 'kernel')) return undefined;
    return credentialHash(credential);
  }

  async issue(ctx: CredentialContext, opts: { expiresAt?: Date } = {}): Promise<string> {
    const credential = randomToken(this.suite.credentialPrefixes.kernel);
    await this.store.insert(credentialHash(credential), ctx, opts.expiresAt);
    return credential;
  }

  /**
   * Never throws; any doubt is a rejection (NFR-SEC-003). The calling instance is required: a credential is
   * only valid from the instance it was issued for.
   */
  async verify(credential: string | undefined, expectedInstanceId: string): Promise<CredentialCheck> {
    const hash = this.hashOf(credential);
    if (hash === undefined) return { ok: false, reason: 'malformed' };
    try {
      const context = await this.store.lookup(hash);
      if (context === undefined) return { ok: false, reason: 'unknown' };
      if (context.instanceId !== expectedInstanceId) return { ok: false, reason: 'instance-mismatch' };
      return { ok: true, context };
    } catch {
      return { ok: false, reason: 'error' };
    }
  }

  /** New credential for the same session (e.g. on resume); the old one stops working. */
  async rotate(oldCredential: string, ctx: CredentialContext): Promise<string> {
    const oldHash = this.hashOf(oldCredential);
    const old = oldHash === undefined ? undefined : await this.store.lookup(oldHash);
    if (old === undefined || old.tenantId !== ctx.tenantId || old.sessionId !== ctx.sessionId || old.memberId !== ctx.memberId) {
      throw new Error('credential rotation refused: old credential does not belong to this session');
    }
    const fresh = await this.issue(ctx);
    await this.store.revoke(ctx.tenantId, oldHash!);
    return fresh;
  }

  revokeSession(tenantId: string, sessionId: string): Promise<void> {
    return this.store.revokeSession(tenantId, sessionId);
  }

  revokeAllForMember(tenantId: string, memberId: string): Promise<void> {
    return this.store.revokeAllForMember(tenantId, memberId);
  }

  revokeForMemberSpace(tenantId: string, memberId: string, spaceId: string): Promise<string[]> {
    return this.store.revokeForMemberSpace(tenantId, memberId, spaceId);
  }
}
