// OpenBao client for the services (spec 019, ADR-0024): AppRole login with renewal and re-login, KV v2 reads, Transit
// sign / public keys / tenant KEK creation, database static-role credentials, and the health probe that turns a sealed,
// revoked, uninitialised or long-unreachable OpenBao into a fatal stop (NFR-SEC-003: never keep going on a cache).
import type { DbPassword, DbRole, DekPurpose, DekWrapper, SecretMount, SecretsFatalReason, SecretsHealth, SecretSource, TenantHmac, TransitKeys, TransitSignature, TransitSigner } from '@guling/core';
import { handlesKeyName, tenantKeyName } from '@guling/core';
import { SOFT_SM_PATH, type KvData, type KvStore } from './kv-store.ts';
import { TransitDekWrapper, TransitTenantHmac, type TransitDataApi } from './transit-data-keys.ts';
import { BaoTransportError, type Transport } from './transport.ts';

export type Log = (e: Record<string, unknown>) => void;

/** Why one read / sign failed. Only the category is ever logged, never a value. */
export class SecretsUnavailableError extends Error {
  readonly category: 'missing' | 'denied' | 'unavailable' | 'malformed';
  constructor(category: SecretsUnavailableError['category'], what: string) {
    super(`secret ${what}: ${category}`);
    this.category = category;
  }
}

export type HealthClass = 'ok' | 'unreachable' | { fatal: SecretsFatalReason };

/**
 * sys/health status → class (spec 019 AC10). 200 active, 429 standby and 473 performance standby are healthy; 472 (DR
 * secondary), 501 (uninitialised) and 503 (sealed) are fatal; every other code — unknown non-200 included — and any
 * network, timeout or TLS failure counts as unreachable, inside the bounded grace period.
 */
export function classifyHealth(status: number | 'error'): HealthClass {
  if (status === 200 || status === 429 || status === 473) return 'ok';
  if (status === 501) return { fatal: 'uninitialized' };
  if (status === 503 || status === 472) return { fatal: 'sealed' };
  return 'unreachable';
}

const PATH = /^[A-Za-z0-9][A-Za-z0-9_.\-/]{0,200}$/;
const DS_TENANT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DS_REF = /^[a-z0-9][a-z0-9-]{2,62}$/;
/** Spec 054: only tenant provider keys (`tp-<id>`, and `tp-o-<backend>` overrides) are written by the server — never another model key of the tenant. */
const PROVIDER_KEY = /^tp-[a-z][a-z0-9-]{1,36}$/;
const KEY = /^guling-[a-z0-9-]{1,80}$/;
const DB_ROLES: readonly DbRole[] = ['guling-app', 'guling-dataplane', 'guling-gateway', 'guling-archiver', 'guling-backfill'];
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** The only paths transitData reaches (spec 020): data keys, decrypt, hmac and key metadata of the two tenant KEKs. */
const DATA_POST = new RegExp(`^transit/(?:(?:datakey/plaintext|decrypt)/guling-(?:tenant|handles)-${UUID}|hmac/guling-tenant-${UUID}/sha2-256)$`);
const checkSoftPath = (path: string) => {
  if (!SOFT_SM_PATH.test(path)) throw new SecretsUnavailableError('malformed', 'platform:soft-kv');
};
const softWhat = (path: string) => `platform:${path.split('/').slice(0, 2).join('/')}`;
const DATA_GET = new RegExp(`^transit/keys/guling-(?:tenant|handles)-${UUID}$`);

/** Envelope-encryption keys of a secret backend (spec 020): one DekWrapper per series, the columns-KEK HMAC. */
export interface EnvelopeKeys {
  dekWrapper(purpose: DekPurpose): DekWrapper;
  tenantHmac(): TenantHmac;
  /** Spec 021: the KV entries of the software SM provider. */
  softKv(): KvStore;
}

export interface OpenBaoClientOptions {
  transport: Transport;
  roleId: string;
  secretId: string;
  maxStalenessMs: number;
  probeIntervalMs?: number;
  log?: Log;
  now?: () => number;
}

interface Token {
  value: string;
  accessor: string;
  loginTtl: number;
}

