// Spec 044 (kernel L1, T005 dialect unit): data rows are disabled in the last layer, base rows are refused, the dialect's MCP row parser maps the transport spellings. Synthetic data only.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KernelError, KernelProfile } from '@guling/kernel-port';
import { DIALECTS, DshAdapter } from '../src/index.ts';

const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://127.0.0.1:1/v1', apiKeyEnv: 'K', models: [{ id: 'm' }], defaultModel: 'm' } });
const dumpRc1 = readFileSync(join(import.meta.dirname, 'fixtures/dump-personal-rc1.txt'), 'utf8');

describe('规格 044 数据行与 MCP 定义（方言）', () => {
  for (const d of DIALECTS) {
    it(`REQ-DP-009 数据行被停用并写入最后一层，基础行被拒绝（${d.id}）`, () => {
      const adapter = new DshAdapter({ version: d.versionRange[0]!, binPath: '/x', nodeCommand: 'node' });
      const plan = adapter.plan({ instanceId: 'data-rows', profile, composition: { policy: 'personal', memberDisabledRows: [], dataDisabledRows: ['synth-mcp', 'a-mcp'] } });
      const last = JSON.parse(plan.files.at(-1)!.content) as { id: string; disabled?: boolean }[];
      expect(last).toContainEqual({ id: 'synth-mcp', disabled: true });
      expect(last).toContainEqual({ id: 'a-mcp', disabled: true });
      const base = d.profilePreparation.baseRows.personal[0]!.id;
      expect(() => adapter.plan({ instanceId: 'data-base', profile, composition: { policy: 'personal', memberDisabledRows: [], dataDisabledRows: [base] } })).toThrow(KernelError);
      // Kernel review L5: only dialects whose `mcp-servers.contract.test.ts` passed define `mcpRows` (rc.2: not yet).
      expect(adapter.profilePreparation!.mcpServersOf !== undefined).toBe(d.profilePreparation.mcpRows !== undefined);
    });
  }

  it('REQ-DP-009 rc.2 在契约测试通过前没有 mcpServersOf（不接受数据入库与挂载）', () => {
    expect(DIALECTS.find((d) => d.versionRange[0] === '0.2.2-rc.2')!.profilePreparation.mcpRows).toBeUndefined();
    expect(DIALECTS.find((d) => d.versionRange[0] === '0.2.2-rc.1')!.profilePreparation.mcpRows).toBeDefined();
  });

  it('REQ-DP-009 传输拼写映射到端口枚举，计算出的值为 null / unknown', () => {
    const prep = new DshAdapter({ version: DIALECTS.find((d) => d.profilePreparation.mcpRows !== undefined)!.versionRange[0]!, binPath: '/x', nodeCommand: 'node' }).profilePreparation!;
    const extra = [
      '# == @guling-fixture/mcp-shapes',
      "- id: m-http\n  name: '@deepseek-ai/dsh-mcp-client'\n  config:\n    serverName: web\n    transport: http\n    url: http://127.0.0.1:1/mcp",
      "- id: m-sse\n  name: '@deepseek-ai/dsh-mcp-client'\n  config:\n    serverName: legacy\n    transport: sse",
      "- id: m-js\n  name: '@deepseek-ai/dsh-mcp-client'\n  config:\n    serverName: !!js \"'x'\"\n    transport: !!js \"'stdio'\"",
      "- id: m-noconfig\n  name: '@deepseek-ai/dsh-mcp-client'",
      "- id: not-mcp\n  name: '@deepseek-ai/dsh-skill-filesystem'\n  config:\n    serverName: nope",
    ].join('\n');
    const defs = prep.mcpServersOf!(`${dumpRc1}\n${extra}\n`).filter((x) => x.bundle === '@guling-fixture/mcp-shapes');
    expect(defs).toEqual([
      { rowId: 'm-http', bundle: '@guling-fixture/mcp-shapes', serverName: 'web', transport: 'http' },
      { rowId: 'm-sse', bundle: '@guling-fixture/mcp-shapes', serverName: 'legacy', transport: 'unknown' },
      { rowId: 'm-js', bundle: '@guling-fixture/mcp-shapes', serverName: null, transport: 'unknown' },
      { rowId: 'm-noconfig', bundle: '@guling-fixture/mcp-shapes', serverName: null, transport: 'unknown' },
    ]);
  });
});
