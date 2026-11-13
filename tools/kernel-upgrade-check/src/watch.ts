#!/usr/bin/env node
// pnpm kernel:watch — lists DSH versions published on npm (dist-tags) that the support matrix does not cover.
// Exit code 10 when there is something to check; CI then runs `pnpm kernel:check <version>` for each.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../..');
const matrix = JSON.parse(readFileSync(resolve(root, 'packages/kernel-dsh/support-matrix.json'), 'utf8')) as { versions: { version: string }[] };
const known = new Set(matrix.versions.map((v) => v.version));
const registry = process.env.npm_config_registry ?? 'https://registry.npmjs.org';
const res = await fetch(`${registry.replace(/\/$/, '')}/-/package/@deepseek-ai%2Fdsh/dist-tags`, { signal: AbortSignal.timeout(15000) });
if (!res.ok) {
  console.error(`无法读取 npm dist-tags：HTTP ${res.status}`);
  process.exit(1);
}
const tags = (await res.json()) as Record<string, string>;
const watched = ['latest', 'next'];
const fresh = [...new Set(watched.map((t) => tags[t]).filter((v): v is string => v !== undefined && !known.has(v)))];
for (const t of watched) console.log(`${t.padEnd(7)} ${tags[t] ?? '-'}${tags[t] && !known.has(tags[t]) ? '  ← 未在支持矩阵中' : ''}`);
if (fresh.length > 0) {
  console.log(`待检查：${fresh.join(' ')}`);
  process.exit(10);
}
console.log('支持矩阵已覆盖 latest 与 next。');
