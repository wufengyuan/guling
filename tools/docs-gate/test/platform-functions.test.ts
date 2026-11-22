import { describe, expect, it } from 'vitest';
import { platformCallsOutsideAllowed } from '../src/platform-functions.ts';

describe('REQ-PLG-002 平台函数调用点（规格 041 AC1，R122）', () => {
  it('REQ-PLG-002 平台函数只在平台市场仓储、入库与撤回模块中调用', () => {
    const ok = platformCallsOutsideAllowed([
      { file: 'packages/db/src/market.ts', source: "await tx.query('select * from platform_market_versions($1, $2)', [actor, null]);" },
      { file: 'packages/core/src/market/revocation.ts', source: "const rows = await q('select * from instances_with_archive($1, $2)');" },
      { file: 'packages/db/migrations/0025_plugin_market.sql', source: 'create table platform_plugin_versions (' },
      { file: 'packages/db/test/market.isolation.test.ts', source: "select * from platform_market_decide($1)" },
      { file: 'apps/server/src/x.ts', source: '// calls platform_market_decide( only through the repository' },
      { file: 'apps/server/src/y.ts', source: "await tx.query('select 1 from tenant_revoked_archives where tenant_id = $1');" },
    ]);
    expect(ok).toEqual([]);
    const bad = platformCallsOutsideAllowed([
      { file: 'apps/server/src/handlers/market.ts', source: "await db.query('select * from platform_market_versions($1, null)', [id]);" },
      { file: 'packages/core/src/market/market-service.ts', source: "q('select * from market_fallback_assignment($1, $2)')" },
      { file: 'apps/server/src/z.ts', source: "await tx.query('select * from platform_plugin_versions');" },
      { file: 'packages/db/src/sessions.ts', source: "tx.query('select * from instances_with_archive($1, null)')" },
    ]);
    expect(bad.map((p) => [p.file, p.kind])).toEqual([['apps/server/src/handlers/market.ts', 'function'], ['packages/core/src/market/market-service.ts', 'function'], ['apps/server/src/z.ts', 'table'], ['packages/db/src/sessions.ts', 'function']]);
  });
});

describe('宿主侧不解包（规格 041 AC5）', () => {
  it('REQ-PLG-004 入库沙箱没有网络且宿主侧不解包', async () => {
    const { archiveParsingOnHost } = await import('../src/platform-functions.ts');
    const found = archiveParsingOnHost([
      { file: 'apps/server/src/x.ts', source: "import { untar } from '@guling/core';" },
      { file: 'apps/runtime-host/src/launcher/y.ts', source: 'const doc = readArchive(bytes);' },
      { file: 'apps/runtime-host/src/z.ts', source: '// packageJsonOf is not used here' },
      { file: 'apps/runtime-host/sandbox/intake.ts', source: 'const pj = packageJsonOf(tgz);' },
      { file: 'tools/plugin-archive/src/pack.ts', source: "import { untar } from '@guling/core';" },
    ]);
    expect(found.map((p) => p.file)).toEqual(['apps/server/src/x.ts', 'apps/runtime-host/src/launcher/y.ts']);
    // The network side of this test name is the image check (four intake sandboxes, no network) and the launcher unit test.
  });
});

