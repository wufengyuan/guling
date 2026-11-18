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
