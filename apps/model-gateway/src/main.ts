#!/usr/bin/env node
// Model gateway entry point (spec 013, ADR-0020). Listens on the kernel network address only; the only service on the
// egress network. Every configuration error refuses to start.
import { readFileSync } from 'node:fs';
import { ModelGatewayService, compileFormats } from '@guling/core';
import { Database, PgAuditSink, PgModelInstanceAuth, PgModelRouteSource, PgUsageSink } from '@guling/db';
import { listenGateway, type Backends } from './http.ts';

const env = process.env;
const log = (e: Record<string, unknown>) => console.log(JSON.stringify({ time: new Date().toISOString(), ...e }));
function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
const fromFile = (name: string) => {
  const file = env[`${name}_FILE`];
  if (file === undefined || file === '') fail(`${name}_FILE is required`);
  return readFileSync(file, 'utf8').trim();
};
const json = (name: string, fallback?: string): unknown => {
  try {
    return JSON.parse(env[name] ?? fallback ?? '');
  } catch {
    fail(`${name} must be JSON`);
  }
};

const keyHex = fromFile('MODEL_TOKEN_KEY');
if (!/^[0-9a-f]{64}$/.test(keyHex)) fail('MODEL_TOKEN_KEY_FILE must contain 64 lowercase hex characters');
const backends = json('BACKENDS') as Record<string, { url: string; egress: boolean }>;
const production = env.NODE_ENV === 'production';
for (const [name, b] of Object.entries(backends ?? {})) {
  if (!['sim', 'ollama', 'deepseek', 'openai-compatible'].includes(name)) fail(`unknown backend ${name}`);
  // Whether a backend is outside the domain is a deployment fact the gateway must be told (spec 013 AC4).
  if (typeof b.egress !== 'boolean') fail(`backend ${name}: egress (true / false) is required`);
  // Kept consistent with the console's "possibly egress" rule: sim and ollama are in-domain kinds.
  if ((name === 'sim' || name === 'ollama') && b.egress) fail(`backend ${name} runs in the domain: declare it egress: false (use openai-compatible for remote endpoints)`);
  if (name === 'sim' && production && env.GULING_ALLOW_SIM_MODEL !== '1') fail('the scripted model (sim) is refused in production (set GULING_ALLOW_SIM_MODEL=1 only for the local compose stack)');
  try {
    const u = new URL(b.url);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error();
  } catch {
    fail(`backend ${name}: url must be a plain http(s) URL`);
  }
}
// Strict: only unset, "true" or "false" (a typo must not silently leave egress on, security review M3).
if (env.EGRESS_ENABLED !== undefined && env.EGRESS_ENABLED !== 'true' && env.EGRESS_ENABLED !== 'false') fail('EGRESS_ENABLED must be true or false');
const egressEnabled = env.EGRESS_ENABLED !== 'false';
const db = new Database({ appUrl: fromFile('DATABASE_URL_APP') });
let svc: ModelGatewayService;
try {
  svc = new ModelGatewayService({
    tokenKey: Buffer.from(keyHex, 'hex'),
    instances: new PgModelInstanceAuth(db),
    routes: new PgModelRouteSource(db),
    usage: new PgUsageSink(db),
    audit: new PgAuditSink(db),
    formats: compileFormats(json('IDENTIFIER_FORMATS', '[]')),
    backends: new Map(Object.entries(backends).map(([name, b]) => [name, { egress: b.egress }])),
    egressEnabled,
    defaultLocal: json('DEFAULT_LOCAL') as { backend: string; model: string },
    log,
  });
} catch (error) {
  fail(String(error));
}
const listening = await listenGateway(svc, backends as Backends, Number(env.MODEL_GATEWAY_PORT ?? 8090), env.MODEL_GATEWAY_HOST ?? '127.0.0.1', log);
log({ event: 'model-gateway.ready', url: listening.url, backends: Object.keys(backends) });
const shutdown = () => void listening.close().then(() => db.close()).then(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
