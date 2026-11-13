#!/usr/bin/env node
// pnpm lint:api — Spectral (container) over every OpenAPI document in docs/04-api/openapi.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../..');
const files = readdirSync(resolve(root, 'docs/04-api/openapi')).filter((f) => f.endsWith('.yaml')).map((f) => `/w/docs/04-api/openapi/${f}`);
const r = spawnSync('docker', ['run', '--rm', '-v', `${root}:/w:ro`, 'stoplight/spectral:6.15.0', 'lint', '--ruleset', '/w/.spectral.yaml', '--fail-severity', 'warn', ...files], { stdio: 'inherit' });
process.exit(r.status ?? 1);