export class OpenBaoClient implements SecretSource, TransitSigner, TransitKeys, DbPassword, SecretsHealth, TransitDataApi, EnvelopeKeys {
  private readonly t: Transport;
  private readonly opts: OpenBaoClientOptions;
  private readonly log: Log;
  private readonly now: () => number;
  private token: Token | undefined;
  private lastOk = 0;
  private fatal: SecretsFatalReason | undefined;
  private readonly fatalCbs: ((r: SecretsFatalReason) => void)[] = [];
  private probeTimer: NodeJS.Timeout | undefined;
  private renewTimer: NodeJS.Timeout | undefined;
  private readonly passwords = new Map<DbRole, string>();
  private readonly wrappers = new Map<DekPurpose, DekWrapper>();
  private hmacImpl: TenantHmac | undefined;

  constructor(opts: OpenBaoClientOptions) {
    this.t = opts.transport;
    this.opts = opts;
    this.log = opts.log ?? (() => undefined);
    this.now = opts.now ?? Date.now;
  }

  /** Logs in and requires one healthy probe; then probes every 10 s and renews the token. Throws when not healthy. */
  async start(): Promise<void> {
    await this.login();
    const h = await this.probe();
    if (h !== 'ok') {
      this.stop();
      throw new SecretsUnavailableError('unavailable', typeof h === 'object' ? `OpenBao ${h.fatal}` : 'OpenBao unreachable');
    }
    this.probeTimer = setInterval(() => void this.tick(), this.opts.probeIntervalMs ?? 10_000);
    this.probeTimer.unref();
  }

  stop(): void {
    if (this.probeTimer) clearInterval(this.probeTimer);
    if (this.renewTimer) clearTimeout(this.renewTimer);
    this.probeTimer = undefined;
    this.renewTimer = undefined;
  }

  onFatal(cb: (reason: SecretsFatalReason) => void): void {
    this.fatalCbs.push(cb);
    if (this.fatal) cb(this.fatal);
  }

  /** The token accessor (not secret), for logs and tests. */
  get accessor(): string | undefined {
    return this.token?.accessor;
  }

  private die(reason: SecretsFatalReason): void {
    if (this.fatal) return;
    this.fatal = reason;
    this.stop();
    this.passwords.clear();
    this.log({ level: 'alert', event: `secrets.${reason}` });
    for (const cb of this.fatalCbs) cb(reason);
  }

  private async login(): Promise<void> {
    let res;
    try {
      res = await this.t.request('POST', 'auth/approle/login', undefined, { role_id: this.opts.roleId, secret_id: this.opts.secretId });
    } catch (error) {
      throw new SecretsUnavailableError('unavailable', `login (${(error as BaoTransportError).category ?? 'network'})`);
    }
    const auth = (res.body as { auth?: { client_token?: string; accessor?: string; lease_duration?: number } } | undefined)?.auth;
    if (res.status !== 200 || !auth?.client_token || !auth.accessor || !auth.lease_duration) throw new SecretsUnavailableError(res.status === 400 || res.status === 403 ? 'denied' : 'unavailable', `login (HTTP ${res.status})`);
    this.token = { value: auth.client_token, accessor: auth.accessor, loginTtl: auth.lease_duration };
    this.log({ event: 'secrets.login', accessor: auth.accessor, ttlSeconds: auth.lease_duration });
    this.scheduleRenew(auth.lease_duration);
  }

  /** Renew at 2/3 of the remaining TTL (as OpenBao reports it, not the local clock). */
  private scheduleRenew(ttlSeconds: number): void {
    if (this.renewTimer) clearTimeout(this.renewTimer);
    this.renewTimer = setTimeout(() => void this.renew(), Math.max(200, Math.floor((ttlSeconds * 1000 * 2) / 3)));
    this.renewTimer.unref();
  }

