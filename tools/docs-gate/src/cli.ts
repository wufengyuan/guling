#!/usr/bin/env node
// pnpm docs:check — documentation gate (ADR-0008).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { findBrokenLinks } from './links.ts';
import { listFiles } from './files.ts';
import { checkAdrIndex, checkTrace } from './trace.ts';
import { unclassifiedColumns } from './migrations.ts';
import { missingTestRefs } from './test-refs.ts';
import { authoringSystemCallsOutsideAllowed, dialectTermsOutsideDialects, dshPluginCommandOutsideDialects } from './dsh-internals.ts';
import { DATA_INIT_FILE, dataInitProblems, HTTP_BRIDGE_FILES, httpBridgeProblems } from './http-bridge-static.ts';
import { archiveParsingOnHost, mintOutsideEvidenceSource, platformCallsOutsideAllowed, runnerPinOutsideSystem } from './platform-functions.ts';
import { loadMigrations, migrationsHash } from '@guling/db';
import { parse as parseYaml } from 'yaml';

const root = resolve(import.meta.dirname, '../../..');
const read = (path: string): string => readFileSync(resolve(root, path), 'utf8');
const errors: string[] = [];

// 1. Broken relative links in all markdown docs.
const docs = [...listFiles(resolve(root, 'docs'), ['.md']), ...listFiles(resolve(root, 'specs'), ['.md'])];
for (const top of ['CLAUDE.md', 'README.md']) if (existsSync(resolve(root, top))) docs.push(resolve(root, top));
for (const p of docs.flatMap((file) => findBrokenLinks(file))) {
  errors.push(`断链 ${p.file.replace(root + '/', '')}:${p.line} → ${p.target}`);
}

// 2. Requirements ↔ roadmap traceability.
const reqDir = resolve(root, 'docs/01-requirements');
const requirementDocs = readdirSync(reqDir)
  .filter((f) => /^(PRD-.*|NFR)\.md$/.test(f))
  .map((f) => readFileSync(resolve(reqDir, f), 'utf8'));
for (const p of checkTrace(requirementDocs, read('docs/06-roadmap/roadmap.md'))) {
  errors.push(`追溯 ${p.id}：${p.detail}`);
}

// 3. ADR index ↔ ADR files.
const adrDir = resolve(root, 'docs/02-architecture/adr');
const adrFiles = readdirSync(adrDir).filter((f) => /^\d{4}-.*\.md$/.test(f));
errors.push(...checkAdrIndex(read('docs/02-architecture/adr/README.md'), adrFiles));

// 4. Migrations: every column classified; generated data dictionary up to date.
const migrations = loadMigrations();
for (const m of migrations) {
  for (const col of unclassifiedColumns(m.sql)) errors.push(`迁移 ${m.file}：列 ${col} 缺少 'L<0-3> 加密:<是|否> 说明' 注释`);
}
const hashFile = resolve(root, 'docs/05-database/generated/.source-hash');
const recorded = existsSync(hashFile) ? readFileSync(hashFile, 'utf8').trim() : '';
if (migrations.length > 0 && recorded !== migrationsHash()) errors.push('数据字典已过期：运行 pnpm stack:up && pnpm db:migrate && pnpm db:docs');

// 5. Every interface document under docs/04-api parses as YAML (Spectral only lints the OpenAPI files; an
//    invalid AsyncAPI document went unnoticed once).
for (const file of listFiles(resolve(root, 'docs/04-api'), ['.yaml', '.yml'])) {
  try {
    parseYaml(readFileSync(file, 'utf8'));
  } catch (error) {
    errors.push(`接口文档 ${file.replace(root + '/', '')} 不是合法 YAML：${(error as Error).message.split('\n')[0]}`);
  }
}

// 6. Spec 039 T015: tests a red-team file references by name exist.
const testFiles = ['apps', 'packages', 'e2e', 'tools'].flatMap((d) => listFiles(resolve(root, d), ['.ts'])).filter((f) => f.endsWith('.test.ts') && !f.includes('/node_modules/'));
const redteam = testFiles.filter((f) => f.includes('/e2e/personal/'));
errors.push(...missingTestRefs(redteam.map((f) => ({ file: f.replace(root + '/', ''), source: readFileSync(f, 'utf8') })), testFiles.map((f) => readFileSync(f, 'utf8'))));

