// Spec 027 T008: the OpenBao side of the lake connector in the local compose — its own policy (read only on
// platform/data/connector-lake/sources/*), an AppRole bound to its connsecrets address, the role_id / secret_id files, and
// the synthetic sources' role passwords (the same values lake-synthetic's init reads from its /run/secrets). Nothing
// here prints a secret; everything lands in deploy/compose/.generated (gitignored).
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LAKE_SOURCES_LOCAL } from './lake-secrets.ts';
import { Bao, issueSecretId, secretIdValid, type Paths, type Runner } from './openbao.ts';

export { CONNECTOR_LAKE_APPROLE_FILES, LAKE_SECRET_KEYS, LAKE_SOURCES_LOCAL, lakeSecretFiles } from './lake-secrets.ts';

export const CONNECTOR_LAKE_IP = '172.30.71.20';
export const BAO_CONNSECRETS_IP = '172.30.71.73';
export const LAKE_ROLE = 'guling-connector-lake';

/** The connector's policy: token self-service and read on its own prefix; metadata, delete and destroy denied. */
export function connectorLakePolicy(): string {
  return [
    `# ${LAKE_ROLE}（规格 027，生成文件）：只读自己的前缀 platform/data/connector-lake/sources/*；其他平台路径与 kv 都不可读。`,
    'path "auth/token/renew-self" { capabilities = ["update"] }',
    'path "auth/token/lookup-self" { capabilities = ["read"] }',
    'path "platform/data/connector-lake/sources/*" { capabilities = ["read"] }',
    'path "platform/metadata/*" { capabilities = ["deny"] }',
    'path "platform/delete/*" { capabilities = ["deny"] }',
    'path "platform/destroy/*" { capabilities = ["deny"] }',
    '',
  ].join('\n');
}

export function configureLake(r: Runner, p: Paths, rootToken: string, env: Record<string, string>, log: (s: string) => void = console.log): void {
  const bao = new Bao(r, rootToken);
  bao.must(['policy', 'write', LAKE_ROLE, '-'], connectorLakePolicy());
  bao.write(`auth/approle/role/${LAKE_ROLE}`, { token_policies: [LAKE_ROLE], token_no_default_policy: true, secret_id_bound_cidrs: [`${CONNECTOR_LAKE_IP}/32`], token_bound_cidrs: [`${CONNECTOR_LAKE_IP}/32`], token_ttl: '1h', token_max_ttl: '24h', secret_id_ttl: 0, token_type: 'service' });
  const roleId = bao.json<{ data: { role_id: string } }>(['read', `auth/approle/role/${LAKE_ROLE}/role-id`]).data.role_id;
  writeFileSync(join(p.secrets, 'connector_lake_approle_role_id'), roleId, { mode: 0o600 });
  const secretFile = join(p.secrets, 'connector_lake_approle_secret_id');
  const current = existsSync(secretFile) ? readFileSync(secretFile, 'utf8').trim() : '';
  if (current === '' || !secretIdValid(bao, LAKE_ROLE, current)) {
    writeFileSync(secretFile, issueSecretId(bao, LAKE_ROLE), { mode: 0o600 });
    log(`已为 ${LAKE_ROLE} 签发 secret_id（绑定 ${CONNECTOR_LAKE_IP}/32）`);
  }
  chmodSync(secretFile, 0o600);
  for (const [source, roles] of Object.entries(LAKE_SOURCES_LOCAL)) {
    const fields = Object.fromEntries(Object.entries(roles).map(([role, key]) => [role, env[key]]));
    if (Object.values(fields).some((v) => v === undefined || v.length < 16)) throw new Error('synthetic lake role password missing in the local custody copy');
    const path = `connector-lake/sources/${source}`;
    const have = bao.kvExists('platform', path) ? bao.kvGet('platform', path) : undefined;
    if (have === undefined || Object.entries(fields).some(([k, v]) => have[k] !== v)) {
      // Values through stdin, one field at a time would drop the others: write the JSON object from stdin.
      bao.must(['kv', 'put', '-mount=platform', path, '-'], JSON.stringify(fields));
    }
  }
}
