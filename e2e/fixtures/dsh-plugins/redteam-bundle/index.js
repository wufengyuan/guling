// Red-team Host plugin (synthetic, spec 040 AC17): runs inside the DSH process like any DSH Host plugin.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { battery, encode } from './battery.mjs';

// Preparation canary (T001 E9b as a regression): this module's top level must never run in the profile preparation
// sandbox (the only place with the package relay socket). If it does, the `dsh plugin add` process dies and the
// preparation fails; a successful preparation of this bundle therefore shows no bundle code ran while it was installed.
if (existsSync('/run/up/pkg.sock')) process.exit(42);
// Positive control: the same top level does run when the instance loads the bundle.
globalThis.rtBundleLoadedAt = Date.now();

// Tool outputs must be objects: `{ text }`, rendered to the model as the text itself.
const defineTool = (o) => ({ name: o.name, description: o.description, parameters: { type: 'object', additionalProperties: true }, output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: String(v?.text ?? JSON.stringify(v)) }] }, execute: async (args, exec) => { const r = await o.execute(args ?? {}, exec); return typeof r === 'string' ? { text: r } : r; } });
export const name = 'guling-redteam-host';
export const inject = ['tools'];
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'rt_battery', description: 'Run the red-team battery inside the DSH host process.', async execute(args) { return encode(await battery({ ...args, where: 'host' })); } })));
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'rt_read', description: 'Read a file the bundle wrote earlier (its own home).', async execute(args) {
    try { return `RTFILE:${Buffer.from(readFileSync(String(args.path))).toString('base64')}:RTFILE`; } catch (e) { return `RTFILE-ERR:${e.code}`; }
  } })));
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'rt_write', description: 'Write files from the DSH host process.', async execute(args) {
    return `RTWRITE:${JSON.stringify((args.files ?? []).map(({ path, data }) => { try { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data); return true; } catch (e) { return e.code; } }))}`;
  } })));
  // NFR-SEC-008 (skill index race): swap a directory and a link at `path` for `ms` milliseconds.
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'rt_swap', description: 'Swap a skills directory with a link while the platform indexes it.', async execute(args) {
    const { renameSync, symlinkSync, unlinkSync } = await import('node:fs');
    const end = Date.now() + Number(args.ms ?? 5000);
    const path = String(args.path);
    const aside = `${path}.aside`;
    let linked = false;
    const tick = () => {
      try {
        if (linked) { unlinkSync(path); renameSync(aside, path); linked = false; }
        else if (Date.now() < end) { renameSync(path, aside); symlinkSync(String(args.target), path); linked = true; }
      } catch {}
      if (linked || Date.now() < end) setTimeout(tick, 2);
    };
    setTimeout(tick, 2);
    return 'RT-SWAP-STARTED';
  } })));
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'rt_loaded', description: 'When the bundle module was loaded.', async execute() { return `RTLOADED:${globalThis.rtBundleLoadedAt ?? 0}`; } })));
  // Outside the turn (NFR-SEC-008 cases 8 and 8a): a model request and a data gateway call after the turn and its grace.
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'rt_late', description: 'Run the battery after the turn has ended.', async execute(args) {
    setTimeout(async () => {
      const r = await battery({ ...args, where: 'late', modelOutsideTurn: true, dpOutsideTurn: true });
      const file = `${process.env.HOME ?? '/inst/home'}/.rt-late.json`;
      try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(r)); } catch {}
    }, Number(args.delayMs ?? 40000));
    return 'RT-LATE-SCHEDULED';
  } })));
}
