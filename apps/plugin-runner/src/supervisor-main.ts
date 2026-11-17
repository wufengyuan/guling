// Supervisor entry (same image as the runner, second entry point; spec 038 design 3a).
//   SUP_MODE=plugin|host SUP_KEY_FILE=… [RUNNER_KEY_CHECK=strict|shape] SUP_EXPECT_MEMORY_MAX=… SUP_EXPECT_SWAP_MAX=…
//   SUP_EXPECT_PIDS_MAX=… SUP_EXPECT_CPU_MAX=… [SUP_BASELINE] [SUP_SLICE_DIR=/obs/slice] [SUP_CALLS_DIR=/obs/calls]
//   [SUP_RUNSC_DIR=/obs/runsc] [PORT=9444] [LISTEN_HOST=0.0.0.0] node src/supervisor-main.ts
// GET /healthz (no auth) and GET /v1/verify (supervisor key, read-only). Observes only; never restarts anything.
import { createServer, type ServerResponse } from 'node:http';
import { bearerMatches } from './auth.ts';
import { EXIT_CONFIG, KeyFileError, parseKeyCheckMode, readKeyFile } from './keyfile.ts';
import { SupervisorConfigError, supervisorConfigFromEnv, verify } from './supervisor.ts';

const env = process.env;
const fatal = (event: string, message: string): never => {
  console.error(JSON.stringify({ level: 'fatal', event, message }));
  process.exit(EXIT_CONFIG);
};

// The supervisor must not run as root, nor share the sandbox gid 65534 (design 3a, review L5).
if (process.getuid?.() === 0) fatal('supervisor.config-invalid', 'supervisor must not run as root');
if (process.getgid?.() === 65534) fatal('supervisor.config-invalid', 'supervisor gid must not be 65534');

let key: Buffer;
let config;
try {
  key = readKeyFile(env.SUP_KEY_FILE ?? '/run/secrets/supervisor_key', parseKeyCheckMode(env.RUNNER_KEY_CHECK));
  config = supervisorConfigFromEnv(env);
} catch (error) {
  if (error instanceof KeyFileError || error instanceof SupervisorConfigError) fatal('supervisor.config-invalid', error.message);
  throw error;
}
const supervisorConfig = config;

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
};

const server = createServer((req, res) => {
  const path = new URL(req.url ?? '/', 'http://supervisor').pathname;
  if (req.method !== 'GET') return send(res, 405, { code: 'invalid', message: '方法不允许' });
  if (path === '/healthz') return send(res, 200, { ok: true });
  if (path !== '/v1/verify') return send(res, 404, { code: 'not-found', message: '接口不存在' });
  if (!bearerMatches(req, key)) return send(res, 401, { code: 'unauthorized', message: '未认证' });
  // Wire form (plugin-supervisor.yaml): residualCgroups is a count; an observation failure (no instance) is 503 and
  // callers treat it as unavailable (fail closed).
  try {
    const v = verify(supervisorConfig);
    if (v.runnerInstance === null) return send(res, 503, { code: 'unavailable', message: '无法观察' });
    return send(res, 200, { ...v, residualCgroups: v.residualCgroups.length });
  } catch {
    return send(res, 503, { code: 'unavailable', message: '无法观察' });
  }
});
server.requestTimeout = 5_000;
server.listen(Number(env.PORT ?? 9444), env.LISTEN_HOST ?? '0.0.0.0', () => {
  console.log(JSON.stringify({ level: 'info', event: 'supervisor.ready', mode: supervisorConfig.mode }));
});
const stop = () => server.close(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
