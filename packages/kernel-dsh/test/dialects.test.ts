// Spec 040 AC1 / AC2 / AC10: the dialects' personal capability set (ADR-0045 table), preparation layout, permission tools
// and the composition-dependent launch plan.
import { describe, expect, it } from 'vitest';
import { KernelProfile } from '@guling/kernel-port';
import { compilePatches, DIALECTS, DshAdapter } from '../src/index.ts';

const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw/v1', apiKeyEnv: 'K', models: [{ id: 'orch' }], defaultModel: 'orch' } });
const ADR_0045_PERSONAL = ['tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search', 'tool-working-directory', 'tool-workflow', 'workflow-ptc', 'ptc-runtime', 'skill-filesystem', 'tool-skill', 'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-goal'];
const LOCAL_TOOLS = ['tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search', 'tool-working-directory', 'tool-workflow', 'workflow-ptc', 'ptc-runtime'];
const STAY_DISABLED = ['tool-web', 'web', 'web-search-deepseek', 'web-deepseek-api', 'web-fetch-http', 'llm-deepseek', 'llm-deepseek-account', 'deepseek-account', 'session-log-deepseek', 'plugin-package-inventory-deepseek', 'tool-plugin-manager'];

describe.each(DIALECTS.map((d) => [d.id, d] as const))('%s 个人能力集', (_id, dialect) => {
  const version = dialect.versionRange[0]!;
  it('REQ-KER-010 能力表声明个人组合、profile 准备、逐项只读与权限转交', () => {
    expect(dialect.capabilities).toMatchObject({ personalComposition: true, profilePreparation: 'dsh-plugin-cli', externalProfileDir: 'per-entry', permissionForwarding: true, externalPermissionRequests: true });
    const a = new DshAdapter({ version });
    expect(a.permissionTools.pluginManager).toEqual(['plugin_manager']);
    // Spec 043: the install-target parser exists exactly when the authoring capability does.
    expect(typeof a.permissionTools.parseInstallTarget === 'function').toBe(dialect.capabilities.authoringComposition);
    expect(a.profilePreparation).toBeDefined();
  });

  it('REQ-KER-010 个人行、本地工具行与保持禁用行与 ADR-0045 能力表一致，且覆盖安全层的全部禁用行', () => {
    const extra = dialect.id === 'dsh-0.2.2-rc.2' ? ['agent-team', 'tool-agent-team'] : [];
    expect([...dialect.personalRows].toSorted()).toEqual([...ADR_0045_PERSONAL, ...extra].toSorted());
    expect([...dialect.localToolRows].toSorted()).toEqual([...LOCAL_TOOLS].toSorted());
    expect([...dialect.personalDisabledRows].toSorted()).toEqual([...STAY_DISABLED].toSorted());
    const covered = new Set([...dialect.personalRows, ...dialect.personalDisabledRows]);
    expect(dialect.disabledRows.filter((r) => !covered.has(r))).toEqual([]);
    expect(dialect.personalRows.filter((r) => dialect.personalDisabledRows.includes(r))).toEqual([]);
    expect(dialect.personalStateDirs).toEqual(['dsh-home', 'home', 'agents-home']);
  });

  it('REQ-KER-010 个人层是最后一层；关闭本地工具恰好再禁用 9 行；成员停用行写为禁用', () => {
    const personal = compilePatches(dialect, profile, { policy: 'personal', memberDisabledRows: [] });
    expect(personal.map((p) => p.name)).toEqual(['patches/00-provider.json', 'patches/01-personal.json']);
    // eslint-disable-next-line unicorn/consistent-function-scoping -- local helper of this case
    const entries = (c: string) => JSON.parse(c) as { id: string; disabled?: boolean; config?: unknown }[];
    const p = entries(personal[1]!.content);
    expect(p.filter((e) => e.disabled === false).map((e) => e.id).toSorted()).toEqual([...dialect.personalRows].toSorted());
    expect(p.filter((e) => e.disabled === true).map((e) => e.id).toSorted()).toEqual([...dialect.personalDisabledRows].toSorted());
    const security = entries(compilePatches(dialect, profile)[1]!.content);
    expect(p.find((e) => e.id === 'agent-instructions')).toEqual(security.find((e) => e.id === 'agent-instructions'));
    const off = entries(compilePatches(dialect, profile, { policy: 'personal-no-local-tools', memberDisabledRows: ['x-row'] })[1]!.content);
    const disabledNow = off.filter((e) => e.disabled === true).map((e) => e.id);
    expect(disabledNow.filter((id) => !dialect.personalDisabledRows.includes(id)).toSorted()).toEqual([...LOCAL_TOOLS, 'x-row'].toSorted());
    expect(compilePatches(dialect, profile, { policy: 'baseline', memberDisabledRows: [] })).toEqual(compilePatches(dialect, profile));
  });

  it('REQ-KER-010 个人组合的计划保留 HOME、DSH_AGENTS_HOME 与 DSH_HOME；基线只保留 DSH_HOME', () => {
    const a = new DshAdapter({ version });
    expect(a.plan({ instanceId: 'i-abc', profile, composition: { policy: 'personal', memberDisabledRows: [] } }).stateDirs).toEqual(['dsh-home', 'home', 'agents-home']);
    expect(a.plan({ instanceId: 'i-abc', profile }).stateDirs).toEqual(['dsh-home']);
  });

  it('REQ-KER-011 准备命令的固定形状、bootstrap、布局与 skill 根', () => {
    const prep = new DshAdapter({ version }).profilePreparation!;
    expect(prep.addCommand({ name: '@guling-fixture/host-tool', version: '1.0.0' }, 'http://127.0.0.1:18082/')).toEqual({ entry: dialect.launch.imageBinPath, args: ['plugin', '--profile', 'acp', 'add', '@guling-fixture/host-tool@1.0.0', '--registry=http://127.0.0.1:18082/', '--ignore-scripts'] });
    expect(() => prep.addCommand({ name: 'x', version: '1.0.0' }, 'https://registry.npmjs.org/')).toThrow();
    expect(() => prep.addCommand({ name: 'file:../x', version: '1.0.0' }, 'http://127.0.0.1:18082/')).toThrow();
    expect(prep.bootstrapCommand()).toEqual({ entry: dialect.launch.imageBinPath, args: ['--profile', 'acp', '--dump-config'] });
    expect(prep.verifyCommand(['/inst/profile/a.json'])).toEqual({ entry: dialect.launch.imageBinPath, args: ['--profile', 'acp', '--patch', '/inst/profile/a.json', '--dump-config'] });
    expect(prep.layout.profileDir).toBe('profiles/acp');
    expect(prep.layout.readOnlyEntries.map((e) => e.name)).toEqual(['package.json', 'cordis.patch.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'node_modules']);
    expect(prep.layout.emptyProfileEntries).toEqual(['package.json', 'cordis.patch.yml', 'pnpm-workspace.yaml']);
    expect(prep.layout.homePatch).toBe('cordis.patch.yml');
    expect(prep.skillRoots).toEqual({ dshHome: 'skills', agentsHome: 'skills' });
    for (const policy of ['baseline', 'personal', 'personal-no-local-tools'] as const) expect(prep.baseRows(policy).length).toBeGreaterThan(90);
    const diff = (a: string, b: string) => prep.baseRows(a as 'personal').filter((r, i) => r.enabled !== prep.baseRows(b as 'personal')[i]!.enabled).map((r) => r.id);
    expect(diff('personal', 'personal-no-local-tools').toSorted()).toEqual([...LOCAL_TOOLS].toSorted());
  });

  it('NFR-SEC-010 批准构建命令只许可所列的 名@版本（规格 041 T001 E2）', () => {
    const prep = new DshAdapter({ version }).profilePreparation!;
    expect(prep.buildCommand([{ name: 'zeta', version: '2.0.0' }, { name: '@acme/native', version: '1.0.0' }])).toEqual({
      entry: '/usr/local/bin/pnpm',
      args: ['rebuild', '@acme/native', 'zeta', '--config.allowBuilds={"@acme/native@1.0.0":true,"zeta@2.0.0":true}'],
    });
    expect(() => prep.buildCommand([])).toThrow();
    expect(() => prep.buildCommand([{ name: 'file:../x', version: '1.0.0' }])).toThrow();
    expect(() => prep.buildCommand([{ name: 'x', version: '1.0.0 || *' }])).toThrow();
    expect(() => prep.buildCommand(Array.from({ length: 33 }, (_, i) => ({ name: `p${i}`, version: '1.0.0' })))).toThrow();
    expect(prep.engineIncompatible('dsh: installation rejected: Plugin @x/y@1.0.0 is incompatible with dsh 0.2.2-rc.1: requirements {"engines.dsh":">=99.0.0"}. Running it')).toBe(true);
    expect(prep.engineIncompatible('ERR_PNPM_FETCH_404')).toBe(false);
  });
});

describe('规格 047 rc.2 的内置工具名', () => {
  it('REQ-KER-006 rc.2 的内置工具名为 rc.2 自己实测的常量', () => {
    // Spec 047 T002 E5 (rc.2, no plugins): `wait_agent` added, `interrupt_agent` no longer offered by default; the four
    // Team task-board tools are absent — Team mode cannot be enabled over ACP (E5 failure branch, kernel-surface #24).
    const rc1 = DIALECTS.find((d) => d.versionRange[0] === '0.2.2-rc.1')!.tools.builtinNames;
    const rc2 = DIALECTS.find((d) => d.versionRange[0] === '0.2.2-rc.2')!.tools.builtinNames;
    const noLocal = ['create_goal', 'get_goal', 'list_agents', 'send_message', 'skill', 'subagent', 'subagent_fork', 'todo_write', 'update_goal', 'wait_agent'];
    const local = ['bash', 'edit', 'glob', 'grep', 'job_kill', 'job_list', 'job_output', 'pwsh', 'read', 'read_image', 'workflow', 'working_directory', 'write'];
    expect([...rc2.baseline]).toEqual(['todo_write']);
    expect([...rc2['personal-no-local-tools']].toSorted()).toEqual(noLocal);
    expect([...rc2.personal].toSorted()).toEqual([...noLocal, ...local].toSorted());
    expect([...(rc2.authoring ?? [])].toSorted()).toEqual([...noLocal, ...local, 'plugin_manager'].toSorted());
    // Measured, not inherited: rc.2 differs from rc.1 exactly by these two names.
    expect([...rc1.personal].filter((n) => !rc2.personal.includes(n))).toEqual(['interrupt_agent']);
    expect([...rc2.personal].filter((n) => !rc1.personal.includes(n))).toEqual(['wait_agent']);
    const a = new DshAdapter({ version: '0.2.2-rc.2' });
    for (const t of ['team_task_create', 'team_task_get', 'team_task_list', 'team_task_update']) {
      expect([...rc2.personal, ...(rc2.authoring ?? [])]).not.toContain(t);
      expect(a.toolOrigin(t, 'personal')).toEqual({ kind: 'other' });
    }
    expect(a.toolOrigin('wait_agent', 'personal')).toEqual({ kind: 'builtin' });
  });
});
