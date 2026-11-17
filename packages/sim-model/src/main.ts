#!/usr/bin/env node
// Standalone sim model: node packages/sim-model/src/main.ts [port]
import { startSimModel } from './server.ts';

const port = Number(process.argv[2] ?? process.env.SIM_MODEL_PORT ?? 18900);
// The request record (/_sim/requests) holds prompts: only the local compose turns it on, never a production build.
// Security re-review NL5: the request record is only served in an explicit development or test environment.
if (process.env.SIM_MODEL_DEBUG === '1' && process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test') {
  console.error('SIM_MODEL_DEBUG needs NODE_ENV=development or NODE_ENV=test');
  process.exit(1);
}
const server = await startSimModel({ port, host: process.env.SIM_MODEL_HOST ?? '127.0.0.1', debugEndpoints: process.env.SIM_MODEL_DEBUG === '1' });
console.log(`sim-model listening on ${server.url}`);