  private async renew(): Promise<void> {
    if (this.fatal || !this.token) return;
    try {
      const res = await this.t.request('POST', 'auth/token/renew-self', this.token.value, {});
      if (res.status === 403) return this.die('revoked');
      const lease = (res.body as { auth?: { lease_duration?: number } } | undefined)?.auth?.lease_duration;
      if (res.status !== 200 || lease === undefined) throw new Error(`renew HTTP ${res.status}`);
      // Near the token's max TTL OpenBao grants less than asked: log in again instead of riding it out.
      if (lease < this.token.loginTtl / 2) {
        this.log({ event: 'secrets.relogin', reason: 'max-ttl' });
        await this.login();
        return;
      }
      this.scheduleRenew(lease);
    } catch (error) {
      if (error instanceof SecretsUnavailableError && error.category === 'denied') return this.die('revoked');
      this.log({ level: 'warn', event: 'secrets.renew-failed' });
      this.renewTimer = setTimeout(() => void this.renew(), this.opts.probeIntervalMs ?? 10_000);
      this.renewTimer.unref();
    }
  }

  /** One health probe: sys/health, then lookup-self (403 = revoked). Updates the staleness clock. */
  async probe(): Promise<HealthClass> {
    let health: HealthClass;
    try {
      const res = await this.t.request('GET', 'sys/health', undefined);
      health = classifyHealth(res.status);
    } catch {
      health = classifyHealth('error');
    }
    if (health === 'ok' && this.token) {
      try {
        const res = await this.t.request('GET', 'auth/token/lookup-self', this.token.value);
        if (res.status === 403) health = { fatal: 'revoked' };
        else if (res.status !== 200) health = 'unreachable';
      } catch {
        health = 'unreachable';
      }
    }
    if (health === 'ok') this.lastOk = this.now();
    return health;
  }

  private async tick(): Promise<void> {
    if (this.fatal) return;
    const h = await this.probe();
    if (typeof h === 'object') return this.die(h.fatal);
    if (h === 'unreachable') {
      const staleMs = this.now() - this.lastOk;
      this.log({ level: 'warn', event: 'secrets.unreachable', staleSeconds: Math.floor(staleMs / 1000) });
      if (staleMs > this.opts.maxStalenessMs) this.die('stale');
    }
  }

  private async call(method: 'GET' | 'POST' | 'DELETE', path: string, what: string, body?: unknown): Promise<Record<string, unknown>> {
    if (this.fatal || !this.token) throw new SecretsUnavailableError('unavailable', what);
    let res;
    try {
      res = await this.t.request(method, path, this.token.value, body);
    } catch {
      throw new SecretsUnavailableError('unavailable', what);
    }
    if (res.status === 404) throw new SecretsUnavailableError('missing', what);
    if (res.status === 403) throw new SecretsUnavailableError('denied', what);
    if (res.status !== 200 && res.status !== 204) throw new SecretsUnavailableError('unavailable', what);
    return (res.body as { data?: Record<string, unknown> } | undefined)?.data ?? {};
  }

  async read(mount: SecretMount, path: string, field: string): Promise<string> {
    if ((mount !== 'platform' && mount !== 'kv') || !PATH.test(path) || path.includes('..') || path.includes('//')) throw new SecretsUnavailableError('malformed', `${mount} path`);
    const data = await this.call('GET', `${mount}/data/${path}`, `${mount}:${path.split('/')[0]}`);
    const value = (data.data as Record<string, unknown> | undefined)?.[field];
    if (typeof value !== 'string' || value === '') throw new SecretsUnavailableError('missing', `${mount}:${path.split('/')[0]}`);
    return value;
  }

  /**
   * Spec 044 AC4: whether a KV v2 secret exists, from its metadata only (`<mount>/metadata/<path>`; the value is never
   * read). 404 → false; any other failure rejects (the caller refuses).
   */
  async exists(mount: SecretMount, path: string): Promise<boolean> {
    if ((mount !== 'platform' && mount !== 'kv') || !PATH.test(path) || path.includes('..') || path.includes('//')) throw new SecretsUnavailableError('malformed', `${mount} path`);
    try {
      const data = await this.call('GET', `${mount}/metadata/${path}`, `${mount}:${path.split('/')[0]}`);
      return typeof data.current_version === 'number' && data.current_version > 0;
    } catch (error) {
      if (error instanceof SecretsUnavailableError && error.category === 'missing') return false;
      throw error;
    }
  }

