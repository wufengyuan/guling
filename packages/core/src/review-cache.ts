// Content-addressed caches of the egress check (spec 022 AC5, design 3; security review M6). In the gateway process
// only: never persisted, cleared by a restart (the supervisor model, prompt version, rules and suite change only then).
// Scoped so a hit's latency cannot probe another tenant's or space's content; keys are digests by the deployment
// CryptoSuite (intl SHA-256, sm SM3) — the text itself is never kept.
import type { CryptoSuite } from '@guling/crypto';

export const CACHE_PER_SCOPE = 10_000;
export const CACHE_GLOBAL = 200_000;
export const CACHE_TTL_MS = 24 * 3600_000;

/** `t:<tenant>|s:<space>` (data plane), `t:<tenant>|i:<instance>` (egress, rules), `…|b:<backend>` (provider origin). */
export function scopeKey(s: { tenantId: string; spaceId?: string; instanceId?: string; backend?: string }): string {
  if (s.spaceId !== undefined) return `t:${s.tenantId}|s:${s.spaceId}`;
  if (s.instanceId === undefined) throw new Error('scope needs a space or an instance');
  return `t:${s.tenantId}|i:${s.instanceId}${s.backend === undefined ? '' : `|b:${s.backend}`}`;
}

export class ScopedCache<V> {
  private readonly scopes = new Map<string, Map<string, { v: V; at: number }>>();
  private readonly suite: CryptoSuite;
  private readonly perScope: number;
  private readonly global: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private total = 0;

  constructor(o: { suite: CryptoSuite; perScope?: number; global?: number; ttlMs?: number; now?: () => number }) {
    this.suite = o.suite;
    this.perScope = o.perScope ?? CACHE_PER_SCOPE;
    this.global = o.global ?? CACHE_GLOBAL;
    this.ttlMs = o.ttlMs ?? CACHE_TTL_MS;
    this.now = o.now ?? Date.now;
  }

  get size(): number {
    return this.total;
  }

  /** The digest a text is stored under. */
  key(text: string): string {
    return this.suite.hash.hex(Buffer.from(text, 'utf8'));
  }

  get(scope: string, text: string): V | undefined {
    return this.getByKey(scope, this.key(text));
  }

  getByKey(scope: string, key: string): V | undefined {
    const m = this.scopes.get(scope);
    const e = m?.get(key);
    if (m === undefined || e === undefined) return undefined;
    m.delete(key);
    if (this.now() - e.at >= this.ttlMs) {
      this.total--;
      if (m.size === 0) this.scopes.delete(scope);
      return undefined;
    }
    // Hit: moved to the end (insertion order = approximate LRU).
    m.set(key, e);
    return e.v;
  }

  set(scope: string, text: string, v: V): void {
    this.setByKey(scope, this.key(text), v);
  }

  setByKey(scope: string, key: string, v: V): void {
    let m = this.scopes.get(scope);
    if (m === undefined) {
      m = new Map();
      this.scopes.set(scope, m);
    }
    if (m.delete(key)) this.total--;
    if (m.size >= this.perScope) this.evictOldest(scope, m);
    if (this.total >= this.global) {
      let largest: [string, Map<string, { v: V; at: number }>] | undefined;
      for (const entry of this.scopes) if (largest === undefined || entry[1].size > largest[1].size) largest = entry;
      if (largest !== undefined) this.evictOldest(largest[0], largest[1]);
    }
    m.set(key, { v, at: this.now() });
    this.total++;
  }

  clear(): void {
    this.scopes.clear();
    this.total = 0;
  }

  /** Tests only: the stored digests of a scope. */
  keysForTest(scope: string): string[] {
    return [...(this.scopes.get(scope)?.keys() ?? [])];
  }

  private evictOldest(scope: string, m: Map<string, { v: V; at: number }>): void {
    const oldest = m.keys().next();
    if (oldest.done === true) return;
    m.delete(oldest.value);
    this.total--;
    if (m.size === 0) this.scopes.delete(scope);
  }
}
