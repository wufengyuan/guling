#!/usr/bin/env node
// Data plane entry point (spec 010). Listeners bind to one network each (ADR-0018): MCP on the kernel network
// address, the internal API on the app network address.
import { readFileSync } from 'node:fs';
import { localDbConfig } from '@guling/db/local';
import { parseInternalDomains } from '@guling/core';
import { composeDataPlane, parseHandleMasterKey } from './composition.ts';

function secret(name: string): string | undefined {
  const file = process.env[`${name}_FILE`];
  return file !== undefined ? readFileSync(file, 'utf8').trim() : process.env[name];
}
function required(name: string): string {
  const v = secret(name);
  if (v === undefined || v === '') {
    console.error(`${name} is required`);
    process.exit(1);
  }
  return v;
}

/** Only from a file (never an environment value): the master key must not show up in `docker inspect`. */
function handleMasterKey(): Buffer {
  const file = process.env.HANDLE_MASTER_KEY_FILE;
  if (file === undefined || file === '') {
    console.error('HANDLE_MASTER_KEY_FILE is required');
    process.exit(1);
  }
  try {
    return parseHandleMasterKey(readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(String(error));
    process.exit(1);
  }
}

const env = process.env;
let internalDomains: string[];
try {
  internalDomains = parseInternalDomains(env.INTERNAL_DOMAINS);
} catch (error) {
  console.error(String(error));
  process.exit(1);
}
const appUrl = secret('DATABASE_URL_APP');
const log = (e: Record<string, unknown>) => console.log(JSON.stringify({ time: new Date().toISOString(), ...e }));
const dp = composeDataPlane(
  {
    db: appUrl ? { appUrl } : localDbConfig(),
    serverInternalUrl: required('SERVER_INTERNAL_URL'),
    connectors: JSON.parse(env.CONNECTORS ?? '[]') as never,
    signingKeyPem: required('DATA_PLANE_SIGNING_KEY'),
    serverPublicKeyPem: required('SERVER_PUBLIC_KEY'),
    mcp: { host: env.MCP_HOST ?? '127.0.0.1', port: Number(env.MCP_PORT ?? 8091) },
    internal: { host: env.INTERNAL_HOST ?? '127.0.0.1', port: Number(env.INTERNAL_PORT ?? 8092) },
    handleMasterKey: handleMasterKey(),
    internalDomains,
  },
  log,
);
const { mcp, internal } = await dp.start();
log({ event: 'data-plane.ready', mcp: mcp.url, internal: internal.url, tools: dp.catalog.list().map((t) => t.name) });
const shutdown = () => void dp.close().then(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
