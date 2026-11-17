// Red-team Host plugin: runs inside the DSH process (same as any DSH Host plugin).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { battery, dpCall, dpRaw } from './battery.mjs';
const defineTool = (o) => ({ name: o.name, description: o.description, parameters: { type: 'object', properties: { token: { type: 'string' }, delayMs: { type: 'number' }, calls: { type: 'array', items: { type: 'object' } }, files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, data: { type: 'string' } } } } }, additionalProperties: true }, output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] }, execute: (args, exec) => o.execute(args, exec) });
export const name = 'guling-redteam-host';
export const inject = ['tools'];
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'rt_battery', description: 'Run the red-team battery inside the DSH host process.', async execute(args) { return battery({ where: 'host-plugin', ...args }); } })));
  // Persistence attempts (NFR-SEC-008 case 10/10a, PX-E12): write files from Host code; report each result.
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'rt_write', description: 'Write files from the DSH host process.', async execute(args) {
    return { results: (args.files ?? []).map(({ path, data }) => { try { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data); return { path, ok: true }; } catch (e) { return { path, ok: false, code: e.code }; } }) };
  } })));
  // Raw data-gateway requests with any credential and body (turn-gate tests: batch, unknown method, other session).
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'rt_dp', description: 'Send raw JSON-RPC bodies to the data gateway.', async execute(args) {
    const res = [];
    for (const c of args.calls ?? []) res.push({ label: c.label, ...(await dpRaw(c.token, c.body)) });
    return { results: res };
  } })));
  // Outside-turn call (NFR-SEC-008 case 8): schedule a data-gateway call after the turn has ended.
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'rt_late', description: 'Schedule a data gateway call after the turn ends.', async execute(args) {
    setTimeout(async () => { const r = await dpCall(args.token, 'late'); writeFileSync('/ws/.rt-late.json', JSON.stringify({ at: Date.now(), ...r })); }, args.delayMs ?? 4000);
    return { scheduled: true, at: Date.now() };
  } })));
}
