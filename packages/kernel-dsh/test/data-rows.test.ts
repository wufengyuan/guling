// Spec 044 (kernel L1, T005 dialect unit): data rows are disabled in the last layer, base rows are refused, the dialect's MCP row parser maps the transport spellings. Synthetic data only.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KernelError, KernelProfile } from '@guling/kernel-port';
import { DIALECTS, DshAdapter } from '../src/index.ts';

const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://127.0.0.1:1/v1', apiKeyEnv: 'K', models: [{ id: 'm' }], defaultModel: 'm' } });
const row = (id: string, transport: string, url: string) => `- id: ${id}\n  name: '@deepseek-ai/dsh-mcp-client'\n  config:\n    serverName: ${id.replace(/[^a-z]/g, '')}\n    transport: ${transport}\n    url: ${url}\n    failOnStartupError: false`;
const dumpRc1 = readFileSync(join(import.meta.dirname, 'fixtures/dump-personal-rc1.txt'), 'utf8');
const dumpRc2 = readFileSync(join(import.meta.dirname, 'fixtures/dump-personal-rc2.txt'), 'utf8');
const mcpRowsOf = (v: string) => DIALECTS.find((d) => d.versionRange[0] === v)!.profilePreparation.mcpRows;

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
      // Kernel review L5: only dialects whose `mcp-servers.contract.test.ts` passed define `mcpRows` (rc.2 since spec 047).
      expect(adapter.profilePreparation!.mcpServersOf !== undefined).toBe(d.profilePreparation.mcpRows !== undefined);
    });
  }

  it('REQ-DP-009 rc.2 在契约测试通过后有 mcpServersOf（接受数据入库与挂载）', () => {
    // Spec 047 T002 E6 / T007: mcp-servers.contract.test.ts and data-mounts.contract.test.ts passed on rc.2 (kernel:check).
    for (const version of ['0.2.2-rc.1', '0.2.2-rc.2']) {
      expect(DIALECTS.find((d) => d.versionRange[0] === version)!.profilePreparation.mcpRows, version).toBeDefined();
      expect(typeof new DshAdapter({ version, binPath: '/x', nodeCommand: 'node' }).profilePreparation!.mcpServersOf, version).toBe('function');
    }
  });

  it('REQ-DP-009 rc.1 与 rc.2 的 mcpRows 相同（除非有实测记录的差异）', () => {
    // Spec 047 T002 E6: rc.2 writes the same row shape and accepts the same spellings as rc.1 (no measured difference).
    expect(mcpRowsOf('0.2.2-rc.2')).toEqual(mcpRowsOf('0.2.2-rc.1'));
    // The same text gives the same definitions under both dialects (each version's own personal dump plus one data row).
    const extra = `# == @guling-sample/synth-data-http\n${row('synthh-mcp', 'streamable-http', 'http://127.0.0.1:3000/mcp')}\n${row('v-http', 'http', 'http://127.0.0.1:3000/mcp')}\n`;
    for (const dump of [dumpRc1, dumpRc2]) {
      const [a, b] = ['0.2.2-rc.1', '0.2.2-rc.2'].map((version) => new DshAdapter({ version, binPath: '/x', nodeCommand: 'node' }).profilePreparation!.mcpServersOf!(`${dump}\n${extra}`));
      expect(b).toEqual(a);
      expect(a!.filter((d) => d.bundle === '@guling-sample/synth-data-http')).toEqual([
        { rowId: 'synthh-mcp', bundle: '@guling-sample/synth-data-http', serverName: 'synthhmcp', transport: 'http', url: 'http://127.0.0.1:3000/mcp' },
        { rowId: 'v-http', bundle: '@guling-sample/synth-data-http', serverName: 'vhttp', transport: 'unknown' },
      ]);
    }
  });

  it('REQ-DP-009 官方 MCP 模板形态的 streamable-http 行被提取为 http 传输与字面量 URL', () => {
    // Spec 046 T001 E1: DSH 0.2.2-rc.1 accepts exactly `stdio` and `streamable-http` (case-sensitive); `http`, `sse` and case
    // variants are refused by DSH (no connection, no process) and are therefore `unknown`.
    const prep = new DshAdapter({ version: '0.2.2-rc.1', binPath: '/x', nodeCommand: 'node' }).profilePreparation!;
    const extra = [
      '# == @guling-sample/synth-data-http',
      "- id: synthh-mcp\n  name: '@deepseek-ai/dsh-mcp-client'\n  config:\n    serverName: synthh\n    transport: streamable-http\n    url: http://127.0.0.1:3000/mcp\n    failOnStartupError: false",
      "- id: js-url\n  name: '@deepseek-ai/dsh-mcp-client'\n  config:\n    serverName: jsurl\n    transport: streamable-http\n    url: !!js \"'http://127.0.0.1:3000/mcp'\"",
      "- id: no-url\n  name: '@deepseek-ai/dsh-mcp-client'\n  config:\n    serverName: nourl\n    transport: streamable-http",
      "- id: num-url\n  name: '@deepseek-ai/dsh-mcp-client'\n  config:\n    serverName: numurl\n    transport: streamable-http\n    url: 3000",
      row('v-http', 'http', 'http://127.0.0.1:3000/mcp'),
      row('v-sse', 'sse', 'http://127.0.0.1:3000/mcp'),
      row('v-case', 'Streamable-HTTP', 'http://127.0.0.1:3000/mcp'),
      row('v-upper', 'HTTP', 'http://127.0.0.1:3000/mcp'),
      "- id: v-stdio-upper\n  name: '@deepseek-ai/dsh-mcp-client'\n  config:\n    serverName: vstdio\n    transport: STDIO\n    command: node",
    ].join('\n');
    const defs = prep.mcpServersOf!(`${dumpRc1}\n${extra}\n`).filter((x) => x.bundle === '@guling-sample/synth-data-http');
    expect(defs).toEqual([
      { rowId: 'synthh-mcp', bundle: '@guling-sample/synth-data-http', serverName: 'synthh', transport: 'http', url: 'http://127.0.0.1:3000/mcp' },
      { rowId: 'js-url', bundle: '@guling-sample/synth-data-http', serverName: 'jsurl', transport: 'http', url: null },
      { rowId: 'no-url', bundle: '@guling-sample/synth-data-http', serverName: 'nourl', transport: 'http', url: null },
      { rowId: 'num-url', bundle: '@guling-sample/synth-data-http', serverName: 'numurl', transport: 'http', url: null },
      { rowId: 'v-http', bundle: '@guling-sample/synth-data-http', serverName: 'vhttp', transport: 'unknown' },
      { rowId: 'v-sse', bundle: '@guling-sample/synth-data-http', serverName: 'vsse', transport: 'unknown' },
      { rowId: 'v-case', bundle: '@guling-sample/synth-data-http', serverName: 'vcase', transport: 'unknown' },
      { rowId: 'v-upper', bundle: '@guling-sample/synth-data-http', serverName: 'vupper', transport: 'unknown' },
      { rowId: 'v-stdio-upper', bundle: '@guling-sample/synth-data-http', serverName: 'vstdio', transport: 'unknown' },
    ]);
    // The URL key is the dialect's (kernel-surface #15).
    expect(DIALECTS.find((d) => d.versionRange[0] === '0.2.2-rc.1')!.profilePreparation.mcpRows).toMatchObject({ urlKey: 'url', transports: { stdio: 'stdio', 'streamable-http': 'http' } });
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
      // Spec 046 T001 E1: DSH does not accept `http` (only `streamable-http`).
      { rowId: 'm-http', bundle: '@guling-fixture/mcp-shapes', serverName: 'web', transport: 'unknown' },
      { rowId: 'm-sse', bundle: '@guling-fixture/mcp-shapes', serverName: 'legacy', transport: 'unknown' },
      { rowId: 'm-js', bundle: '@guling-fixture/mcp-shapes', serverName: null, transport: 'unknown' },
      { rowId: 'm-noconfig', bundle: '@guling-fixture/mcp-shapes', serverName: null, transport: 'unknown' },
    ]);
  });
});
