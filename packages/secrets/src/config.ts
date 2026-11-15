// Secret-store configuration (spec 019 AC10, AC13). Fail closed: anything unclear refuses to start.
import { readFileSync } from 'node:fs';

export interface OpenBaoConfig {
  backend: 'openbao';
  /** https://172.30.10.73:8200 */
  addr: string;
  /** OpenBao's CA certificate (public): trusted only by this client's own TLS connections. */
  caPem: string;
  roleId: string;
  secretId: string;
  maxStalenessSeconds: number;
}
export interface FileConfig {
  backend: 'file';
  dir: string;
  maxStalenessSeconds: number;
}
export type SecretsConfig = OpenBaoConfig | FileConfig;

export class SecretsConfigError extends Error {}

const readTrim = (file: string) => readFileSync(file, 'utf8').trim();

/**
 * SECRETS_BACKEND defaults to `openbao`. The file backend is allowed only when NODE_ENV is exactly `development` or
 * `test` (unset, empty or anything else counts as production) and GULING_ALLOW_FILE_SECRETS=1 exactly. SECRETS_MAX_STALENESS must be an integer in 30–900 (default 300).
 */
export function parseSecretsConfig(env: Record<string, string | undefined>, read: (file: string) => string = readTrim): SecretsConfig {
  const rawStale = env.SECRETS_MAX_STALENESS ?? '300';
  if (!/^\d{1,4}$/.test(rawStale) || Number(rawStale) < 30 || Number(rawStale) > 900) throw new SecretsConfigError('SECRETS_MAX_STALENESS must be an integer between 30 and 900 (seconds)');
  const maxStalenessSeconds = Number(rawStale);
  const backend = env.SECRETS_BACKEND ?? 'openbao';
  if (backend === 'file') {
    if (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test') throw new SecretsConfigError('SECRETS_BACKEND=file needs NODE_ENV=development or test (unset counts as production)');
    if (env.GULING_ALLOW_FILE_SECRETS !== '1') throw new SecretsConfigError('SECRETS_BACKEND=file needs GULING_ALLOW_FILE_SECRETS=1 (local development only)');
    if (!env.SECRETS_DIR) throw new SecretsConfigError('SECRETS_DIR is required with SECRETS_BACKEND=file');
    return { backend: 'file', dir: env.SECRETS_DIR, maxStalenessSeconds };
  }
  if (backend !== 'openbao') throw new SecretsConfigError(`unknown SECRETS_BACKEND ${backend}`);
  const need = (k: string) => {
    const v = env[k];
    if (v === undefined || v === '') throw new SecretsConfigError(`${k} is required`);
    return v;
  };
  const addr = need('OPENBAO_ADDR');
  let url: URL;
  try {
    url = new URL(addr);
  } catch {
    throw new SecretsConfigError('OPENBAO_ADDR is not a URL');
  }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search !== '' || url.username !== '') throw new SecretsConfigError('OPENBAO_ADDR must be https://<host>:<port> (TLS only)');
  const caPem = read(need('OPENBAO_CA_FILE'));
  if (!caPem.includes('-----BEGIN CERTIFICATE-----')) throw new SecretsConfigError('OPENBAO_CA_FILE holds no certificate');
  const roleId = read(need('OPENBAO_ROLE_ID_FILE'));
  const secretId = read(need('OPENBAO_SECRET_ID_FILE'));
  if (roleId === '' || secretId === '') throw new SecretsConfigError('AppRole role_id / secret_id file is empty');
  return { backend: 'openbao', addr: url.origin, caPem, roleId, secretId, maxStalenessSeconds };
}
