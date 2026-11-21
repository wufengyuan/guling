// A Transit public key set refreshed as a whole (spec 019 AC6): every 60 s the set is REPLACED by what Transit returns
// (retired versions disappear — T001: min_decryption_version hides them); an unknown version may trigger at most one
// early refresh per minute. A failed refresh keeps the current set; the secrets health probe bounds how long.
import { createPublicKey, type KeyObject } from 'node:crypto';

const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

export function ed25519FromRaw(raw: Uint8Array): KeyObject {
  if (raw.length !== 32) throw new Error('Ed25519 public key must be 32 bytes');
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519, raw]), format: 'der', type: 'spki' });
}

export interface KeySetOptions {
  intervalMs?: number;
  earlyMinIntervalMs?: number;
  now?: () => number;
  log?: (e: Record<string, unknown>) => void;
}

/** Spec 021: also used for the SM2 model-token public keys (`convert` keeps the parsed keys as they are). */
export class RefreshingKeySet<K = KeyObject> {
  private readonly fetch: () => Promise<Map<number, unknown>>;
  private readonly convert: (raw: unknown) => K;
  private readonly opts: Required<Omit<KeySetOptions, 'log'>> & Pick<KeySetOptions, 'log'>;
  private keys = new Map<number, K>();
  private timer: NodeJS.Timeout | undefined;
  private lastEarly = Number.NEGATIVE_INFINITY;
  private inflight: Promise<void> | undefined;
  private early: Promise<void> | undefined;

  constructor(fetch: () => Promise<Map<number, unknown>>, opts: KeySetOptions & { convert?: (raw: unknown) => K } = {}) {
    this.fetch = fetch;
    this.convert = opts.convert ?? ((raw) => ed25519FromRaw(raw as Uint8Array) as K);
    this.opts = { intervalMs: opts.intervalMs ?? 60_000, earlyMinIntervalMs: opts.earlyMinIntervalMs ?? 60_000, now: opts.now ?? Date.now, log: opts.log };
  }

  /** First load must succeed (no keys, no service). */
  async start(): Promise<void> {
    await this.refresh(true);
    this.timer = setInterval(() => void this.refresh(false), this.opts.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async refresh(throwOnError = false): Promise<void> {
    this.inflight ??= (async () => {
      try {
        const raw = await this.fetch();
        this.keys = new Map([...raw].map(([v, k]) => [v, this.convert(k)]));
      } catch (error) {
        this.opts.log?.({ level: 'warn', event: 'secrets.key-refresh-failed' });
        if (throwOnError) throw error;
      } finally {
        this.inflight = undefined;
      }
    })();
    return this.inflight;
  }

  /** The key for `version`; unknown versions schedule at most one early refresh per minute and return undefined. */
  get(version: number): K | undefined {
    const k = this.keys.get(version);
    if (k === undefined) void this.refreshEarly();
    return k;
  }

  /**
   * At most one early refresh per minute (rate limit shared with `get`). Within the window, waits for the early refresh
   * already started (e.g. by the `get` that found the version unknown). Resolves whether a refresh ran.
   */
  async refreshEarly(): Promise<boolean> {
    if (this.opts.now() - this.lastEarly < this.opts.earlyMinIntervalMs) {
      if (this.early === undefined) return false;
      await this.early;
      return true;
    }
    this.lastEarly = this.opts.now();
    this.early = this.refresh(false);
    await this.early;
    return true;
  }

  versions(): number[] {
    return [...this.keys.keys()].toSorted((a, b) => a - b);
  }

  /** All current keys (version → key). */
  all(): Map<number, K> {
    return new Map(this.keys);
  }
}
