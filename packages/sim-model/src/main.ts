#!/usr/bin/env node
// Standalone sim model: node packages/sim-model/src/main.ts [port]
import { startSimModel } from './server.ts';

const port = Number(process.argv[2] ?? process.env.SIM_MODEL_PORT ?? 18900);
const server = await startSimModel({ port, host: process.env.SIM_MODEL_HOST ?? '127.0.0.1', debugEndpoints: process.env.SIM_MODEL_DEBUG === '1' });
console.log(`sim-model listening on ${server.url}`);
