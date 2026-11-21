// Entity handles in the PEP (spec 012, ADR-0019; spec 020): results carry handles instead of real identifiers; declared
// parameters carrying handles are resolved before the connector is called. Only the data plane holds the keyrings: the
// HMAC handle keyring (platform master key) and the handles DEK series (KEK guling-handles-<id>, data plane only). Every
// resolution decrypts and recomputes the HMAC handle (M1 (a)); a row not yet re-encrypted is refused.
import { HANDLE_PATTERN, type HandleKeyring, type HandleScheme } from '@guling/crypto';
import { COLUMNS, rowKeys } from './envelope/columns.ts';
import type { TenantKeyring } from './envelope/keyring.ts';
import { cryptoIntegrity, isCryptoError } from './envelope/ports.ts';
import { DomainError } from './errors.ts';

export interface HandleRow {
  handle: string;
  namespace: string;
  scheme: number;
  /** The original under the handles DEK series; null for a pre-4.3b row not yet re-encrypted (resolution refuses it). */
  sealedEnc: Uint8Array | null;
}

/** Originals are 1–1,071 bytes (the old mapping limit 1,100 minus its 29-byte overhead; spec 020 domain check). */
export const MAX_ORIGINAL_BYTES = 1071;

export interface HandleStore {
  /** Inserts new rows; returns the rows that existed before this statement and the handles it inserted. */
  save(tenantId: string, rows: HandleRow[]): Promise<{ existing: HandleRow[]; inserted: string[] }>;
  load(tenantId: string, handles: string[]): Promise<HandleRow[]>;
  /**
   * The tenant's handle scheme (spec 021 AC10): `handle_scheme_pin()` fixes it before the tenant's first handle by the
   * platform suite (intl → 1, sm → 2) and returns the pinned value ever after.
   */
  scheme(tenantId: string): Promise<HandleScheme>;
}

export interface HandleCollector {
  handle(type: string, raw: string): string;
  readonly size: number;
  /** Writes the new mappings (one batch) and checks existing ones; throws on a store failure or a collision. */
  flush(): Promise<void>;
}

/** Originals shorter than this are not checked for echoes (would hit unrelated short numbers). */
const MIN_BACKFILL = 4;
const invalid = () => new DomainError('forbidden', '句柄无效');
const unavailable = () => new DomainError('forbidden', '句柄暂不可用（映射尚未迁移），请稍后再试', { publicCode: 'handle-unavailable' });

export class HandleService {
  private readonly keyring: HandleKeyring;
  private readonly deks: TenantKeyring;
  private readonly store: HandleStore;
  private readonly log: (e: Record<string, unknown>) => void;
  /** Pinned schemes never change: cached for the process lifetime (bounded). */
  private readonly schemes = new Map<string, HandleScheme>();

  constructor(deps: { keyring: HandleKeyring; deks: TenantKeyring; store: HandleStore; log?: (e: Record<string, unknown>) => void }) {
    if (deps.deks.purpose !== 'handles') throw new Error('HandleService needs the handles DEK series');
    this.keyring = deps.keyring;
    this.deks = deps.deks;
    this.store = deps.store;
    this.log = deps.log ?? (() => undefined);
  }

  /**
   * The tenant's pinned scheme (pins it on first use). Anything but 1 / 2, or a scheme the suite does not allow (scheme 2
   * under intl, spec 021 AC5), is an integrity failure (alerted), never handled with another scheme.
   */
  async schemeOf(tenantId: string): Promise<HandleScheme> {
    const hit = this.schemes.get(tenantId);
    if (hit !== undefined) return hit;
    const s = await this.store.scheme(tenantId);
    if (s !== 1 && s !== 2) throw cryptoIntegrity(new Error('unknown handle scheme'));
    if (!this.keyring.allows(s)) {
      this.log({ level: 'alert', event: 'handle.integrity-failed', tenantId, reason: 'scheme-not-allowed' });
      throw cryptoIntegrity(new Error('the tenant handle scheme is not allowed by the crypto suite'));
    }
    if (this.schemes.size >= 10_000) this.schemes.clear();
    this.schemes.set(tenantId, s);
    return s;
  }

  /** A row whose scheme is not the tenant's is an integrity failure (alerted), never resolved with another scheme. */
  private checkScheme(tenantId: string, row: HandleRow, scheme: HandleScheme): void {
    if (row.scheme === scheme) return;
    this.log({ level: 'alert', event: 'handle.integrity-failed', tenantId, namespace: row.namespace, reason: 'scheme' });
    throw cryptoIntegrity(new Error('handle row scheme differs from the tenant scheme'));
  }

  /** Decrypts a mapping row and checks it against its handle (HMAC recomputed); the original or a thrown refusal. */
  private async original(tenantId: string, row: HandleRow, scheme: HandleScheme): Promise<string> {
    if (row.sealedEnc === null) throw unavailable();
    let raw: string;
    try {
      raw = (await this.deks.open(tenantId, COLUMNS.handleSealed, rowKeys.handle(row.handle, row.namespace), null, row.sealedEnc)).toString('utf8');
    } catch (error) {
      if (isCryptoError(error) && error.publicCode === 'crypto-unavailable') throw error;
      throw invalid();
    }
    if (this.keyring.forTenant(tenantId, scheme).handleOf(row.namespace, raw) !== row.handle) {
      this.log({ level: 'alert', event: 'handle.integrity-failed', tenantId, namespace: row.namespace });
      throw cryptoIntegrity(new Error('handle mapping does not match its handle'));
    }
    return raw;
  }