// 7. Spec 040 T019: the `dsh plugin` command line is spelled only in the kernel-dsh dialects (ADR-0045).
const sources = ['apps', 'packages', 'tools'].flatMap((d) => listFiles(resolve(root, d), ['.ts', '.tsx'])).filter((f) => !f.includes('/node_modules/') && !f.includes('/generated/'));
for (const p of dshPluginCommandOutsideDialects(sources.map((f) => ({ file: f.replace(root + '/', ''), source: readFileSync(f, 'utf8') })))) {
  errors.push(`内核边界 ${p.file}:${p.line}：dsh plugin 命令只能写在 packages/kernel-dsh/src/dialects 中 → ${p.text}`);
}

// 7b. Spec 043 (kernel review M5): plugin-manager names, Creator skills and registry variables only in the dialects; the
// authoring system functions only in the authoring service (and the repository that runs them).
for (const p of dialectTermsOutsideDialects(sources.map((f) => ({ file: f.replace(root + '/', ''), source: readFileSync(f, 'utf8') })))) {
  errors.push(`内核边界 ${p.file}:${p.line}：插件管理工具名、Creator skill、注册表变量与内核包名只能写在 packages/kernel-dsh/src/dialects 中 → ${p.text}`);
}
for (const p of authoringSystemCallsOutsideAllowed(sources.map((f) => ({ file: f.replace(root + '/', ''), source: readFileSync(f, 'utf8') })))) {
  errors.push(`创作系统函数 ${p.file}:${p.line}：authoring_system_* 只能由创作服务的定时任务调用 → ${p.text}`);
}

// 8. Spec 041 (R122): platform definer functions only from the market repositories, intake worker and revocation module;
// platform tables only in migrations.
for (const p of platformCallsOutsideAllowed(sources.map((f) => ({ file: f.replace(root + '/', ''), source: readFileSync(f, 'utf8') })))) {
  errors.push(`平台表边界 ${p.file}:${p.line}：${p.kind === 'function' ? '平台函数只能在市场仓储、入库与撤回模块中调用' : '平台表只能出现在迁移中'} → ${p.text}`);
}

// 8b. Spec 044: the runner pin only on the server's system path (orchestration).
for (const p of runnerPinOutsideSystem(sources.map((f) => ({ file: f.replace(root + '/', ''), source: readFileSync(f, 'utf8') })))) {
  errors.push(`运行器固定 ${p.file}:${p.line}：data_runner_pin 只能由数据插件仓储与编排调用 → ${p.text}`);
}

// 9. Spec 041 AC5: the host side (server, runtime-host process and launcher) never unpacks an archive.
for (const p of archiveParsingOnHost(sources.map((f) => ({ file: f.replace(root + '/', ''), source: readFileSync(f, 'utf8') })))) {
  errors.push(`宿主侧不解包 ${p.file}:${p.line}：server 与 runtime-host 宿主代码不得使用归档解析函数 → ${p.text}`);
}

// 10. Spec 044 AC15: data evidence is constructed only in the workbench's evidence sources.
for (const p of mintOutsideEvidenceSource(sources.map((f) => ({ file: f.replace(root + '/', ''), source: readFileSync(f, 'utf8') })))) {
  errors.push(`数据证据 ${p.file}:${p.line}：mint( 只能出现在 apps/workbench/src/evidence/source.ts → ${p.text}`);
}

// 11. Spec 046 (security M1): the data runner's HTTP bridge and tunnel never connect or resolve; data-init only to fixed targets.
for (const f of HTTP_BRIDGE_FILES) {
  for (const p of existsSync(resolve(root, f)) ? httpBridgeProblems(f, read(f)) : [{ file: f, line: 0, rule: 'missing' }]) errors.push(`HTTP 桥静态检查 ${p.file}:${p.line}：${p.rule}（HTTP 桥与隧道只经隧道连接、不解析名称）`);
}
for (const p of dataInitProblems(DATA_INIT_FILE, read(DATA_INIT_FILE))) errors.push(`HTTP 桥静态检查 ${p.file}:${p.line}：${p.rule}（data-init 只连接字面量回环、隧道与中继路径）`);

for (const e of errors) console.error(e);
if (errors.length > 0) {
  console.error(`docs-gate: ${errors.length} 个问题`);
  process.exit(1);
}
console.log(`docs-gate: 通过（${docs.length} 个文档；${requirementDocs.length} 份需求文档与路线图可追溯；${adrFiles.length} 个 ADR；${migrations.length} 个迁移）`);
