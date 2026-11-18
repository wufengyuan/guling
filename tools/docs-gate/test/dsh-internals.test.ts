import { describe, expect, it } from 'vitest';
import { dshPluginCommandOutsideDialects } from '../src/dsh-internals.ts';

describe('REQ-KER-011 dsh plugin 命令片段只在方言中（规格 040 T019）', () => {
  it('REQ-KER-011 方言与测试文件中允许出现命令片段', () => {
    expect(
      dshPluginCommandOutsideDialects([
        { file: 'packages/kernel-dsh/src/dialects/v0_2_2.ts', source: "const add = ['plugin', '--profile', 'acp', 'add'];" },
        { file: 'apps/runtime-host/test/x.test.ts', source: "run(['dsh', 'plugin', '--profile', 'acp']);" },
      ]),
    ).toEqual([]);
  });

  it('REQ-KER-011 dsh plugin 命令片段只在方言中', () => {
    const problems = dshPluginCommandOutsideDialects([
      { file: 'apps/runtime-host/src/sandbox/prep-runner.ts', source: "const argv = ['plugin', '--profile', 'acp', 'add', spec];" },
      { file: 'packages/core/src/x.ts', source: 'const cmd = `dsh plugin add ${p}`;' },
      { file: 'apps/server/src/y.ts', source: "spawn('dsh', ['--profile', 'acp', '--dump-config']);" },
    ]);
    expect(problems.map((p) => p.file)).toEqual(['apps/runtime-host/src/sandbox/prep-runner.ts', 'packages/core/src/x.ts', 'apps/server/src/y.ts']);
  });

  it('REQ-KER-011 注释中的命令片段不算', () => {
    expect(dshPluginCommandOutsideDialects([{ file: 'apps/a/src/a.ts', source: "// runs 'dsh plugin add' inside the sandbox\n * '--dump-config'" }])).toEqual([]);
  });

  it('NFR-SEC-010 构建命令片段只出现在方言中（规格 041 T005）', () => {
    const problems = dshPluginCommandOutsideDialects([
      { file: 'apps/runtime-host/src/launcher/launcher.ts', source: "const a = ['rebuild', name, '--config.dangerously-allow-all-builds=true'];" },
      { file: 'apps/runtime-host/src/launcher/b.ts', source: 'const a = `--config.allowBuilds=${json}`;' },
      { file: 'packages/core/src/c.ts', source: "const rc = { 'allowBuilds': {} };" },
      { file: 'packages/core/src/d.ts', source: 'const rc = { onlyBuiltDependencies: [] };' },
      { file: 'packages/kernel-dsh/src/dialects/v0_2_2.ts', source: 'const a = `--config.allowBuilds=${json}`;' },
      { file: 'packages/core/src/e.ts', source: "const env = { PNPM_CONFIG_ALLOW_BUILDS: '{}' };" },
      { file: 'packages/core/src/f.ts', source: 'const rc = { dangerouslyAllowAllBuilds: true };' },
      { file: 'packages/core/src/g.ts', source: "const a = ['--allow-build=x'];" },
      { file: 'packages/core/src/h.ts', source: "const rc = { 'allow-builds': {} };" },
    ]);
    expect(problems.map((p) => p.file)).toEqual(['apps/runtime-host/src/launcher/launcher.ts', 'apps/runtime-host/src/launcher/b.ts', 'packages/core/src/c.ts', 'packages/core/src/d.ts', 'packages/core/src/e.ts', 'packages/core/src/f.ts', 'packages/core/src/g.ts', 'packages/core/src/h.ts']);
  });
});