  /**
   * Prototype P0-2 (spec 044 revision 2026-11-23): writes a data source credential, `kv/guling/data-sources/<tenant>/<ref>`
   * field `value` (a new KV v2 version). Write-only: nothing is read back; errors name the mount only, never the value.
   */
  async writeDataSourceCredential(tenantId: string, ref: string, value: string): Promise<void> {
    if (!DS_TENANT.test(tenantId) || !DS_REF.test(ref)) throw new SecretsUnavailableError('malformed', 'kv:guling');
    await this.call('POST', `kv/data/guling/data-sources/${tenantId}/${ref}`, 'kv:guling', { data: { value } });
  }

  /** The reference names under `kv/guling/data-sources/<tenant>/` (metadata list, `?list=true`; never a value). None yet: []. */
  async listDataSourceCredentialRefs(tenantId: string): Promise<string[]> {
    if (!DS_TENANT.test(tenantId)) throw new SecretsUnavailableError('malformed', 'kv:guling');
    try {
      // `GET …?list=true` is OpenBao's documented equivalent of LIST (Node's HTTP parsers do not accept the LIST verb).
      const data = await this.call('GET', `kv/metadata/guling/data-sources/${tenantId}?list=true`, 'kv:guling');
      return Array.isArray(data.keys) ? data.keys.filter((k): k is string => typeof k === 'string' && DS_REF.test(k)) : [];
    } catch (error) {
      if (error instanceof SecretsUnavailableError && error.category === 'missing') return [];
      throw error;
    }
  }

  /**
   * Spec 054: a tenant model provider's key, `kv/guling/<tenant>/models/tp-<id>` field `apiKey` (the `secrets:model-key`
   * entry shape), a new KV v2 version. Write-only: nothing is read back; errors name the mount only, never the key.
   */
  async writeModelProviderKey(tenantId: string, name: string, apiKey: string): Promise<void> {
    if (!DS_TENANT.test(tenantId) || !PROVIDER_KEY.test(name)) throw new SecretsUnavailableError('malformed', 'kv:guling');
    await this.call('POST', `kv/data/guling/${tenantId}/models/${name}`, 'kv:guling', { data: { apiKey } });
  }

  /** Spec 054: deletes the provider key's metadata — every version destroyed. Already gone: done. */
  async deleteModelProviderKey(tenantId: string, name: string): Promise<void> {
    if (!DS_TENANT.test(tenantId) || !PROVIDER_KEY.test(name)) throw new SecretsUnavailableError('malformed', 'kv:guling');
    try {
      await this.call('DELETE', `kv/metadata/guling/${tenantId}/models/${name}`, 'kv:guling');
    } catch (error) {
      if (!(error instanceof SecretsUnavailableError && error.category === 'missing')) throw error;
    }
  }

  async sign(key: string, data: Uint8Array, version?: number): Promise<TransitSignature> {
    if (!KEY.test(key)) throw new SecretsUnavailableError('malformed', 'transit key');
    const out = await this.call('POST', `transit/sign/${key}`, `transit:${key}`, { input: Buffer.from(data).toString('base64'), ...(version === undefined ? {} : { key_version: version }) });
    const m = /^vault:v([1-9][0-9]{0,5}):([A-Za-z0-9+/]+={0,2})$/.exec(String(out.signature ?? ''));
    const sig = m ? Buffer.from(m[2]!, 'base64') : Buffer.alloc(0);
    if (!m || sig.length !== 64 || (version !== undefined && Number(m[1]) !== version)) throw new SecretsUnavailableError('malformed', `transit:${key}`);
    return { version: Number(m[1]), signature: sig };
  }

  async publicKeys(key: string): Promise<Map<number, Uint8Array>> {
    if (!KEY.test(key)) throw new SecretsUnavailableError('malformed', 'transit key');
    const out = await this.call('GET', `transit/keys/${key}`, `transit:${key}`);
    if (out.type !== 'ed25519') throw new SecretsUnavailableError('malformed', `transit:${key}`);
    const min = typeof out.min_decryption_version === 'number' ? out.min_decryption_version : 1;
    const keys = new Map<number, Uint8Array>();
    for (const [v, k] of Object.entries((out.keys ?? {}) as Record<string, { public_key?: string }>)) {
      const version = Number(v);
      const raw = Buffer.from(k.public_key ?? '', 'base64');
      if (!Number.isInteger(version) || version < min) continue;
      if (raw.length !== 32) throw new SecretsUnavailableError('malformed', `transit:${key}`);
      keys.set(version, raw);
    }
    if (keys.size === 0) throw new SecretsUnavailableError('missing', `transit:${key}`);
    return keys;
  }

