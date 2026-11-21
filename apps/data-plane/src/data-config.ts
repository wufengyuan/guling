// Data gateway configuration of the data plane (spec 044 design 5, "配置"). Any malformed value refuses to start;
// DATA_GATEWAY_RESULT_MAX_CHARS outside 2 000–16 000 included (coordinator decision 4).
import { compileFormats, dataPlugins, type IdentifierFormat } from '@guling/core';

export interface DataGatewayConfig {
  runners: dataPlugins.DataRunnerRef[];
  tls: { ca: string; cert: string; key: string };
  maxChars: number;
  callTimeoutMs: number;
  formats: IdentifierFormat[];
}

/** The per-session rate limit and the denial throttle of the personal and authoring buses (Valkey user `dgate`). */
export interface DgateConfig {
  rpm: number;
  perTurn: number;
  valkey: { host: string; port: number; user: string; password: string };
}

const intIn = (env: Record<string, string | undefined>, name: string, def: number, min: number, max: number): number => {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return n;
};

/**
 * Security review L8: the rate limiter and throttle are built from their own configuration, required whenever the personal
 * or authoring listener exists (every tool call of those buses is limited, data gateway or not). undefined only when not
 * required and DATA_GATEWAY_VALKEY is unset.
 */
export function dgateConfig(env: Record<string, string | undefined>, read: (file: string) => string, required: boolean): DgateConfig | undefined {
  const rpm = intIn(env, 'DATA_GATEWAY_RPM', 60, 1, 600);
  const perTurn = intIn(env, 'DATA_GATEWAY_PER_TURN', 200, 1, 2000);
  if ((env.DATA_GATEWAY_VALKEY ?? '') === '' && !required) return undefined;
  const need = (k: string) => {
    const v = env[k];
    if (v === undefined || v === '') throw new Error(`${k} is required with the personal or authoring listener`);
    return v;
  };
  const vk = /^([^:/]+):(\d{1,5})$/.exec(need('DATA_GATEWAY_VALKEY'));
  if (vk === null) throw new Error('DATA_GATEWAY_VALKEY must be <host>:<port>');
  return { rpm, perTurn, valkey: { host: vk[1]!, port: Number(vk[2]), user: env.DATA_GATEWAY_VALKEY_USER ?? 'dgate', password: read(need('DATA_GATEWAY_VALKEY_PASSWORD_FILE')).trim() } };
}

/** undefined when DATA_RUNNERS is unset (no data gateway: data mounts refuse, nothing degrades). */
export function dataGatewayConfig(env: Record<string, string | undefined>, read: (file: string) => string): DataGatewayConfig | undefined {
  // Validated even without runners: the bounds are part of the deployment's contract.
  const maxChars = dataPlugins.dataResultMaxChars(env.DATA_GATEWAY_RESULT_MAX_CHARS);
  const callTimeoutMs = intIn(env, 'DATA_CALL_TIMEOUT_MS', 30_000, 1000, 120_000);
  const runners = dataPlugins.parseDataRunners(env.DATA_RUNNERS);
  if (runners.length === 0) return undefined;
  const need = (k: string) => {
    const v = env[k];
    if (v === undefined || v === '') throw new Error(`${k} is required with DATA_RUNNERS`);
    return v;
  };
  return {
    runners,
    tls: { ca: read(need('DATA_RUNNER_CA_FILE')), cert: read(need('DATA_RUNNER_CERT_FILE')), key: read(need('DATA_RUNNER_KEY_FILE')) },
    maxChars,
    callTimeoutMs,
    formats: compileFormats(JSON.parse(env.IDENTIFIER_FORMATS ?? '[]')),
  };
}
