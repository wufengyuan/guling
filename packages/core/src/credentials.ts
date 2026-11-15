// Kernel session credentials (ADR-0010, spec 002 AC7/AC9): opaque `gls_` values mounted as a tool-bus header.
import { randomToken, sha256Hex } from '@guling/crypto';

export interface CredentialContext {
  tenantId: string;
  memberId: string;
  spaceId: string;
  sessionId: string;
  instanceId: string;
  parentSessionId: string | null;
}

export interface CredentialStore {
  insert(hash: string, ctx: CredentialContext): Promise<void>;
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

export const CREDENTIAL_PATTERN = /^gls_[A-Za-z0-9_-]{43}$/;

export class CredentialService {
  private readonly store: CredentialStore;

  constructor(store: CredentialStore) {
    this.store = store;
  }

  async issue(ctx: CredentialContext): Promise<string> {
    const credential = randomToken('gls');
    await this.store.insert(sha256Hex(credential), ctx);
    return credential;
  }

  /**
   * Never throws; any doubt is a rejection (NFR-SEC-003). The calling instance is required: a credential is
   * only valid from the instance it was issued for.
   */
  async verify(credential: string | undefined, expectedInstanceId: string): Promise<CredentialCheck> {
    if (credential === undefined || !CREDENTIAL_PATTERN.test(credential)) return { ok: false, reason: 'malformed' };
    try {
      const context = await this.store.lookup(sha256Hex(credential));
      if (context === undefined) return { ok: false, reason: 'unknown' };
      if (context.instanceId !== expectedInstanceId) return { ok: false, reason: 'instance-mismatch' };
      return { ok: true, context };
    } catch {
      return { ok: false, reason: 'error' };
    }
  }

  /** New credential for the same session (e.g. on resume); the old one stops working. */
  async rotate(oldCredential: string, ctx: CredentialContext): Promise<string> {
    const old = await this.store.lookup(sha256Hex(oldCredential));
    if (old === undefined || old.tenantId !== ctx.tenantId || old.sessionId !== ctx.sessionId || old.memberId !== ctx.memberId) {
      throw new Error('credential rotation refused: old credential does not belong to this session');
    }
    const fresh = await this.issue(ctx);
    await this.store.revoke(ctx.tenantId, sha256Hex(oldCredential));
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