  async collector(tenantId: string, connector: string): Promise<HandleCollector> {
    const scheme = await this.schemeOf(tenantId);
    const keys = this.keyring.forTenant(tenantId, scheme);
    const pending = new Map<string, { namespace: string; raw: string }>();
    // Never the handle value in a log line (fixed with 4.3b, found while drafting spec 026): namespace and count only.
    let collided: string | undefined;
    let tooLong = false;
    const store = this.store;
    const log = this.log;
    const deks = this.deks;
    const original = (row: HandleRow) => this.original(tenantId, row, scheme);
    return {
      handle(type: string, raw: string): string {
        const namespace = `${connector}:${type}`;
        const bytes = Buffer.byteLength(raw, 'utf8');
        if (bytes === 0 || bytes > MAX_ORIGINAL_BYTES) tooLong = true;
        const handle = keys.handleOf(namespace, raw);
        const seen = pending.get(handle);
        // Two values, one handle within one result: a collision; refused at flush, before anything is written.
        if (seen !== undefined && (seen.namespace !== namespace || seen.raw !== raw)) collided ??= namespace;
        else pending.set(handle, { namespace, raw });
        return handle;
      },
      get size() {
        return pending.size;
      },
      async flush(): Promise<void> {
        if (collided !== undefined) {
          log({ level: 'alert', event: 'handle.collision', tenantId, namespace: collided, count: 1 });
          throw new Error('handle collision');
        }
        if (tooLong) throw new DomainError('invalid', '标识长度超出范围');
        if (pending.size === 0) return;
        const entries = [...pending];
        const seal = (lease: Awaited<ReturnType<TenantKeyring['prepare']>>) =>
          entries.map(([handle, p]): HandleRow => ({ handle, namespace: p.namespace, scheme, sealedEnc: deks.seal(lease, COLUMNS.handleSealed, rowKeys.handle(handle, p.namespace), null, Buffer.from(p.raw, 'utf8')) }));
        let rows: HandleRow[];
        try {
          rows = seal(await deks.prepare(tenantId, entries.length));
        } catch (error) {
          if (!(error instanceof Error) || error.name !== 'QuotaExceeded') throw error;
          rows = seal(await deks.prepare(tenantId, entries.length));
        }
        const { existing, inserted } = await store.save(tenantId, rows);
        const done = new Set(inserted);
        const found = new Map(existing.map((r) => [r.handle, r]));
        // Inserted concurrently by another statement (invisible to ours): load and compare too.
        const missing = [...pending.keys()].filter((h) => !done.has(h) && !found.has(h));
        if (missing.length > 0) for (const r of await store.load(tenantId, missing)) found.set(r.handle, r);
        for (const [handle, p] of pending) {
          if (done.has(handle)) continue;
          const row = found.get(handle);
          let same = false;
          try {
            same = row !== undefined && row.scheme === scheme && row.namespace === p.namespace && (await original(row)) === p.raw;
          } catch (error) {
            // Not yet re-encrypted or Transit down: refuse the result without calling it a collision.
            if (error instanceof DomainError && (error.publicCode === 'handle-unavailable' || error.publicCode === 'crypto-unavailable')) throw error;
            same = false;
          }
          if (!same) {
            log({ level: 'alert', event: 'handle.collision', tenantId, namespace: p.namespace, count: 1 });
            throw new Error('handle collision or unreadable mapping');
          }
        }
      },
    };
  }

  /**
   * Resolves handles in the declared top-level parameters only (no laundering through echoed fields); the namespace
   * must be exactly `<connector>:<declared type>`. Returns new arguments and the originals that were resolved.
   */
  async resolveArgs(tenantId: string, connector: string, handleParams: Record<string, string> | undefined, args: Record<string, unknown>): Promise<{ args: Record<string, unknown>; resolved: Map<string, string> }> {
    const wanted = Object.entries(handleParams ?? {}).filter(([param]) => Object.hasOwn(args, param) && typeof args[param] === 'string' && HANDLE_PATTERN.test(args[param]));
    const resolved = new Map<string, string>();
    if (wanted.length === 0) return { args, resolved };
    const scheme = await this.schemeOf(tenantId);
    const rows = new Map((await this.store.load(tenantId, wanted.map(([p]) => args[p] as string))).map((r) => [r.handle, r]));
    const out: Record<string, unknown> = { ...args };
    for (const [param, type] of wanted) {
      const handle = args[param] as string;
      const namespace = `${connector}:${type}`;
      const row = rows.get(handle);
      if (row === undefined || row.namespace !== namespace) throw invalid();
      this.checkScheme(tenantId, row, scheme);
      const raw = await this.original(tenantId, row, scheme);
      out[param] = raw;
      resolved.set(raw, handle);
    }
    return { args: out, resolved };
  }

  /**
   * Defence in depth (spec 012 AC5, security review M1/M2): does the result echo a resolved original anywhere — in a
   * string value or an object key? Replacing it would tell the model which candidate text was the original, so the
   * caller refuses the whole result instead. Originals shorter than 4 characters are not checked (short numbers).
   */
  echoes(value: unknown, resolved: Map<string, string>): boolean {
    const originals = [...resolved.keys()].filter((r) => r.length >= MIN_BACKFILL);
    if (originals.length === 0) return false;
    const hit = (s: string) => originals.some((r) => s.includes(r));
    const walk = (v: unknown): boolean => {
      if (typeof v === 'string') return hit(v);
      if (typeof v === 'number') return hit(String(v));
      if (Array.isArray(v)) return v.some(walk);
      if (v !== null && typeof v === 'object') return Object.entries(v).some(([k, x]) => hit(k) || walk(x));
      return false;
    };
    return walk(value);
  }
}
