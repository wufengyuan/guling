#!/usr/bin/env node
// pnpm gen:contracts [--check] — generates TypeScript types from docs/04-api/openapi/*.yaml (openapi-typescript).
// --check regenerates into a temp dir and fails if the committed files differ (docs-gate, ADR-0008).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const check = process.argv.includes('--check');
const root = resolve(import.meta.dirname, '../../..');
const dir = resolve(root, 'docs/04-api/openapi');
const generated = resolve(import.meta.dirname, 'generated');
const outDir = check ? mkdtempSync(join(tmpdir(), 'contracts-')) : generated;
const stale: string[] = [];
for (const file of readdirSync(dir).filter((f) => f.endsWith('.yaml'))) {
  const name = file.replace(/\.yaml$/, '.ts');
  const r = spawnSync('pnpm', ['exec', 'openapi-typescript', resolve(dir, file), '-o', join(outDir, name)], { cwd: resolve(import.meta.dirname, '..'), stdio: check ? 'pipe' : 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
  if (check) {
    const committed = existsSync(join(generated, name)) ? readFileSync(join(generated, name), 'utf8') : '';
    if (committed !== readFileSync(join(outDir, name), 'utf8')) stale.push(name);
  }
}
if (stale.length > 0) {
  console.error(`接口类型与 OpenAPI 文档不同步：${stale.join(', ')}。运行 pnpm gen:contracts`);
  process.exit(1);
}
if (check) console.log('接口类型与 OpenAPI 文档同步');
