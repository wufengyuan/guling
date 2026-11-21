// Web sessions (spec 002 AC5): opaque tokens, stored as SHA-256, absolute 12h and idle 2h limits.
import { acceptsCredential, credentialHash, randomToken, type CryptoSuite } from '@guling/crypto';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';

export const SESSION_ABSOLUTE_MS = 12 * 3600_000;
export const SESSION_IDLE_MS = 2 * 3600_000;
const TOUCH_INTERVAL_MS = 60_000;

export interface WebSessionRecord {
  tenantId: string;
  memberId: string;
  currentSpaceId: string | null;
  lastSeenAt: Date;
  expiresAt: Date;
}

export interface WebSessionStore {
  insert(tokenHash: string, tenantId: string, memberId: string, expiresAt: Date): Promise<void>;
  /** Live sessions only (not revoked, not expired, member and tenant active); no tenant context needed. */
  lookup(tokenHash: string): Promise<WebSessionRecord | undefined>;
  touch(tenantId: string, tokenHash: string, at: Date): Promise<void>;
  setSpace(tenantId: string, tokenHash: string, spaceId: string): Promise<void>;
  revoke(tenantId: string, tokenHash: string): Promise<void>;
  revokeAllForMember(tenantId: string, memberId: string): Promise<void>;
}

export interface WebSession extends WebSessionRecord {
  tokenHash: string;
}

export class WebSessionService {
  private readonly store: WebSessionStore;
  private readonly clock: Clock;
  private readonly suite: CryptoSuite;

  /** `suite` (spec 021 AC11): sm issues `gws2_` (SM3 storage hash); `gws_` stays accepted until the database expires it. */
  /** `suite`: required (spec 021 review M2); `clock` may be undefined (system clock). */
  constructor(store: WebSessionStore, clock: Clock | undefined, suite: CryptoSuite) {
    clock ??= systemClock;
    this.store = store;
    this.clock = clock;
    this.suite = suite;
  }

  /** Always a new token (no session fixation). */
  async issue(tenantId: string, memberId: string): Promise<{ token: string; expiresAt: Date }> {
    const token = randomToken(this.suite.credentialPrefixes.webSession);
    const expiresAt = new Date(this.clock.now().getTime() + SESSION_ABSOLUTE_MS);
    await this.store.insert(credentialHash(token), tenantId, memberId, expiresAt);
    return { token, expiresAt };
  }

  /**
   * `touch: false` validates without counting as user activity: background checks (SSE heartbeats) must not
   * keep an unattended session alive past the idle timeout.
   */
  async authenticate(token: string | undefined, options: { touch?: boolean } = {}): Promise<WebSession | undefined> {
    if (token === undefined || !/^gws2?_[A-Za-z0-9_-]{43}$/.test(token) || !acceptsCredential(this.suite, token, 'webSession')) return undefined;
    // The prefix chooses the storage hash (gws_ SHA-256, gws2_ SM3); old-prefix rows expire 24 h after the switch.
    const tokenHash = credentialHash(token);
    let record: WebSessionRecord | undefined;
    try {
      record = await this.store.lookup(tokenHash);
    } catch {
      return undefined; // fail closed
    }
    if (record === undefined) return undefined;
    const now = this.clock.now();
    if (now.getTime() - record.lastSeenAt.getTime() > SESSION_IDLE_MS) {
      await this.store.revoke(record.tenantId, tokenHash).catch(() => undefined);
      return undefined;
    }
    if (options.touch !== false && now.getTime() - record.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) await this.store.touch(record.tenantId, tokenHash, now).catch(() => undefined);
    return { ...record, tokenHash };
  }

  setSpace(session: WebSession, spaceId: string): Promise<void> {
    return this.store.setSpace(session.tenantId, session.tokenHash, spaceId);
  }

  revoke(session: WebSession): Promise<void> {
    return this.store.revoke(session.tenantId, session.tokenHash);
  }

  revokeAllForMember(tenantId: string, memberId: string): Promise<void> {
    return this.store.revokeAllForMember(tenantId, memberId);
  }
}
