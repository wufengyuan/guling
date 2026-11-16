// Spec 038 T001 / E1: sandbox bootstrap. One JSON request on stdin, one JSON response on stdout, then exit.
const T0 = process.uptime() * 1000; // node bootstrap + --import hooks + type stripping of this file
const { z } = await import('zod'); // dynamic so that its cost is measurable
const T1 = process.uptime() * 1000;

// N2: remove escape hatches to builtins before any plugin code is imported.
const p = process as unknown as Record<string, unknown>;
delete p.getBuiltinModule;
delete p.binding;
delete p['_linkedBinding'];

const timing: Record<string, number> = {};
function out(v: unknown): never {
  timing.end = +(process.uptime() * 1000).toFixed(1);
  if (process.env.SBX_TIMING === '1' && v && typeof v === 'object') (v as Record<string, unknown>).sbxTiming = { bootMs: +T0.toFixed(1), zodMs: +(T1 - T0).toFixed(1), ...timing };
  process.stdout.write(JSON.stringify(v) + '\n');
  process.exit(0);
}

let input = '';
for await (const chunk of process.stdin) { input += chunk; if (input.length > 32 * 1024) out({ failure: 'request-too-large' }); }
const req = JSON.parse(input || '{}') as { op: 'list' | 'call'; tool?: string; args?: unknown };
let def: any;
timing.beforePlugin = +(process.uptime() * 1000).toFixed(1);
try { def = (await import('/plugin/main.ts')).default; } catch (e) { out({ failure: 'load', message: String((e as Error).message).slice(0, 300) }); }
timing.afterPlugin = +(process.uptime() * 1000).toFixed(1);
if (!def || !Array.isArray(def.tools)) out({ failure: 'no-default-export' });
if (req.op === 'list') out({ tools: def.tools.map((t: any) => ({ name: t.name, description: t.description, level: t.level, inputSchema: z.toJSONSchema(z.object(t.inputSchema)) })) });
const tool = def.tools.find((t: any) => t.name === req.tool);
if (!tool) out({ failure: 'unknown-tool' });
const parsed = z.object(tool.inputSchema).safeParse(req.args);
if (!parsed.success) out({ failure: 'invalid-args' });
try { out(await tool.handler(parsed.data)); } catch (e) { out({ failure: 'tool', code: (e as { code?: string }).code ?? 'error', message: String((e as Error).message).slice(0, 300) }); }
