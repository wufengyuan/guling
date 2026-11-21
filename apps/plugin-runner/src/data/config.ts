// Configuration of the data runner (spec 044 design 4.1, "配置"). Anything off is a startup failure (exit 78): a data runner
// that cannot prove its tenant, its listen address, its deployment form or its limits never starts.
import { dataPlugins } from '@guling/core';

export interface DataRunnerConfig {
  runnerId: string;
  tenantId: string;
  listenHost: string;
  listenPort: number;
  deployment: 'compose-dev' | 'compose-prod' | 'k8s';
  deniedDeployment: string[];
  maxSandboxes: number;
  concurrency: number;
  callTimeoutMs: number;
  installTimeoutMs: number;
  dnsServers: string[] | undefined;
  dataDir: string;
  /** Container cgroup limits: strict (nsdelegate), or supervised (the supervisor's limitsMatch) only in compose-dev (R102). */
  rootLimits: 'strict' | 'supervised';
}

export class DataConfigError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const intIn = (env: Record<string, string | undefined>, name: string, def: number, min: number, max: number): number => {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new DataConfigError(`${name} must be an integer between ${min} and ${max}`);
  return n;
};

export function parseDataRunnerConfig(env: Record<string, string | undefined>): DataRunnerConfig {
  const runnerId = env.RUNNER_ID ?? '';
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(runnerId)) throw new DataConfigError('RUNNER_ID is required');
  const tenantId = env.RUNNER_TENANT_ID ?? '';
  if (!UUID.test(tenantId)) throw new DataConfigError('RUNNER_TENANT_ID must be a tenant uuid (data runners are statically pinned)');
  // Security M6: only the control network address, never 0.0.0.0 or a data source network.
  const m = /^((?:\d{1,3}\.){3}\d{1,3}):(\d{1,5})$/.exec(env.DATA_RUNNER_LISTEN ?? '');
  if (m === null || dataPlugins.parseIp(m[1]!) === undefined || m[1] === '0.0.0.0' || m[1]!.startsWith('127.')) throw new DataConfigError('DATA_RUNNER_LISTEN must be <control network address>:<port>');
  let gate: ReturnType<typeof dataPlugins.deploymentGate>;
  try {
    gate = dataPlugins.deploymentGate(env);
  } catch (e) {
    throw new DataConfigError((e as Error).message);
  }
  let denied: string[];
  try {
    denied = dataPlugins.parseDeniedList(env.DATA_ALWAYS_DENY);
  } catch (e) {
    throw new DataConfigError((e as Error).message);
  }
  // Security review L4: required outside compose-dev and whenever the development carve-out is set.
  if (denied.length === 0 && (gate.deployment !== 'compose-dev' || gate.devCarveout)) throw new DataConfigError('DATA_ALWAYS_DENY must list the deployment service ranges');
  const dns = (env.DATA_DNS_SERVERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (dns.some((s) => dataPlugins.parseIp(s) === undefined)) throw new DataConfigError('DATA_DNS_SERVERS must be IP addresses');
  const rl = env.RUNNER_CGROUP_ROOT_LIMITS ?? 'strict';
  if (rl !== 'strict' && rl !== 'supervised') throw new DataConfigError('RUNNER_CGROUP_ROOT_LIMITS must be strict or supervised');
  if (rl === 'supervised' && gate.deployment !== 'compose-dev') throw new DataConfigError('RUNNER_CGROUP_ROOT_LIMITS=supervised is only allowed with GULING_DEPLOYMENT=compose-dev');
  return {
    rootLimits: rl,
    runnerId,
    tenantId,
    listenHost: m[1]!,
    listenPort: Number(m[2]),
    deployment: gate.deployment,
    deniedDeployment: denied,
    maxSandboxes: intIn(env, 'DATA_SANDBOX_MAX', 8, 1, 32),
    concurrency: intIn(env, 'DATA_SANDBOX_CONCURRENCY', 4, 1, 16),
    callTimeoutMs: intIn(env, 'DATA_CALL_TIMEOUT_MS', 30_000, 1000, 120_000),
    installTimeoutMs: intIn(env, 'DATA_INSTALL_TIMEOUT_MS', 120_000, 30_000, 600_000),
    dnsServers: dns.length > 0 ? dns : undefined,
    dataDir: env.DATA_DIR ?? '/run/data',
  };
}
