#!/usr/bin/env node
// pnpm lint:api — Spectral over every OpenAPI document in docs/04-api/openapi, with the repository ruleset.
// The local CLI (`@stoplight/spectral-cli`, pinned exactly as a root devDependency) replaces the former
// `stoplight/spectral:6.15.0` container: same version, ruleset and arguments; the exit code is Spectral's own.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../..');
const files = readdirSync(resolve(root, 'docs/04-api/openapi')).filter((f) => f.endsWith('.yaml')).map((f) => `docs/04-api/openapi/${f}`);
const bin = resolve(root, 'node_modules/.bin/spectral');
const r = spawnSync(bin, ['lint', '--ruleset', '.spectral.yaml', '--fail-severity', 'warn', ...files], { stdio: 'inherit', cwd: root });
process.exit(r.status ?? 1);
