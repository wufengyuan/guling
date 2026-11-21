#!/usr/bin/env node
// pnpm kernel:check <version> [--dialect <id>] — DSH upgrade check (REQ-KER-007, ADR-0004).
// 1. installs the candidate into .data/kernel-check/<version>  2. verifies `dsh --version`
// 3. diffs the composed profile against the production version  4. runs the DSH contract suite on the candidate
// 5. writes docs/07-operations/kernel-check/<version>.md with a conclusion.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { DIALECTS, compilePatches, dialectFor } from '@guling/kernel-dsh';
import { KernelProfile } from '@guling/kernel-port';
import { composedRows, diffRows } from './rows.ts';

const root = resolve(import.meta.dirname, '../../..');
const args = process.argv.slice(2);
const version = args.find((a) => !a.startsWith('--'));
if (version === undefined || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version)) {
  console.error('用法：pnpm kernel:check <DSH 版本> [--dialect <方言 id>]');
  process.exit(2);
}
const forcedDialect = args.includes('--dialect') ? args[args.indexOf('--dialect') + 1] : undefined;
const matrix = JSON.parse(readFileSync(join(root, 'packages/kernel-dsh/support-matrix.json'), 'utf8')) as { production: string };

// 1. install candidate
const workDir = join(root, '.data/kernel-check', version);
mkdirSync(workDir, { recursive: true });
writeFileSync(join(workDir, 'package.json'), JSON.stringify({ name: `kernel-check-${version}`, private: true, dependencies: { '@deepseek-ai/dsh': version } }, null, 2));
// Spec 047 (L6): the candidate's own runtime directory when it has one, else the production version's.
const candidateWorkspace = join(root, `runtime/dsh-${version}/pnpm-workspace.yaml`);
writeFileSync(join(workDir, 'pnpm-workspace.yaml'), readFileSync(existsSync(candidateWorkspace) ? candidateWorkspace : join(root, `runtime/dsh-${matrix.production}/pnpm-workspace.yaml`), 'utf8'));
console.log(`安装候选 DSH ${version} …`);
// The candidate dir has its own pnpm-workspace.yaml (allowBuilds), so it is its own workspace root.
const install = spawnSync('pnpm', ['install'], { cwd: workDir, encoding: 'utf8' });
if (install.status !== 0) {
  console.error(install.stdout.slice(-2000), install.stderr.slice(-2000));
  process.exit(1);
}
const candidateBin = join(workDir, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
const productionBin = createRequire(join(root, 'packages/kernel-dsh/package.json')).resolve('@deepseek-ai/dsh/lib/bin.js');

// 2. version
const reported = execFileSync(process.execPath, [candidateBin, '--version']).toString().trim();

// 3. dialect + composition diff
const existing = dialectFor(version);
const dialect = forcedDialect !== undefined ? DIALECTS.find((d) => d.id === forcedDialect) : (existing ?? DIALECTS[0]);
if (dialect === undefined) {
  console.error(`未知方言 ${forcedDialect}`);
  process.exit(2);
}
const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://127.0.0.1:9/v1', apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'm' }], defaultModel: 'm' } });
const patches = compilePatches(dialect, profile);
const prodRows = composedRows(productionBin, patches, join(workDir, 'dump-prod'), dialectFor(matrix.production) ?? dialect);
const candRows = composedRows(candidateBin, patches, join(workDir, 'dump-cand'), dialect);
const diff = diffRows(prodRows, candRows, dialect.disabledRows);

// 4. contract suite on the candidate
console.log(`在候选版本上运行契约套件（方言 ${dialect.id}）…`);
const jsonOut = join(workDir, 'contract.json');
const contract = spawnSync('pnpm', ['exec', 'vitest', 'run', '--project', 'contract', 'packages/kernel-dsh', '--reporter=json', `--outputFile=${jsonOut}`], {
  cwd: root,
  encoding: 'utf8',
  env: { ...process.env, KERNEL_CHECK_VERSION: version, KERNEL_CHECK_BIN: candidateBin, ...(existing ? {} : { KERNEL_CHECK_DIALECT: dialect.id }) },
});
const results = existsSync(jsonOut)
  ? (JSON.parse(readFileSync(jsonOut, 'utf8')) as { testResults: { assertionResults: { fullName: string; status: string; failureMessages: string[] }[] }[] })
  : { testResults: [] };
const cases = results.testResults.flatMap((t) => t.assertionResults);
const failed = cases.filter((c) => c.status !== 'passed');
// Spec 043 (kernel review): the authoring composition is offered only when the dialect declares it and its own contract
// cases (row list, Creator skills, plugin_manager actions and input, registry variable) ran and passed on the candidate.
const authoringCases = cases.filter((c) => /创作组合|plugin_manager/.test(c.fullName));
const authoringLine = dialect.capabilities.authoringComposition
  ? `- 创作组合（规格 043）：方言声明支持；创作契约 ${authoringCases.filter((c) => c.status === 'passed').length}/${authoringCases.length} 通过${authoringCases.length === 0 || authoringCases.some((c) => c.status !== 'passed') ? '（**不满足，须先修方言或把 authoringComposition 改为 false**）' : ''}`
  : '- 创作组合（规格 043）：方言未声明（`authoringComposition` 为假，不提供创作）；支持前须实测 E1–E4 并补方言的 `authoring` 段';

// 5. report
const securityGap = diff.missingDisabledRows.length > 0;
// New rows are handled when the dialect disables them or lists them as reviewed-and-allowed.
const unhandledRows = diff.addedRows.filter((r) => !dialect.disabledRows.includes(r) && !dialect.reviewedRows.includes(r));
const l0 = reported === version && failed.length === 0 && cases.length > 0 && !securityGap && unhandledRows.length === 0;
const conclusion = l0
  ? existing
    ? `**已在支持范围内**：方言 \`${dialect.id}\` 已列出 ${version}，全部检查通过。`
    : `**可直接升级（L0）**：在方言 \`${dialect.id}\` 的 \`versionRange\` 中加入 \`${version}\`，新增运行时镜像 \`runtime/dsh-${version}\`，更新支持矩阵。业务代码无需改动。`
  : `**需在方言补差异（L1 或以上）**：复制方言 \`${dialect.id}\` 为新方言，只修改下列差异涉及的字段；不得修改 packages/core 与 apps/*。`;
const lines = [
  `# DSH 升级检查：${version}`,
  '',
  `- 日期：${new Date().toISOString().slice(0, 10)}`,
  `- 生产版本：${matrix.production}`,
  `- 候选版本自报：\`${reported}\`${reported === version ? '' : '（与请求版本不符）'}`,
  `- 使用方言：\`${dialect.id}\`${existing ? '' : '（探测：该版本尚未登记）'}`,
  `- 契约与安全基线：${cases.length - failed.length}/${cases.length} 通过`,
  authoringLine,
  '',
  '## 结论',
  '',
  conclusion,
  '',
  '## 组合差异（同一套 patch，生产版本 vs 候选版本）',
  '',
  `- 新增插件行：${diff.addedRows.length === 0 ? '无' : diff.addedRows.map((r) => `\`${r}\`${unhandledRows.includes(r) ? '（未处理）' : '（方言已处理）'}`).join('、')}`,
  `- 移除插件行：${diff.removedRows.length === 0 ? '无' : diff.removedRows.map((r) => `\`${r}\``).join('、')}`,
  `- 安全层要求禁用、但候选版本中不存在的行：${securityGap ? diff.missingDisabledRows.map((r) => `\`${r}\``).join('、') + '（**行可能改名，安全缺口**）' : '无'}`,
  `- 新增行需要人工确认是否引入新的模型可见工具；契约用例"模型可见工具白名单"会自动拦截。`,
  '',
  '## 失败用例',
  '',
  failed.length === 0 ? '无' : failed.map((f) => `- ${f.fullName}\n\n  \`\`\`\n  ${(f.failureMessages[0] ?? '').split('\n').slice(0, 6).join('\n  ')}\n  \`\`\``).join('\n'),
  '',
  `契约运行退出码：${contract.status}`,
];
const reportDir = join(root, 'docs/07-operations/kernel-check');
mkdirSync(reportDir, { recursive: true });
const reportPath = join(reportDir, `${version}.md`);
writeFileSync(reportPath, lines.join('\n') + '\n');
console.log(lines.slice(0, 11).join('\n'));
console.log(`\n报告：${reportPath.replace(root + '/', '')}`);
process.exit(l0 ? 0 : 1);
