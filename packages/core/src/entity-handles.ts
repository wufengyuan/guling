// Entity handles in the PEP (spec 012, ADR-0019): results carry handles instead of real identifiers; declared
// parameters carrying handles are resolved before the connector is called. Only the data plane holds the keyring.
import { HANDLE_PATTERN, HANDLE_SCHEME, type HandleKeyring } from '@guling/crypto';
import { DomainError } from './errors.ts';

export interface HandleRow {
  handle: string;
  namespace: string;
  scheme: number;
  sealed: Uint8Array;
}

export interface HandleStore {
  /** Inserts new rows; returns the rows that existed before this statement and the handles it inserted. */
  save(tenantId: string, rows: HandleRow[]): Promise<{ existing: HandleRow[]; inserted: string[] }>;
  load(tenantId: string, handles: string[]): Promise<HandleRow[]>;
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

export class HandleService {
  private readonly keyring: HandleKeyring;
  private readonly store: HandleStore;
  private readonly log: (e: Record<string, unknown>) => void;

  constructor(deps: { keyring: HandleKeyring; store: HandleStore; log?: (e: Record<string, unknown>) => void }) {
    this.keyring = deps.keyring;
    this.store = deps.store;
    this.log = deps.log ?? (() => undefined);
  }

  collector(tenantId: string, connector: string): HandleCollector {
    const keys = this.keyring.forTenant(tenantId);
    const pending = new Map<string, { namespace: string; raw: string }>();
    let collided: string | undefined;
    const store = this.store;
    const log = this.log;
    return {
      handle(type: string, raw: string): string {
        const namespace = `${connector}:${type}`;
        const handle = keys.handleOf(namespace, raw);
        const seen = pending.get(handle);
        // Two values, one handle within one result: a collision; refused at flush, before anything is written.
        if (seen !== undefined && (seen.namespace !== namespace || seen.raw !== raw)) collided ??= handle;
        else pending.set(handle, { namespace, raw });
        return handle;
      },
      get size() {
        return pending.size;
      },
      async flush(): Promise<void> {
        if (collided !== undefined) {
          log({ level: 'alert', event: 'handle.collision', tenantId, handle: collided });
          throw new Error('handle collision');
        }
        if (pending.size === 0) return;
        const rows: HandleRow[] = [...pending].map(([handle, p]) => ({ handle, namespace: p.namespace, scheme: HANDLE_SCHEME, sealed: keys.seal(handle, p.namespace, p.raw) }));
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
            same = row !== undefined && row.scheme === HANDLE_SCHEME && row.namespace === p.namespace && keys.open(handle, p.namespace, row.sealed) === p.raw;
          } catch {
            same = false;
          }
          if (!same) {
            log({ level: 'alert', event: 'handle.collision', tenantId, handle });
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
    const keys = this.keyring.forTenant(tenantId);
    const rows = new Map((await this.store.load(tenantId, wanted.map(([p]) => args[p] as string))).map((r) => [r.handle, r]));
    const out: Record<string, unknown> = { ...args };
    for (const [param, type] of wanted) {
      const handle = args[param] as string;
      const namespace = `${connector}:${type}`;
      const row = rows.get(handle);
      if (row === undefined || row.scheme !== HANDLE_SCHEME || row.namespace !== namespace) throw invalid();
      let raw: string;
      try {
        raw = keys.open(handle, namespace, row.sealed);
      } catch {
        throw invalid();
      }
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
