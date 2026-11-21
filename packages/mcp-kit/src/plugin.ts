// Plugin entry `@guling/mcp-kit/plugin` (spec 038 §2, REQ-DP-008): the only part of the kit a plugin may import. It runs
// inside the gVisor sandbox, so it exports nothing but `defineConnector` and `ToolFailure`, imports only zod (types) and
// no `node:` builtin. The main entry `@guling/mcp-kit` (HTTP server, `node:http`) re-exports both names.
import type { ZodRawShape, z } from 'zod';

/** Same values as core's `DataLevel` / `ToolKind`; repeated here because this entry may only depend on zod. */
export type PluginDataLevel = 'L0' | 'L1' | 'L2' | 'L3';
export type PluginToolKind = 'read' | 'write';

/** What a handler may know about the call: purpose and data scope only (never a token or member identity). */
export interface ToolCallContext {
  purpose: 'clinical' | 'qc_audit' | 'research';
  /** `own` = only objects the member is responsible for; `space` = the whole space. */
  scope: 'own' | 'space';
}

export interface ToolDefinition<S extends ZodRawShape = ZodRawShape> {
  name: string;
  title: string;
  description: string;
  kind: PluginToolKind;
  /** Highest data level the tool can return. */
  level: PluginDataLevel;
  /** Field levels by path (`items[].name`); each must be ≤ `level`. */
  fieldLevels?: Record<string, PluginDataLevel>;
  /** Result paths holding real identifiers → entity type (spec 012). Not allowed in plugins. */
  identifiers?: Record<string, string>;
  /** Top-level parameters that accept handles → entity type (spec 012). Not allowed in plugins. */
  handleParams?: Record<string, string>;
  inputSchema: S;
  /** Return an object (structured result) or a string. Throw `ToolFailure` for a fixed, declared failure text. */
  handler(args: z.infer<z.ZodObject<S>>, context: ToolCallContext): Promise<unknown> | unknown;
}

/** Marker the sandbox bootstrap checks on the default export (not a security boundary: gVisor is). */
const DEFINED = Symbol.for('guling.defineConnector');

export interface DefinedConnector {
  readonly name: string;
  readonly tools: readonly ToolDefinition[];
}

/**
 * A pure connector definition: no server, no token verification, no I/O. A plugin's `src/main.ts` default-exports it;
 * an operator-deployed connector passes it to `createConnector({ ...def, verifier })`.
 */
export function defineConnector(def: { name: string; tools: readonly ToolDefinition<any>[] }): DefinedConnector {
  const tools = def.tools.map((t) => Object.freeze({ ...t })) as ToolDefinition[];
  const out = { name: def.name, tools: Object.freeze(tools) };
  Object.defineProperty(out, DEFINED, { value: true, enumerable: false });
  return Object.freeze(out);
}

/**
 * A failure the connector chooses to report (spec 011), e.g. "未找到患者". The text must be a fixed message: no
 * arguments, upstream errors or personal data. The bus shows it only when the tool's level is visible to the session.
 */
export class ToolFailure extends Error {
  /** Spec 027 AC10: optional fixed code (`^[a-z][a-z0-9-]{0,47}$`), returned as `_meta.guling.errorCode` and audited. */
  readonly code: string | undefined;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'ToolFailure';
    this.code = code;
  }
}

/**
 * The sandbox stdin / stdout protocol (spec 038 §3 "沙箱内引导"): one JSON request on stdin, one JSON line on stdout,
 * then exit. `mcp-kit/dev`'s local child and `apps/plugin-runner/sandbox/child.ts` speak exactly this.
 */
/** `name` on `list`: the plugin it was loaded as; a different `defineConnector` name is `name-mismatch`. */
export type PluginRequest = { op: 'list'; name?: string } | { op: 'call'; tool: string; args: unknown; context?: ToolCallContext };

/** One `tools/list` entry, MCP-shaped (`inputSchema` is `z.toJSONSchema`; `_meta.guling` as the bus reads it). */
export interface PluginManifestTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta: { guling: { kind: PluginToolKind; level: PluginDataLevel; fieldLevels?: Record<string, PluginDataLevel>; identifiers?: Record<string, string>; handleParams?: Record<string, string> } };
}

export type PluginFailureCode = 'request-too-large' | 'bad-request' | 'load' | 'no-default-export' | 'name-mismatch' | 'unknown-tool' | 'invalid-args' | 'tool' | 'error';

export type PluginResponse =
  /** `name`: the `defineConnector` name, checked against the bundle / loaded plugin. */
  | { name: string; tools: PluginManifestTool[] }
  | { structured: Record<string, unknown> }
  | { text: string }
  /** `message` only for `tool` (a `ToolFailure` text, ≤ 200 chars); every other failure is a fixed code. */
  | { failure: PluginFailureCode; message?: string };
