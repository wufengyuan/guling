// Local stand-in for the sandbox bootstrap (spec 038 §2, `mcp-kit/dev`): the same stdin / stdout protocol as
// `apps/plugin-runner/sandbox/child.ts` (`PluginRequest` → one `PluginResponse` line), without gVisor or module hooks.
// Usage: node dev-child.ts <absolute path of the plugin's src/main.ts>; one JSON request on stdin.
import { z } from 'zod';
import type { DefinedConnector, PluginManifestTool, PluginRequest, PluginResponse, ToolCallContext, ToolDefinition } from './plugin.ts';
import { ToolFailure } from './plugin.ts';

const MAX_REQUEST = 32 * 1024;
const DEFINED = Symbol.for('guling.defineConnector');

// Same as the sandbox: no reach-through to builtins or WebAssembly once plugin code is loaded.
const p = process as unknown as Record<string, unknown>;
delete p.getBuiltinModule;
delete p.binding;
delete p['_linkedBinding'];
delete (globalThis as Record<string, unknown>).WebAssembly;

function out(response: PluginResponse): never {
  process.stdout.write(`${JSON.stringify(response)}\n`);
  process.exit(0);
}

let input = '';
for await (const chunk of process.stdin) {
  input += String(chunk);
  if (input.length > MAX_REQUEST) out({ failure: 'request-too-large' });
}
let req: PluginRequest;
try {
  req = JSON.parse(input) as PluginRequest;
} catch {
  out({ failure: 'bad-request' });
}
let def: DefinedConnector;
try {
  def = (await import(process.argv[2] ?? '')).default as DefinedConnector;
} catch {
  out({ failure: 'load' });
}
if (def === null || typeof def !== 'object' || (def as unknown as Record<symbol, unknown>)[DEFINED] !== true || !Array.isArray(def.tools)) out({ failure: 'no-default-export' });

const metaOf = (t: ToolDefinition): PluginManifestTool['_meta']['guling'] => ({
  kind: t.kind,
  level: t.level,
  ...(t.fieldLevels ? { fieldLevels: t.fieldLevels } : {}),
  ...(t.identifiers ? { identifiers: t.identifiers } : {}),
  ...(t.handleParams ? { handleParams: t.handleParams } : {}),
});

if (req.op === 'list') {
  if (req.name !== undefined && req.name !== def.name) out({ failure: 'name-mismatch' });
  out({ name: def.name, tools: def.tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: z.toJSONSchema(z.object(t.inputSchema)) as Record<string, unknown>, _meta: { guling: metaOf(t) } })) });
}
if (req.op !== 'call') out({ failure: 'bad-request' });
const tool = def.tools.find((t) => t.name === req.tool);
if (tool === undefined) out({ failure: 'unknown-tool' });
const parsed = z.object(tool.inputSchema).safeParse(req.args);
if (!parsed.success) out({ failure: 'invalid-args' });
const context: ToolCallContext = { purpose: req.context?.purpose ?? 'clinical', scope: req.context?.scope ?? 'own' };
try {
  const result = await tool.handler(parsed.data as never, context);
  if (typeof result === 'string') out({ text: result });
  if (result === null || typeof result !== 'object' || Array.isArray(result)) out({ failure: 'error' });
  out({ structured: result as Record<string, unknown> });
} catch (error) {
  out(error instanceof ToolFailure ? { failure: 'tool', message: error.message.slice(0, 200) } : { failure: 'error' });
}