  async createTenantKey(tenantId: string): Promise<void> {
    // The name is built and checked here (spec 019 AC3); the policy allows only type=aes256-gcm96.
    await this.call('POST', `transit/keys/${tenantKeyName(tenantId)}`, 'transit:tenant-key', { type: 'aes256-gcm96' });
  }

  async createHandlesKey(tenantId: string): Promise<void> {
    // Spec 020: created by the server through transit/keys/+ (same parameter limits as the tenant KEK).
    await this.call('POST', `transit/keys/${handlesKeyName(tenantId)}`, 'transit:handles-key', { type: 'aes256-gcm96' });
  }

  /**
   * Spec 020 data-key calls for TransitDekWrapper / TransitTenantHmac: only datakey/plaintext, decrypt and hmac (POST)
   * and key metadata (GET) of guling-tenant-<uuid> / guling-handles-<uuid>; anything else is refused locally. The error
   * names the operation only (no tenant id, no value).
   */
  async transitData(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const ok = method === 'POST' ? DATA_POST.test(path) : DATA_GET.test(path);
    const what = `transit:${path.split('/').slice(1, path.startsWith('transit/datakey/') ? 3 : 2).join('/')}`;
    if (!ok) throw new SecretsUnavailableError('malformed', what);
    return this.call(method, path, what, body);
  }

  dekWrapper(purpose: DekPurpose): DekWrapper {
    let w = this.wrappers.get(purpose);
    if (!w) this.wrappers.set(purpose, (w = new TransitDekWrapper(this, purpose)));
    return w;
  }

  tenantHmac(): TenantHmac {
    return (this.hmacImpl ??= new TransitTenantHmac(this));
  }

  /**
   * Spec 021 SoftSmProvider: KV v2 entries of the `platform` mount, only on the soft provider's paths (SOFT_SM_PATH).
   * `get` returns null for a missing path and for destroyed versions (`data: null`, T001); `create` sends `cas = 0` and
   * reports false when the path exists (400) or the write is refused (403 — a create-only principal on an existing
   * path); the provider re-reads to tell the two apart. Errors name the subtree only.
   */
  softKv(): KvStore {
    return {
      get: async (path: string): Promise<KvData | null> => {
        checkSoftPath(path);
        let out: Record<string, unknown>;
        try {
          out = await this.call('GET', `platform/data/${path}`, softWhat(path));
        } catch (error) {
          if (error instanceof SecretsUnavailableError && error.category === 'missing') return null;
          throw error;
        }
        const data = out.data;
        if (data === null || data === undefined) return null;
        const result: KvData = {};
        for (const [k, v] of Object.entries(data as Record<string, unknown>)) if (typeof v === 'string') result[k] = v;
        return result;
      },
      create: async (path: string, data: KvData): Promise<boolean> => {
        checkSoftPath(path);
        if (this.fatal || !this.token) throw new SecretsUnavailableError('unavailable', softWhat(path));
        let res;
        try {
          res = await this.t.request('POST', `platform/data/${path}`, this.token.value, { options: { cas: 0 }, data });
        } catch {
          throw new SecretsUnavailableError('unavailable', softWhat(path));
        }
        if (res.status === 200 || res.status === 204) return true;
        if (res.status === 400 || res.status === 403) return false;
        throw new SecretsUnavailableError('unavailable', softWhat(path));
      },
    };
  }

  async current(role: DbRole): Promise<string> {
    return this.passwords.get(role) ?? this.refresh(role);
  }

  async refresh(role: DbRole): Promise<string> {
    if (!DB_ROLES.includes(role)) throw new SecretsUnavailableError('malformed', 'database role');
    const data = await this.call('GET', `database/static-creds/${role}`, `database:${role}`);
    if (typeof data.password !== 'string' || data.password === '') throw new SecretsUnavailableError('missing', `database:${role}`);
    this.passwords.set(role, data.password);
    return data.password;
  }
}
