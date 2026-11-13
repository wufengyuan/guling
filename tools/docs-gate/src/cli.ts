#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { findBrokenLinks } from './links.ts';
import { listFiles } from './files.ts';

const root = resolve(import.meta.dirname, '../../..');
const targets = [...listFiles(resolve(root, 'docs'), ['.md']), ...listFiles(resolve(root, 'specs'), ['.md'])];
for (const top of ['CLAUDE.md', 'README.md']) {
  if (existsSync(resolve(root, top))) targets.push(resolve(root, top));
}

const problems = targets.flatMap((file) => findBrokenLinks(file));
for (const p of problems) {
  console.error(`断链 ${p.file.replace(root + '/', '')}:${p.line} → ${p.target}`);
}
if (problems.length > 0) {
  console.error(`docs-gate: ${problems.length} 个问题`);
  process.exit(1);
}
console.log(`docs-gate: 通过（检查了 ${targets.length} 个文档）`);
