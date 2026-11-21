// Synthetic clinical connector `synth` (spec 011): synthetic data only, registered with the tool bus.
//   BUS_PUBLIC_KEY_FILE=… [BUS_KID=data-plane] [HOST=127.0.0.1] [PORT=9101] node src/main.ts
import { readFileSync } from 'node:fs';
import { serviceTokenSignerFromPem, suiteFromEnv } from '@guling/crypto';
import { createConnector } from '@guling/mcp-kit';
import { CONNECTOR_NAME, synthTools } from './tools.ts';

const env = process.env;
// Spec 021 AC11: GULING_CRYPTO selects the verifier — EdDSA (BUS_PUBLIC_KEY_FILE) or SM2SM3 (BUS_SM2_PUBLIC_KEY_FILE);
// the other algorithm is refused. An unknown GULING_CRYPTO refuses to start.
let suite;
try {
  suite = suiteFromEnv(env);
} catch (error) {
  console.error(JSON.stringify({ level: 'fatal', event: (error as { code?: string }).code ?? 'config.invalid', message: (error as Error).message }));
  process.exit(1);
}
const keyFile = suite.serviceTokenAlg === 'SM2SM3' ? env.BUS_SM2_PUBLIC_KEY_FILE : env.BUS_PUBLIC_KEY_FILE;
if (keyFile === undefined || keyFile === '') {
  console.error(JSON.stringify({ level: 'fatal', event: 'config.invalid', message: `${suite.serviceTokenAlg === 'SM2SM3' ? 'BUS_SM2_PUBLIC_KEY_FILE' : 'BUS_PUBLIC_KEY_FILE'} is required` }));
  process.exit(1);
}
// The kid must match the data plane's signing key (tokens with another kid are refused).
const verifier = serviceTokenSignerFromPem(suite, env.BUS_KID ?? 'data-plane', undefined, readFileSync(keyFile, 'utf8'));
const running = await createConnector({ name: CONNECTOR_NAME, verifier, tools: synthTools() }).listen(Number(env.PORT ?? 9101), env.HOST ?? '127.0.0.1');
console.log(JSON.stringify({ level: 'info', event: 'connector.started', connector: CONNECTOR_NAME, url: running.url }));
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void running.close().then(() => process.exit(0)));
