// Secret-store ports (spec 019, ADR-0024). The OpenBao implementation lives in packages/secrets and is registered only in
// composition roots; core depends on these interfaces alone.

/** KV v2 mounts: platform secrets (`platform/`) and tenant model-provider keys (`kv/`). */
export type SecretMount = 'platform' | 'kv';

export interface SecretSource {
  /** One field of a KV v2 secret. Missing path, missing field or a refused read reject (fail closed). */
  read(mount: SecretMount, path: string, field: string): Promise<string>;
}

export interface TransitSignature {
  version: number;
  /** Raw signature bytes (Ed25519: 64 bytes). */
  signature: Uint8Array;
}

export interface TransitSigner {
  /** Signs with `version` when given (checkpoints pin the version whose kid the body names), else the latest. */
  sign(key: string, data: Uint8Array, version?: number): Promise<TransitSignature>;
}

export interface TransitKeys {
  /** The key's current public key set (version → raw 32-byte Ed25519 public key). Retired versions are absent. */
  publicKeys(key: string): Promise<Map<number, Uint8Array>>;
  /** Creates `guling-tenant-<tenantId>` (aes256-gcm96, not exportable) for step 4.3b; idempotent. */
  createTenantKey(tenantId: string): Promise<void>;
  /** Creates `guling-handles-<tenantId>` (aes256-gcm96, not exportable; spec 020 handle DEKs); idempotent. */
  createHandlesKey(tenantId: string): Promise<void>;
}

/** OpenBao static database roles (spec 019 AC8). */
export type DbRole = 'guling-app' | 'guling-dataplane' | 'guling-gateway' | 'guling-archiver' | 'guling-backfill';

export interface DbPassword {
  /** The cached current password (read once, reused for new connections). */
  current(role: DbRole): Promise<string>;
  /** Re-reads the password after an authentication failure (rotation). */
  refresh(role: DbRole): Promise<string>;
}

export type SecretsFatalReason = 'sealed' | 'revoked' | 'uninitialized' | 'stale';

export interface SecretsHealth {
  /** Called once when the secret store says stop (sealed, token revoked, uninitialised, unreachable past the limit). */
  onFatal(cb: (reason: SecretsFatalReason) => void): void;
}

/** Transit key names used by the platform. */
export const MODEL_TOKEN_KEY = 'guling-model-token';
export const AUDIT_CHECKPOINT_KEY = 'guling-audit-checkpoint';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `guling-tenant-<lowercase uuid>`; anything else is refused before it reaches OpenBao (spec 019 AC3). */
export function tenantKeyName(tenantId: string): string {
  if (!UUID.test(tenantId)) throw new Error('tenant key: tenant id must be a lowercase UUID');
  return `guling-tenant-${tenantId}`;
}

/** `guling-handles-<lowercase uuid>` (spec 020: the handle-mapping KEK); the same check as tenantKeyName. */
export function handlesKeyName(tenantId: string): string {
  if (!UUID.test(tenantId)) throw new Error('handles key: tenant id must be a lowercase UUID');
  return `guling-handles-${tenantId}`;
}
