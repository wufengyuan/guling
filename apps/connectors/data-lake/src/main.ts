// Lake connector `lake` (spec 027): parameterised templates over the lake's service views, graded read-only roles,
// statistical disclosure control. Single replica (the hourly budget is in memory).
//   BUS_PUBLIC_KEY_FILE=… LAKE_CATALOG_FILE=… LAKE_SOURCES='[…]' LAKE_TENANTS='[…]' [LAKE_ALLOW_SYNTHETIC=1]
//   OPENBAO_ADDR=… OPENBAO_CA_FILE=… OPENBAO_ROLE_ID_FILE=… OPENBAO_SECRET_ID_FILE=… [HOST] [PORT=9102] node src/main.ts
// Passwords come only from OpenBao (`platform/connector-lake/sources/<source>`, fields L1, L2, L3?) through its listener
// on the `connsecrets` network: never from files or the environment.
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { serviceTokenSignerFromPem, suiteFromEnv } from '@guling/crypto';
import { createConnector } from '@guling/mcp-kit';
import { connectSecrets } from '@guling/secrets';
import { startLake } from './start.ts';

const log = (e: Record<string, unknown>) => console.log(JSON.stringify(e));
const fatal = (event: string, message: string): never => {
  console.error(JSON.stringify({ level: 'fatal', event, message }));
  process.exit(1);
};
const env = process.env;
let suite;
try {
  suite = suiteFromEnv(env);
} catch (error) {
  fatal((error as { code?: string }).code ?? 'config.invalid', (error as Error).message);
}
const keyFile = suite!.serviceTokenAlg === 'SM2SM3' ? env.BUS_SM2_PUBLIC_KEY_FILE : env.BUS_PUBLIC_KEY_FILE;
if (keyFile === undefined || keyFile === '') fatal('config.invalid', 'BUS_PUBLIC_KEY_FILE (or BUS_SM2_PUBLIC_KEY_FILE) is required');
const verifier = serviceTokenSignerFromPem(suite!, env.BUS_KID ?? 'data-plane', undefined, readFileSync(keyFile!, 'utf8'));
// Exits on a fatal secret-store state (sealed, revoked, unreachable past SECRETS_MAX_STALENESS — R37).
const secrets = await connectSecrets(env, log);
let lake;
try {
  lake = await startLake({
    env,
    readFile: (p) => readFileSync(p, 'utf8'),
    passwords: (source, role) => secrets.read('platform', `connector-lake/sources/${source}`, role),
    newPool: (config) => new pg.Pool({ ...config, types: { getTypeParser: (oid: number, format?: string) => (oid === 1082 ? (v: string) => v : pg.types.getTypeParser(oid, format as 'text')) } as never }),
    log,
  });
} catch (error) {
  fatal('config.invalid', (error as Error).message);
}
const running = await createConnector({ name: 'lake', verifier, tools: lake!.tools }).listen(Number(env.PORT ?? 9102), env.HOST ?? '127.0.0.1');
log({ level: 'info', event: 'connector.started', connector: 'lake', url: running.url, revision: lake!.revision });
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    lake!.stop();
    secrets.stop();
    void running.close().then(() => process.exit(0));
  });
}
