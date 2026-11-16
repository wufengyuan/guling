// Experiment stand-in for a sandbox-safe `@guling/mcp-kit/plugin` entry: pure definitions, imports only zod types.
import type { ZodRawShape } from 'zod';

export interface PluginTool<S extends ZodRawShape = ZodRawShape> {
  name: string;
  description: string;
  level: 'L0' | 'L1' | 'L2';
  kind: 'read';
  inputSchema: S;
  handler: (args: any) => Promise<{ structured?: unknown; text?: string }>;
}
export interface PluginDefinition { name: string; tools: PluginTool[] }

export class ToolFailure extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

export function defineConnector(def: PluginDefinition): Readonly<PluginDefinition> {
  return Object.freeze({ ...def, tools: def.tools.map((t) => Object.freeze({ ...t })) });
}