describe('数据插件的平台函数与运行器不解包（规格 044 T006 / T007）', () => {
  it('REQ-DP-009 平台允许清单与运行器固定只经数据插件仓储调用，平台表只在迁移中出现', async () => {
    const gate = await import('../src/platform-functions.ts');
    const bad = gate.platformCallsOutsideAllowed([
      { file: 'packages/db/src/data-plugins.ts', source: "tx.query('select * from platform_data_allowlist_put($1, $2, $3, $4, $5, $6)')" },
      { file: 'apps/server/src/routes/data-plugins.ts', source: "db.query('select data_runner_pin($1, $2)')" },
      { file: 'packages/core/src/data-plugins/x.ts', source: "const t = 'select * from platform_data_allowlist';" },
    ]);
    expect(bad.map((p) => [p.file, p.kind])).toEqual([['apps/server/src/routes/data-plugins.ts', 'function'], ['packages/core/src/data-plugins/x.ts', 'table']]);
  });

  it('REQ-DP-009 运行器固定只在 server 的系统路径中记录（复审低项）', async () => {
    const gate = await import('../src/platform-functions.ts');
    const found = gate.runnerPinOutsideSystem([
      { file: 'packages/db/src/data-plugins.ts', source: "await this.db.withPlatform((tx) => tx.query('select data_runner_pin($1, $2) as t', [r, t]));" },
      { file: 'packages/db/src/market.ts', source: "tx.query('select data_runner_pin($1, $2)')" },
      { file: 'packages/core/src/data-plugins/service.ts', source: 'const recorded = await this.d.repo.runnerPin(runner.runnerId, state.tenantId);' },
      { file: 'apps/server/src/handlers/data-plugins.ts', source: 'await repo.runnerPin(id, tenant);' },
    ]);
    expect(found.map((p) => p.file)).toEqual(['packages/db/src/market.ts', 'apps/server/src/handlers/data-plugins.ts']);
  });

  it('REQ-DP-009 安装沙箱没有网络且运行器进程不解包归档', async () => {
    const { archiveParsingOnHost } = await import('../src/platform-functions.ts');
    const found = archiveParsingOnHost([
      { file: 'apps/plugin-runner/src/data/install.ts', source: 'const doc = readArchive(bytes);' },
      { file: 'apps/plugin-runner/sandbox/data-install.ts', source: 'const doc = readArchive(bytes);' },
    ]);
    expect(found.map((p) => p.file)).toEqual(['apps/plugin-runner/src/data/install.ts']);
  });
});

describe('数据证据只在证据来源中构造（规格 044 T011）', () => {
  it('REQ-CH-008 mint( 只出现在 apps/workbench/src/evidence/source.ts', async () => {
    const { mintOutsideEvidenceSource } = await import('../src/platform-functions.ts');
    const found = mintOutsideEvidenceSource([
      { file: 'apps/workbench/src/evidence/source.ts', source: 'return records.map(mint);\nconst x = mint({ tool, at, records });' },
      { file: 'apps/workbench/src/components/EvidencePanel.tsx', source: 'const fake = mint({ tool: "x" });' },
      { file: 'apps/workbench/test/evidence/x.test.tsx', source: 'mint({})' },
    ]);
    expect(found.map((p) => p.file)).toEqual(['apps/workbench/src/components/EvidencePanel.tsx']);
  });
});

describe('显示值只在显示接口客户端中构造（规格 023 AC17）', () => {
  it('REQ-DP-004 mintRevealed( 只出现在 apps/workbench/src/evidence/revealed.ts', async () => {
    const { mintOutsideEvidenceSource } = await import('../src/platform-functions.ts');
    const found = mintOutsideEvidenceSource([
      { file: 'apps/workbench/src/evidence/revealed.ts', source: 'return { revealed: mintRevealed(h, t, v, at) };' },
      { file: 'apps/workbench/src/components/HandleText.tsx', source: 'const v = mintRevealed(h, "patient", text, 0);' },
      { file: 'apps/workbench/src/evidence/source.ts', source: 'mintRevealed(h, t, v, 0)' },
    ]);
    expect(found.map((p) => p.file)).toEqual(['apps/workbench/src/components/HandleText.tsx', 'apps/workbench/src/evidence/source.ts']);
  });
});

describe('平台包决定的列表（规格 045 T003）', () => {
  it('REQ-PLG-004 platform_market_decisions_list 只在市场仓储中调用', () => {
    const found = platformCallsOutsideAllowed([
      { file: 'packages/db/src/market.ts', source: "await this.run('select * from platform_market_decisions_list($1)', [actor]);" },
      { file: 'apps/server/src/handlers/admin-console.ts', source: "await db.query('select * from platform_market_decisions_list($1)', [id]);" },
      { file: 'packages/core/src/market/market-service.ts', source: "q('select * from platform_market_decisions_list($1)')" },
    ]);
    expect(found.map((p) => [p.file, p.kind])).toEqual([['apps/server/src/handlers/admin-console.ts', 'function'], ['packages/core/src/market/market-service.ts', 'function']]);
  });
});
