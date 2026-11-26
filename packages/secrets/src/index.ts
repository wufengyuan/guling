// @guling/secrets (spec 019): referenced only by composition roots (apps/*/src/main.ts, composition.ts) and tools.
import type { DbPassword, SecretsHealth, SecretSource, TransitKeys, TransitSigner } from '@guling/core';
import { parseSecretsConfig, SecretsConfigError, type SecretsConfig } from './config.ts';
import { FileSecrets } from './file.ts';
import { OpenBaoClient, type EnvelopeKeys, type Log } from './openbao.ts';
import { httpsTransport } from './transport.ts';

export { parseSecretsConfig, SecretsConfigError, type FileConfig, type OpenBaoConfig, type SecretsConfig } from './config.ts';
export { FileDekWrapper, FileSecrets, FileTenantHmac } from './file.ts';
export { classifyHealth, OpenBaoClient, SecretsUnavailableError, type EnvelopeKeys, type HealthClass, type Log, type OpenBaoClientOptions } from './openbao.ts';
export { TransitDekWrapper, TransitTenantHmac, type TransitDataApi } from './transit-data-keys.ts';
export { ed25519FromRaw, RefreshingKeySet, type KeySetOptions } from './key-set.ts';
export { BaoTransportError, httpsTransport, type BaoResponse, type Transport } from './transport.ts';

/** `dekWrapper(purpose)` / `tenantHmac()` (spec 020): one instance per series, memoised; Transit or the file backend. */
export type ServiceSecrets = SecretSource & { exists(mount: 'platform' | 'kv', path: string): Promise<boolean> } & TransitSigner & TransitKeys & DbPassword & SecretsHealth & EnvelopeKeys & { start(): Promise<void>; stop(): void; readonly backend: 'openbao' | 'file' } & {
  /** Prototype P0-2: data source credentials, write-only (OpenBao backend only; absent on the file backend). */
  writeDataSourceCredential?(tenantId: string, ref: string, value: string): Promise<void>;
  listDataSourceCredentialRefs?(tenantId: string): Promise<string[]>;
  /** Spec 054: tenant model provider keys, write / delete only (OpenBao backend only). */
  writeModelProviderKey?(tenantId: string, name: string, apiKey: string): Promise<void>;
  deleteModelProviderKey?(tenantId: string, name: string): Promise<void>;
};

export function createSecrets(config: SecretsConfig, log: Log = () => undefined): ServiceSecrets {
  if (config.backend === 'file') {
    const f = new FileSecrets(config.dir);
    return Object.assign(f, { start: async () => log({ level: 'warn', event: 'secrets.file-backend', detail: '文件密钥后端仅用于本地开发' }), stop: () => undefined, backend: 'file' as const });
  }
  const client = new OpenBaoClient({ transport: httpsTransport(config.addr, config.caPem), roleId: config.roleId, secretId: config.secretId, maxStalenessMs: config.maxStalenessSeconds * 1000, log });
  return Object.assign(client, { backend: 'openbao' as const });
}

/**
 * The composition roots' entry: parse the environment, connect, and stop the process on a fatal secret-store state
 * (sealed, revoked, uninitialised, unreachable past SECRETS_MAX_STALENESS) — exit 75, no graceful drain (fail closed).
 * Any startup failure exits 1 with `secrets.unavailable` (category only).
 */
export async function connectSecrets(env: Record<string, string | undefined>, log: Log, exit: (code: number) => never = (c) => process.exit(c)): Promise<ServiceSecrets> {
  let secrets: ServiceSecrets;
  try {
    secrets = createSecrets(parseSecretsConfig(env), log);
    await secrets.start();
  } catch (error) {
    log({ level: 'fatal', event: 'secrets.unavailable', category: error instanceof SecretsConfigError ? 'config' : ((error as { category?: string }).category ?? 'unavailable'), detail: error instanceof SecretsConfigError ? error.message : undefined });
    return exit(1);
  }
  secrets.onFatal((reason) => {
    log({ level: 'alert', event: `secrets.${reason}`, detail: '密钥服务不可用，进程退出' });
    exit(75);
  });
  return secrets;
}

/** Reads a required secret at startup; a failure exits like connectSecrets (category only in the log). */
export async function requiredSecret(secrets: SecretSource, mount: 'platform' | 'kv', path: string, field: string, log: Log, exit: (code: number) => never = (c) => process.exit(c)): Promise<string> {
  try {
    return await secrets.read(mount, path, field);
  } catch (error) {
    log({ level: 'fatal', event: 'secrets.unavailable', category: (error as { category?: string }).category ?? 'unavailable', path: `${mount}:${path.split('/')[0]}` });
    return exit(1);
  }
}
export { FileKv, MemoryKv, SOFT_SM_PATH, type KvData, type KvStore } from './kv-store.ts';
export { parseVersionedPems, SM2_PATHS, SOFT_KEY_BYTES, softPath, SoftSmProvider, versionedPems, type SoftSeries, type SoftSmProviderOptions } from './soft-sm-provider.ts';
export { ProviderDekWrapper, ProviderTenantHmac } from './provider-keys.ts';
export { SoftKekRefused, softKekGate } from './soft-kek-gate.ts';
