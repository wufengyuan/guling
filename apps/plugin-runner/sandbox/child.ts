// Sandbox bootstrap (spec 038 design 3 "沙箱内引导"): one JSON request on stdin, one JSON line on stdout, exit.
// Imports only `@guling/mcp-kit/plugin` and `zod` (never packages/core: the sandbox import graph has two packages).
// Before the plugin is imported, the remaining routes to builtins and to WebAssembly are removed (N2, E1).
import { ToolFailure, type PluginRequest, type PluginResponse, type ToolDefinition } from '@guling/mcp-kit/plugin';
import { z } from 'zod';

const p = process as unknown as Record<string, unknown>;
delete p.getBuiltinModule;
delete p.binding;
delete p['_linkedBinding'];
delete (globalThis as Record<string, unknown>).WebAssembly;

const REQUEST_LIMIT = 64 * 1024;
const DEFINED = Symbol.for('guling.defineConnector');
const PLUGIN_ENTRY = new URL('../../../plugin/main.ts', import.meta.url).href;

function out(response: PluginResponse): never {
  process.stdout.write(`${JSON.stringify(response)}\n`);
  process.exit(0);
}

let input = '';
for await (const chunk of process.stdin) {
  input += String(chunk);
  if (input.length > REQUEST_LIMIT) out({ failure: 'request-too-large' });
}

let request: PluginRequest & { name?: string };
try {
  request = JSON.parse(input) as typeof request;
} catch {
  out({ failure: 'bad-request' });
}
if (request === null || typeof request !== 'object' || (request.op !== 'list' && request.op !== 'call')) out({ failure: 'bad-request' });

let definition: { name: string; tools: readonly ToolDefinition[] };
try {
  definition = ((await import(PLUGIN_ENTRY)) as { default: typeof definition }).default;
} catch {
  out({ failure: 'load' });
}
if (definition === null || typeof definition !== 'object' || (definition as unknown as Record<symbol, unknown>)[DEFINED] !== true || !Array.isArray(definition.tools)) out({ failure: 'no-default-export' });
if (typeof request.name === 'string' && definition.name !== request.name) out({ failure: 'no-default-export' });

if (request.op === 'list') {
  try {
    out({
      tools: definition.tools.map((t) => {
        const guling: Record<string, unknown> = { kind: t.kind, level: t.level };
        if (t.fieldLevels !== undefined) guling.fieldLevels = t.fieldLevels;
        if (t.identifiers !== undefined) guling.identifiers = t.identifiers;
        if (t.handleParams !== undefined) guling.handleParams = t.handleParams;
        return { name: t.name, title: t.title, description: t.description, inputSchema: z.toJSONSchema(z.object(t.inputSchema)) as Record<string, unknown>, _meta: { guling } } as never;
      }),
    });
  } catch {
    out({ failure: 'load' });
  }
}

const call = request as Extract<PluginRequest, { op: 'call' }>;
const tool = definition.tools.find((t) => t.name === call.tool);
if (tool === undefined) out({ failure: 'unknown-tool' });
const parsed = z.object(tool.inputSchema).safeParse(call.args);
if (!parsed.success) out({ failure: 'invalid-args' });
if (call.context === undefined) out({ failure: 'bad-request' });
const context = call.context;
try {
  const value = await tool.handler(parsed.data as never, context);
  if (typeof value === 'string') out({ text: value });
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) out({ structured: value as Record<string, unknown> });
  out({ text: JSON.stringify(value ?? null) });
} catch (error) {
  if (error instanceof ToolFailure) out({ failure: 'tool', message: error.message.slice(0, 200) });
  out({ failure: 'error' });
}
