#!/usr/bin/env node
// PreToolUse hook: blocks edits that break Guling's hard rules. Exit code 2 = block, message on stderr.
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';

interface HookInput {
  tool_input?: { file_path?: string; content?: string; new_string?: string; edits?: { new_string?: string }[] };
}

const input = JSON.parse(readFileSync(0, 'utf8')) as HookInput;
const projectDir = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const filePath = input.tool_input?.file_path;
if (!filePath) process.exit(0);
const rel = relative(projectDir, filePath);
if (rel.startsWith('..')) process.exit(0);

const generated = ['packages/contracts/src/generated/', 'docs/05-database/generated/'];
if (generated.some((prefix) => rel.startsWith(prefix))) {
  console.error(`古灵规则：${rel} 是生成物，禁止手改。接口改 docs/04-api/*.yaml 后运行 pnpm gen:contracts；表结构改迁移后运行 pnpm db:docs。`);
  process.exit(2);
}

const text = [input.tool_input?.content, input.tool_input?.new_string, ...(input.tool_input?.edits ?? []).map((e) => e.new_string)]
  .filter(Boolean)
  .join('\n');
const isCode = /\.(ts|tsx|js|mjs|cjs)$/.test(rel);
const kernelAllowed = /^(packages\/kernel-dsh|experiments|runtime)\//.test(rel);
if (isCode && !kernelAllowed && /from\s+['"]@deepseek-ai\/|import\(\s*['"]@deepseek-ai\//.test(text)) {
  console.error(`古灵规则（内核隔离）：只有 packages/kernel-dsh 可以引用 @deepseek-ai/*。${rel} 请改用 @guling/kernel-port 的类型与能力表。`);
  process.exit(2);
}
process.exit(0);
