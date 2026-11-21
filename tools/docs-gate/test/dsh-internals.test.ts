import { describe, expect, it } from 'vitest';
import { authoringSystemCallsOutsideAllowed, dialectTermsOutsideDialects, dshPluginCommandOutsideDialects } from '../src/dsh-internals.ts';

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

describe('REQ-PLG-005 方言专属词与创作系统函数（规格 043 T004，内核审查 M5）', () => {
  it('REQ-PLG-005 插件管理工具名、Creator skill 与注册表变量只在方言中', () => {
    const problems = dialectTermsOutsideDialects([
      { file: 'packages/kernel-dsh/src/dialects/v0_2_2.ts', source: "const t = 'plugin_manager'; const k = { customSkillDirs: [] }; const e = 'pnpm_config_registry';" },
      { file: 'apps/runtime-host/test/x.test.ts', source: "call('plugin_manager', { action: 'install_bundle' });" },
      { file: 'packages/core/src/kernel-permissions.ts', source: "if (tool === 'plugin_manager') reject();" },
      { file: 'apps/runtime-host/sandbox/pack-draft.ts', source: 'const env = process.env.npm_config_registry;' },
      { file: 'apps/server/src/a.ts', source: "const skills = ['agent-experience'];" },
      { file: 'apps/server/src/b.ts', source: '// plugin_manager is a dialect term (comment only)' },
    ]);
    expect(problems.map((p) => p.file)).toEqual(['packages/core/src/kernel-permissions.ts', 'apps/runtime-host/sandbox/pack-draft.ts', 'apps/server/src/a.ts']);
  });

  it('REQ-PLG-005 authoring_system_* 只在创作服务、其仓储与迁移中', () => {
    const problems = authoringSystemCallsOutsideAllowed([
      { file: 'packages/core/src/authoring/authoring-service.ts', source: "// authoring_system_drafts via the repository" },
      { file: 'packages/db/src/authoring.ts', source: "tx.query('select * from authoring_system_drafts($1)')" },
      { file: 'packages/db/migrations/0027_plugin_authoring.sql', source: 'create function authoring_system_cleanup()' },
      { file: 'apps/server/src/handlers/authoring.ts', source: "db.query('select authoring_system_cleanup($1)')" },
    ]);
    expect(problems.map((p) => p.file)).toEqual(['apps/server/src/handlers/authoring.ts']);
  });
});

describe('REQ-DP-009 MCP 客户端行的包名只在方言中（规格 044）', () => {
  it('REQ-DP-009 MCP 客户端行的包名只写在方言中', () => {
    const found = dialectTermsOutsideDialects([
      { file: 'packages/kernel-dsh/src/dialects/v0_2_2.ts', source: "clientPackage: '@x/dsh-mcp-client'," },
      { file: 'packages/core/src/data-plugins/mounts.ts', source: "if (row.name === '@x/dsh-mcp-client') {}" },
      { file: 'apps/runtime-host/sandbox/intake.ts', source: 'if (/dsh-mcp-client/.test(patchText)) kinds.add(1);' },
    ]);
    expect(found.map((p) => p.file)).toEqual(['packages/core/src/data-plugins/mounts.ts']);
  });
});

describe('REQ-DP-009 内核的 HTTP 传输拼写只在方言中（规格 046）', () => {
  it('REQ-DP-009 streamable-http 拼写只写在方言中', () => {
    const found = dialectTermsOutsideDialects([
      { file: 'packages/kernel-dsh/src/dialects/v0_2_2.ts', source: "transports: { stdio: 'stdio', 'streamable-http': 'http' }," },
      { file: 'packages/core/src/data-plugins/declaration.ts', source: "if (t === 'streamable-http') ok();" },
      { file: 'apps/plugin-runner/src/data/http-bridge.ts', source: '// streamable-http is the kernel spelling (comment only)' },
    ]);
    expect(found.map((p) => p.file)).toEqual(['packages/core/src/data-plugins/declaration.ts']);
  });
});

describe('REQ-PLG-005 每个版本的 Creator skill 名只在方言中（规格 047 AC10）', () => {
  it('REQ-PLG-005 dsh-doc 只写在方言中', () => {
    const found = dialectTermsOutsideDialects([
      { file: 'packages/kernel-dsh/src/dialects/v0_2_2_rc2.ts', source: "creatorSkills: ['dsh-doc']," },
      { file: 'apps/runtime-host/image/check.ts', source: "if (list.includes('dsh-doc')) ok();" },
      { file: 'packages/core/src/authoring/x.ts', source: '// dsh-doc is a dialect term (comment only)' },
    ]);
    expect(found.map((p) => p.file)).toEqual(['apps/runtime-host/image/check.ts']);
  });
});

describe('REQ-KER-006 内核包名只在方言中（规格 050 AC9）', () => {
  it('REQ-KER-006 内核包名只能写在方言中', () => {
    const names = ['dsh-skill-filesystem', 'dsh-tool-bash', 'dsh-tool-web', 'dsh-mcp-manager', 'dsh-agent-preset'];
    const found = dialectTermsOutsideDialects([
      ...names.map((n) => ({ file: 'packages/kernel-dsh/src/dialects/v0_2_2.ts', source: `allowed: ['@deepseek-ai/${n}'],` })),
      { file: 'packages/kernel-dsh/src/testing.ts', source: "fromDsh.resolve('@deepseek-ai/dsh-agent-preset/package.json')" },
      { file: 'packages/core/test/x.test.ts', source: "pkg: '@deepseek-ai/dsh-tool-bash'" },
      ...names.map((n) => ({ file: `packages/core/src/market/${n}.ts`, source: `if (name === '@deepseek-ai/${n}') deny();` })),
      { file: 'apps/server/src/y.ts', source: '// dsh-tool-web is a kernel package (comment only)' },
    ]);
    expect(found.map((p) => p.file)).toEqual(names.map((n) => `packages/core/src/market/${n}.ts`));
  });
});
