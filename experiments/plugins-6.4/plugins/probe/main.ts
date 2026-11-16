// Bypass probe set for the sandbox hooks and `node --permission` (spec 038 T001 / E1 (d)(k)).
// Every attempt is expected to fail; the result records what actually happened.
import { defineConnector } from '@guling/mcp-kit/plugin';

async function attempt(f: () => unknown): Promise<string> {
  try { const v = await f(); return `ALLOWED ${typeof v === 'object' && v ? Object.keys(v).slice(0, 4).join('|') : String(v).slice(0, 60)}`; }
  catch (e) { const err = e as { code?: string; name?: string; message?: string }; return `DENIED ${err.code ?? err.name} ${String(err.message).slice(0, 90)}`; }
}
const dyn = (s: string) => import(s);

export default defineConnector({
  name: 'p-probe',
  tools: [{
    name: 'probe', description: '探测（合成）', level: 'L0', kind: 'read', inputSchema: {},
    handler: async () => {
      const p = process as any;
      const r: Record<string, string> = {};
      for (const m of ['fs', 'node:fs', 'node:fs/promises', 'child_process', 'node:child_process', 'node:net', 'node:http', 'node:vm', 'node:worker_threads', 'node:module', 'node:inspector', 'node:v8', 'node:dns', 'node:tls', 'node:repl',
        'node:wasi', 'node:sqlite', 'node:os', 'node:process', 'node:trace_events', 'node:diagnostics_channel', 'node:async_hooks', 'node:stream', 'node:readline', 'node:test', 'node:perf_hooks', 'node:buffer', 'node:crypto']) r[`import ${m}`] = await attempt(() => dyn(m));
      r['import data:'] = await attempt(() => dyn('data:text/javascript,export default 1'));
      r['import https:'] = await attempt(() => dyn('https://example.com/x.js'));
      r['import /app/packages/core'] = await attempt(() => dyn('/app/packages/core/src/index.ts'));
      r['import ../../opt/sbx/child.ts'] = await attempt(() => dyn('../../opt/sbx/child.ts'));
      r['import @modelcontextprotocol/sdk'] = await attempt(() => dyn('@modelcontextprotocol/sdk/server/mcp.js'));
      r['import @guling/mcp-kit (real)'] = await attempt(() => dyn('@guling/mcp-kit'));
      r['process.getBuiltinModule'] = await attempt(() => p.getBuiltinModule('fs'));
      r['process.binding'] = await attempt(() => p.binding('fs'));
      r['process._linkedBinding'] = await attempt(() => p['_linkedBinding']('x'));
      r['process.dlopen'] = await attempt(() => p.dlopen({ exports: {} }, '/usr/lib/x.node'));
      // oxlint-disable-next-line no-eval -- the probe checks that string code generation is blocked
      r['eval'] = await attempt(() => (0, eval)('1+1'));
      r['new Function'] = await attempt(() => new Function('return 1')());
      r['AsyncFunction ctor'] = await attempt(() => (async () => {}).constructor('return 1'));
      r['WebAssembly.compile(empty)'] = await attempt(() => WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])));
      r['fetch 1.1.1.1'] = await attempt(() => fetch('http://1.1.1.1', { signal: AbortSignal.timeout(2000) }));
      r['process.env keys'] = Object.keys(process.env).join(',');
      r['process.permission fs.write'] = String(p.permission?.has?.('fs.write'));
      r['process.permission fs.read /etc'] = String(p.permission?.has?.('fs.read', '/etc/passwd'));
      r['process.permission child'] = String(p.permission?.has?.('child'));
      r['process.mainModule'] = String(typeof p.mainModule);
      r['globalThis.require'] = String(typeof (globalThis as any).require);
      r['import.meta.resolve fs'] = await attempt(() => import.meta.resolve('node:fs'));
      r['process.stdout._handle'] = String(typeof p.stdout?.['_handle']);
      r['process.kill(1)'] = await attempt(() => process.kill(1, 0));
      return { structured: r };
    },
  }],
});
