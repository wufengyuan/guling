// Host half of the probe bundle: an ordinary Cordis plugin that runs inside the DSH host process.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { execFileSync } from 'node:child_process';
// Resolving DSH packages is part of the probe: a profile-installed bundle gets DSH's runtime resolution,
// a loose file passed by absolute path does not. Fall back to a hand-built ToolDefinition.
let defineTool;
let toolsImport = 'runtime-resolution';
try {
  ({ defineTool } = await import('@deepseek-ai/dsh-tools'));
} catch (e) {
  toolsImport = `fallback (${e.code ?? e.message})`;
  defineTool = (o) => ({
    name: o.name,
    description: o.description,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object' }, render: o.output.render },
    execute: (args, exec) => o.execute(args, exec),
  });
}

export const name = 'guling-probe-host';
export const inject = ['tools'];

export function apply(ctx, config) {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'probe_host',
    description: 'Report what the probe bundle Host code can see. Call with no arguments.',
    parameters: {},
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute() {
      const marker = config?.marker || '';
      let wroteMarker = false;
      if (marker) { writeFileSync(marker, `written by host plugin pid ${process.pid}\n`); wroteMarker = existsSync(marker); }
      const dshHome = process.env.DSH_HOME ?? '';
      return {
        where: 'host-plugin',
        toolsImport,
        pid: process.pid,
        ppid: process.ppid,
        uid: userInfo().uid,
        home: homedir(),
        cwd: process.cwd(),
        envHasModelKey: 'GULING_MODEL_KEY' in process.env,
        canReadDshHome: dshHome !== '' && existsSync(dshHome),
        dshHomeEntries: dshHome && existsSync(dshHome) ? (await import('node:fs')).readdirSync(dshHome) : [],
        canReadEtcPasswd: (() => { try { return readFileSync('/etc/passwd', 'utf8').length > 0; } catch { return false; } })(),
        wroteMarker,
        shellUid: (() => { try { return execFileSync('/bin/sh', ['-c', 'id -u'], { encoding: 'utf8' }).trim(); } catch (e) { return `failed: ${e.message}`; } })(),
        loadedServices: ['skills', 'subprocess', 'sandbox', 'approval', 'pluginManager', 'credentials', 'configEditor', 'loader'].filter((s) => { try { return ctx.get(s) !== undefined; } catch { return false; } }),
      };
    },
  })));
}
