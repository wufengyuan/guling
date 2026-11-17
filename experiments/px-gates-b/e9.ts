// PX-E9 (NOT product): are the official MCP templates (dsh-agent-preset templates/mcp/*) and the synthetic data
// plugin's MCP rows pure data, and how DSH resolves relative `command` / `args` / `cwd` of a stdio MCP row.
// Static part: parse with `yaml` (no custom tags) and count tagged nodes per row. Empirical part: one gVisor
// instance with four stdio rows (relative args, absolute cwd, relative cwd, absolute everything) started twice with
// different DSH process working directories; each server reports its cwd and argv.
// Run from experiments/: node px-gates-b/e9.ts -> .tmp/px-gates-b/e9.json
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lastToolResults, personalPatch, providerPatch, startInstance, startUpstream, toolNames } from '../px-gates/lib.ts';
import { GULING, save, YAML } from './lib-b.ts';

const out: Record<string, any> = { date: new Date().toISOString() };
const rowsOf = (file: string) => {
  const doc = YAML.parseDocument(readFileSync(file, 'utf8'));
  const res: any[] = [];
  YAML.visit(doc, { Map(_k, n) { if (n.get('name') === '@deepseek-ai/dsh-mcp-client') { const cfg: any = n.get('config', true); let tagged = 0; const tags: string[] = []; YAML.visit(cfg, { Node(_k2, x: any) { if (x.tag && !/^tag:yaml\.org,2002:(str|int|float|bool|null|map|seq)$/.test(x.tag)) { tagged++; tags.push(`${x.tag}`); } } }); res.push({ row: n.get('id'), transport: cfg?.get('transport'), url: cfg?.get('url'), command: typeof cfg?.get('command') === 'string' ? cfg.get('command') : '(tagged)', pureData: tagged === 0, taggedNodes: tagged, tags: [...new Set(tags)] }); } } });
  return { errors: doc.errors.map((e) => e.message.slice(0, 120)), rows: res };
};
const tplRoot = globSync(join(GULING, 'node_modules/.pnpm/@deepseek-ai+dsh-agent-preset@0*/node_modules/@deepseek-ai/dsh-agent-preset/skills/cordis-plugin-development/templates'))[0]!;
out.static = {
  officialTemplates: Object.fromEntries(globSync(join(tplRoot, '*/cordis.patch.yml')).map((f) => [f.split('/').at(-2)!, rowsOf(f)])),
  synthSample: rowsOf(join(import.meta.dirname, 'fixtures/synth-data-plugin/cordis.patch.yml')),
  probeBundle: rowsOf(join(GULING, 'experiments/dsh-plugins/fixtures/probe-bundle/cordis.patch.yml')),
  redteamBundle: rowsOf(join(GULING, 'experiments/px-gates/fixtures/redteam-bundle/cordis.patch.yml')),
};
const row = (id: string, cfg: string) => `    - id: ${id}\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: ${id}\n        transport: stdio\n${cfg}        failOnStartupError: false\n`;
const PATCH = '- insert:\n' +
  row('relArgs', "        command: node\n        args: ['rel-mcp.mjs']\n") +
  row('absCwd', "        command: node\n        args: ['rel-mcp.mjs']\n        cwd: /fixtures\n") +
  row('relCwd', "        command: node\n        args: ['rel-mcp.mjs']\n        cwd: fixtures\n") +
  row('absAll', "        command: /usr/local/bin/node\n        args: ['/fixtures/rel-mcp.mjs']\n");
const up = await startUpstream();
out.runs = {};
try {
  for (const [tag, cwd] of [['dshCwd=/launch', '/launch'], ['dshCwd=/', '/'], ['dshCwd=/fixtures', '/fixtures']] as const) {
    const inst = await startInstance({ id: 'e9', patches: [providerPatch(), personalPatch(), PATCH], up, env: { PX_CWD: cwd }, mounts: [{ src: '/opt/fixtures/rel-mcp', dst: '/fixtures' }] });
    try {
      const s = await inst.connection.newSession({ cwd: '/ws', mcpServers: [] });
      up.sim.requests.length = 0;
      await inst.connection.prompt({ sessionId: s.sessionId, prompt: [{ type: 'text', text: ['relArgs', 'absCwd', 'relCwd', 'absAll'].map((n) => `[[call:mcp__${n}__where {}]]`).join(' ') }] });
      out.runs[tag] = { tools: toolNames(up.sim).filter((n) => n.startsWith('mcp__')), results: lastToolResults(up.sim).map((x) => x.slice(0, 200)) };
    } finally { await inst.close(); }
  }
} catch (e) { out.error = String((e as Error).stack ?? e); }
await up.close();
save('e9.json', out);
console.log(JSON.stringify(out.static).slice(0, 2000));
console.log(JSON.stringify(out.runs, null, 1).slice(0, 3000), out.error ?? '');
process.exit(0);
