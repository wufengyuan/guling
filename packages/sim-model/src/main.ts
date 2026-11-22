#!/usr/bin/env node
// Standalone sim model: node packages/sim-model/src/main.ts [port]
import { readFileSync } from 'node:fs';
import { startSimModel } from './server.ts';

const port = Number(process.argv[2] ?? process.env.SIM_MODEL_PORT ?? 18900);
// The request record (/_sim/requests) holds prompts: only the local compose turns it on, never a production build.
// Security re-review NL5: the request record is only served in an explicit development or test environment.
if (process.env.SIM_MODEL_DEBUG === '1' && process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test') {
  console.error('SIM_MODEL_DEBUG needs NODE_ENV=development or NODE_ENV=test');
  process.exit(1);
}
// Spec 022: the scripted supervisor's canary seed (64 hex characters), shared with the local stack's gateway only. Read from
// a mounted file (SIM_SUPERVISOR_SEED_FILE), never from the environment: values in the environment show in docker inspect.
const seedFile = process.env.SIM_SUPERVISOR_SEED_FILE;
const seedHex = seedFile === undefined || seedFile === '' ? undefined : readFileSync(seedFile, 'utf8').trim();
if (seedHex !== undefined && !/^[0-9a-f]{64}$/.test(seedHex)) {
  console.error('SIM_SUPERVISOR_SEED_FILE must hold 64 lower-case hex characters');
  process.exit(1);
}
const server = await startSimModel({ port, host: process.env.SIM_MODEL_HOST ?? '127.0.0.1', debugEndpoints: process.env.SIM_MODEL_DEBUG === '1', ...(seedHex === undefined ? {} : { supervisorSeed: Buffer.from(seedHex, 'hex') }) });
console.log(`sim-model listening on ${server.url}`);
