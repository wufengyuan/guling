// Spec 042 AC8 (design 3.4): the inferred source of a tool call in a personal instance, for display only. DSH's ACP events
// name no plugin (T001 E1), so this is an inference over the instance's current composition; it never enters an audit
// record or any PEP, egress or permission decision, and the workbench always shows it as "由实例报告".
import type { ToolOrigin } from '@guling/kernel-port';

/** Spec 044: `server` / `tool` — the MCP server and the tool within it, computed by core with the adapter (display matching only). */
type McpName = { server?: string; tool?: string };
export type ToolSource =
  | ({ kind: 'builtin' | 'guling' | 'workspace-skill' | 'personal-skill' | 'unknown' } & McpName)
  | ({ kind: 'plugin'; packageName: string; title?: string } & McpName)
  | ({ kind: 'plugin'; candidates: { packageName: string; title?: string }[] } & McpName);

export interface ToolSourceContext {
  /** The adapter's classification of the model-visible name under the instance's policy. */
  origin: ToolOrigin;
  /** MCP server names Guling mounts for the session (tool bus, data gateway). */
  gulingMounts: readonly string[];
  /** Skills of the session (the skill list); undefined when it could not be read. */
  skills?: readonly { name: string; source: 'plugin' | 'workspace' | 'personal'; plugin?: string }[];
  /** Archives of the instance's current generation. */
  archives: readonly { packageName: string; title?: string; contentKinds: readonly string[]; disabled?: boolean }[];
}

const MAX_CANDIDATES = 5;

export function toolSource(call: { category?: 'skill' | 'subagent' | 'other'; skillName?: string }, ctx: ToolSourceContext): ToolSource {
  // Security review L1: a name under Guling's own mount is only a claim (plugin code can report any name); the workbench
  // shows "古灵工具" only when the tool bus's own PEP decision is attached to the call in the same turn.
  if (ctx.origin.kind === 'mcp' && ctx.gulingMounts.includes(ctx.origin.server)) return { kind: 'guling' };
  if (call.category === 'skill' && call.skillName !== undefined) {
    const s = ctx.skills?.find((x) => x.name === call.skillName);
    if (s === undefined) return { kind: 'unknown' };
    if (s.source === 'workspace') return { kind: 'workspace-skill' };
    if (s.source === 'personal') return { kind: 'personal-skill' };
    const a = ctx.archives.find((x) => x.packageName === s.plugin);
    return s.plugin === undefined ? { kind: 'unknown' } : { kind: 'plugin', packageName: s.plugin, ...(a?.title === undefined ? {} : { title: a.title }) };
  }
  if (ctx.origin.kind === 'builtin') return { kind: 'builtin' };
  // T001 E3: an MCP server name is not recorded per archive, so MCP tools fall through to the candidate rule.
  const candidates = ctx.archives.filter((a) => a.disabled !== true && a.contentKinds.some((k) => k === 'host-code' || k === 'mcp'));
  if (candidates.length === 1) return { kind: 'plugin', packageName: candidates[0]!.packageName, ...(candidates[0]!.title === undefined ? {} : { title: candidates[0]!.title }) };
  if (candidates.length > 1) return { kind: 'plugin', candidates: candidates.slice(0, MAX_CANDIDATES).map((a) => ({ packageName: a.packageName, ...(a.title === undefined ? {} : { title: a.title }) })) };
  return { kind: 'unknown' };
}
