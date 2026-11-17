// `pnpm plugin:new|try|pack` (spec 038 AC1): try applies the bus's rules in the bus's order and trims for the purpose.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.ts';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const KIT = join(ROOT, 'packages', 'mcp-kit');
mkdirSync(join(ROOT, '.tmp'), { recursive: true });
const SCRATCH = mkdtempSync(join(ROOT, '.tmp', 'plugin-cli-'));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

/** A synthetic plugin with its two dependencies linked the way `pnpm install` links a plugins/ member. */
function plugin(name: string, files: Record<string, string>): string {
  const dir = join(SCRATCH, name);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  mkdirSync(join(dir, 'node_modules', '@guling'), { recursive: true });
  symlinkSync(KIT, join(dir, 'node_modules', '@guling', 'mcp-kit'), 'dir');
  symlinkSync(realpathSync(join(KIT, 'node_modules', 'zod')), join(dir, 'node_modules', 'zod'), 'dir');
  return dir;
}

const LAB = plugin('p-lab', {
  'src/main.ts': `import { defineConnector } from '@guling/mcp-kit/plugin';
import { z } from 'zod';
export default defineConnector({
  name: 'p-lab',
  tools: [
    { name: 'summary', title: '摘要', description: '合成示例', kind: 'read', level: 'L2', fieldLevels: { status: 'L0', note: 'L2' }, inputSchema: { code: z.string() },
      handler: ({ code }: { code: string }) => ({ status: code === 'a' ? '正常' : '偏高', note: '建议复查（合成）' }) },
    { name: 'contact', title: '联系方式', description: '合成示例', kind: 'read', level: 'L0', inputSchema: {}, handler: () => ({ phone: '13812345678' }) },
    { name: 'plain', title: '文本', description: '合成示例', kind: 'read', level: 'L2', inputSchema: {}, handler: () => '纯文本结果' },
  ],
});
`,
});

const BAD = plugin('p-bad', {
  'src/main.ts': `import { defineConnector } from '@guling/mcp-kit/plugin';
import { readFileSync } from 'node:fs';
export default defineConnector({ name: 'p-bad', tools: [{ name: 'x', title: 'x', description: 'x', kind: 'read', level: 'L0', inputSchema: {}, handler: () => ({ n: typeof readFileSync }) }] });
`,
});

const WRITER = plugin('p-writer', {
  'src/main.ts': `import { defineConnector } from '@guling/mcp-kit/plugin';
export default defineConnector({ name: 'p-writer', tools: [{ name: 'save', title: '保存', description: '合成示例', kind: 'write', level: 'L0', inputSchema: {}, handler: () => ({ ok: true }) }] });
`,
});

async function tryJson(argv: string[]): Promise<{ code: number; result: { ok: boolean; stage: string; problems: string[]; output?: string } }> {
  const lines: string[] = [];
  const code = await runCli(['try', ...argv], (l) => lines.push(l), ROOT);
  return { code, result: JSON.parse(lines.join('\n')) };
}

describe('tools/plugin', () => {
  it('REQ-DP-008 plugin:try 按总线规则校验并裁剪结果', async () => {
    // Trimming by purpose: clinical sees L2 fields, research (L1) does not.
    const clinical = await tryJson([LAB, 'summary', '{"code":"a"}', '--purpose', 'clinical']);
    expect(clinical.code).toBe(0);
    expect(clinical.result).toMatchObject({ ok: true, stage: 'done' });
    expect(JSON.parse(clinical.result.output!)).toEqual({ status: '正常', note: '建议复查（合成）' });
    const research = await tryJson([LAB, 'summary', '{"code":"a"}', '--purpose', 'research']);
    expect(research.result.ok).toBe(true);
    const trimmed = JSON.parse(research.result.output!) as { status: string; note: string };
    expect(trimmed.status).toBe('正常');
    expect(trimmed.note).not.toContain('复查');
    // Unstructured text above the session level cannot be trimmed field by field.
    expect((await tryJson([LAB, 'plain', '{}', '--purpose', 'research'])).result).toMatchObject({ ok: false, stage: 'result', output: '结果无法按字段裁剪' });
    // Argument check: a handle-shaped value never reaches the plugin.
    expect((await tryJson([LAB, 'summary', '{"code":"h_abcdefghijklmnopqrst"}'])).result).toMatchObject({ ok: false, stage: 'args', problems: ['plugin-args-handle'], output: '插件参数不能包含句柄' });
    // Result check: identifier rules block the whole result (rule name only).
    const leak = await tryJson([LAB, 'contact', '{}']);
    expect(leak.code).toBe(1);
    expect(leak.result).toMatchObject({ ok: false, stage: 'result', problems: ['手机号'], output: '插件返回了不允许的内容，已拦截' });
    expect(JSON.stringify(leak.result)).not.toContain('13812345678');
    // zod validation in the child: bad arguments are a fixed failure.
    expect((await tryJson([LAB, 'summary', '{"code":1}'])).result).toMatchObject({ ok: false, stage: 'call', problems: ['invalid-args'] });
    // Bundle rules: a disallowed import stops before any call; plugin rules: a write tool is not taken.
    const bad = await tryJson([BAD, 'x', '{}']);
    expect(bad.result.stage).toBe('bundle');
    expect(bad.result.problems.join('\n')).toMatch(/src\/main\.ts:2: import: .*node:fs/);
    expect((await tryJson([WRITER, 'save', '{}'])).result).toMatchObject({ ok: false, stage: 'intake', problems: ['save: tool-not-read-only'] });
    expect((await tryJson([LAB, 'missing', '{}'])).result).toMatchObject({ ok: false, stage: 'intake' });
  }, 300_000);

  it('the command line runs as `node tools/plugin/src/cli.ts` on the example plugin', () => {
    const r = spawnSync(process.execPath, [join(ROOT, 'tools/plugin/src/cli.ts'), 'try', 'packages/mcp-kit/examples/plugin-bmi', 'bmi_category', '{"heightCm":170,"weightKg":65}'], { cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(JSON.parse(JSON.parse(r.stdout).output)).toEqual({ bmi: 22.5, category: '正常' });
  }, 120_000);

  it('plugin:new names plugins p-<slug> under plugins/; pack refuses failing checks', async () => {
    const ws = join(SCRATCH, 'ws');
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, 'pnpm-workspace.yaml'), 'packages:\n  - plugins/*\n');
    const lines: string[] = [];
    expect(await runCli(['new', 'demo'], (l) => lines.push(l), ws)).toBe(0);
    expect(existsSync(join(ws, 'plugins', 'p-demo', 'src', 'main.ts'))).toBe(true);
    expect(readFileSync(join(ws, 'plugins', 'p-demo', 'src', 'main.ts'), 'utf8')).toContain("name: 'p-demo'");
    expect(await runCli(['new', 'demo'], (l) => lines.push(l), ws)).toBe(1);
    expect(await runCli(['new', 'Bad_Name'], (l) => lines.push(l), ws)).toBe(1);
    const out: string[] = [];
    expect(await runCli(['pack', BAD, '--out', SCRATCH], (l) => out.push(l), ROOT)).toBe(1);
    expect(out.join('\n')).toMatch(/打包失败：检查未通过/);
    expect(await runCli(['bogus'], () => undefined, ROOT)).toBe(2);
  }, 120_000);
});
