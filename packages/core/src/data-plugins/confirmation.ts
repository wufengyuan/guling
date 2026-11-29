// Tool confirmation (spec 044 design 2.3, AC2, AC5): signatures over what the running server lists, confirmations that
// may only tighten the declaration, carry-over between versions of one install, role ceilings and narrowings, and the
// bus descriptor of a confirmed data tool. Pure functions.
import { createHash } from 'node:crypto';
import type { HashFn } from '@guling/crypto';
import { canonicalJson } from '../audit.ts';
import { metadataProblem, type GuardOptions } from '../injection-guard.ts';
import { DATA_LEVELS, toolMetaProblem, type DataLevel, type ToolDescriptor } from '../tool-policy.ts';
import type { DataToolDecl, Purpose, ResultFormat, ScopeSupport } from './declaration.ts';

export const MAX_DESCRIPTION_BYTES = 2 * 1024;
export const MAX_INPUT_SCHEMA_BYTES = 16 * 1024;

export interface ObservedTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/**
 * The suite's hash (hex) of the canonical JSON of (name, description, inputSchema) — spec 021 table A A7 (SHA-256 intl,
 * SM3 sm). The runner (observed signature) and core (confirmation) must use the same suite.
 */
export function toolSignature(t: ObservedTool, hash: HashFn): string {
  return hash.hex(Buffer.from(canonicalJson({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? {} }), 'utf8'));
}

/** Why an observed tool cannot be confirmed (blocked), or undefined. */
export function observedToolProblem(t: ObservedTool, opts: GuardOptions = {}): 'tool-metadata-too-large' | 'tool-blocked' | undefined {
  let schemaBytes: number;
  try {
    schemaBytes = Buffer.byteLength(JSON.stringify(t.inputSchema ?? {}));
  } catch {
    return 'tool-metadata-too-large';
  }
  if (Buffer.byteLength(t.description ?? '') > MAX_DESCRIPTION_BYTES || schemaBytes > MAX_INPUT_SCHEMA_BYTES) return 'tool-metadata-too-large';
  return metadataProblem({ title: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? {} }, opts) === undefined ? undefined : 'tool-blocked';
}

export interface Confirmation {
  level: DataLevel;
  purposes: Purpose[];
  fieldLevels?: Record<string, DataLevel>;
  identifiers?: Record<string, string>;
  handleParams?: Record<string, string>;
  scopeSupport: ScopeSupport;
  claimsAccepted?: boolean;
}

const rank = (l: unknown) => (DATA_LEVELS as readonly unknown[]).indexOf(l);

/** Field-by-field "only tighter" (design 2.3): the first loosened field name, `write-unsupported`, or undefined. */
export function confirmationProblem(declared: DataToolDecl, c: Confirmation): string | undefined {
  if (declared.kind === 'write') return 'write-unsupported';
  if (rank(c.level) < 0 || rank(c.level) < rank(declared.level)) return 'level';
  if (toolMetaProblem({ kind: 'read', level: c.level, fieldLevels: c.fieldLevels, identifiers: c.identifiers, handleParams: c.handleParams }) !== undefined) return 'invalid';
  for (const [path, l] of Object.entries(declared.fieldLevels ?? {})) {
    const confirmed = c.fieldLevels?.[path];
    if (confirmed === undefined || rank(confirmed) < rank(l)) return 'fieldLevels';
  }
  if (!Array.isArray(c.purposes) || c.purposes.length === 0 || c.purposes.some((p) => !declared.purposes.includes(p))) return 'purposes';
  for (const [k, v] of Object.entries(declared.identifiers ?? {})) if (c.identifiers?.[k] !== v) return 'identifiers';
  for (const [k, v] of Object.entries(declared.handleParams ?? {})) if (c.handleParams?.[k] !== v) return 'handleParams';
  if (declared.scopeSupport === 'none' && c.scopeSupport !== 'none') return 'scopeSupport';
  if (c.scopeSupport !== 'none' && c.scopeSupport !== 'claims') return 'scopeSupport';
  if (c.claimsAccepted === true && c.scopeSupport !== 'claims') return 'claimsAccepted';
  return undefined;
}

/** Carry-over (design 2.3): only between versions of the same install, declaration and signature unchanged. */
export function carriesOver(prev: { installId: string; declared: unknown; signature: string | null; confirmed: unknown }, next: { installId: string; declared: unknown; signature: string | null }): boolean {
  return prev.installId === next.installId && prev.confirmed !== null && prev.confirmed !== undefined && prev.signature !== null && prev.signature === next.signature && canonicalJson(prev.declared) === canonicalJson(next.declared);
}

/**
 * Effective roles of a space (security L7): `null` means "not limited"; an empty array or an empty intersection denies
 * every role; the result is ceiling ∩ narrowing. Returns null for "all roles".
 */
export function effectiveRoles(ceiling: readonly string[] | null | undefined, roles: readonly string[] | null | undefined): string[] | null {
  const c = ceiling ?? null;
  const r = roles ?? null;
  if (c === null && r === null) return null;
  if (c === null) return [...r!];
  if (r === null) return [...c];
  return c.filter((x) => r.includes(x));
}

/** Whether a caller with `callerRoles` may use the tool under the space's effective roles. */
export const rolesAllow = (effective: readonly string[] | null, callerRoles: readonly string[]): boolean => effective === null || callerRoles.some((r) => effective.includes(r));

/** Role names a tool rule may hold (the space roles' pattern). */
export const TOOL_ROLE_NAME = /^[a-z][a-z0-9_]{0,31}$/;
export const TOOL_ROLES_MAX = 16;

/**
 * Spec 056 P1: a data tool's role rule on top of the space's effective roles. `toolRoles` null = no rule (the space's
 * effective roles unchanged); an array narrows them (intersection, so a rule never widens the ceiling or the narrowing);
 * anything else (absent, malformed) returns undefined, which callers treat as "no role allowed" (fail closed).
 */
export function toolEffectiveRoles(spaceEffective: readonly string[] | null, toolRoles: unknown): string[] | null | undefined {
  if (toolRoles === null) return spaceEffective === null ? null : [...spaceEffective];
  if (!Array.isArray(toolRoles) || toolRoles.length > TOOL_ROLES_MAX || !toolRoles.every((r) => typeof r === 'string' && TOOL_ROLE_NAME.test(r))) return undefined;
  const rule = toolRoles as string[];
  return spaceEffective === null ? [...rule] : spaceEffective.filter((r) => rule.includes(r));
}

/**
 * A space role PUT (design 2.3): tenant admins write the ceiling (and may write roles), space owners only roles within the
 * ceiling. Omitted fields keep their value; lowering the ceiling intersects the stored roles. Returns the new pair or a
 * problem code.
 */
export function nextSpaceRoles(current: { ceiling: string[] | null; roles: string[] | null }, put: { ceilingRoles?: string[] | null; roles?: string[] | null }, actor: 'tenant-admin' | 'space-owner'): { ceiling: string[] | null; roles: string[] | null; narrowedByCeiling: boolean } | { problem: 'forbidden' | 'roles-invalid' } {
  if (actor === 'space-owner' && put.ceilingRoles !== undefined) return { problem: 'forbidden' };
  const ceiling = put.ceilingRoles !== undefined ? (put.ceilingRoles === null ? null : [...new Set(put.ceilingRoles)].toSorted()) : current.ceiling;
  let roles = put.roles !== undefined ? (put.roles === null ? null : [...new Set(put.roles)].toSorted()) : current.roles;
  let narrowedByCeiling = false;
  if (put.roles !== undefined && roles !== null && ceiling !== null && roles.some((r) => !ceiling.includes(r))) return { problem: 'roles-invalid' };
  if (put.roles === undefined && roles !== null && ceiling !== null && roles.some((r) => !ceiling.includes(r))) {
    roles = roles.filter((r) => ceiling.includes(r));
    narrowedByCeiling = true;
  }
  return { ceiling, roles, narrowedByCeiling };
}

/** Bus-side information of a confirmed data tool (never part of the PDP input). */
export interface DataToolRef {
  installId: string;
  archiveSha256: string;
  server: string;
  mountId: string;
  purposes: Purpose[];
  scopeSupport: ScopeSupport;
  claimsAccepted: boolean;
  resultFormat: ResultFormat;
  sandboxKey: string;
  runnerId: string;
  /** The running server's listed name, description and input schema (what the model sees). */
  observed: ObservedTool;
  /** The confirmed (= observed) tool signature, hex; compared with the running server's on every list and call. */
  signature?: string;
  /**
   * Spec 056 P1: the tool's role rule (`data_tool_role_rules`): null = no rule, an array = only these roles (within the
   * space's effective roles). Required so every descriptor source states it; a malformed value refuses every role.
   */
  toolRoles: string[] | null;
}

export type DataToolDescriptor = ToolDescriptor & { data: DataToolRef };

/** Bus internal name of a data tool: audit, the PDP allowlist entry and preset snapshots use it; never shown to the model. */
export const dataToolInternalName = (mountId: string, tool: string) => `dp.${mountId}.${tool}`;
/**
 * Handle namespace of a data plugin install (ADR-0019): `dp-` + the first 24 hex digits (96 bits) of SHA-256(install id), so
 * it fits the handle table's namespace rule (connector part ≤ 31 characters) and stays distinct per install.
 */
export const dataHandleNamespace = (installId: string) => `dp-${createHash('sha256').update(installId).digest('hex').slice(0, 24)}`;

/** The descriptor of a confirmed data tool (design 2.3): confirmed level and field declarations, kind read. */
export function toolDescriptorOf(declared: DataToolDecl, confirmed: Confirmation, ref: Omit<DataToolRef, 'purposes' | 'scopeSupport' | 'claimsAccepted' | 'resultFormat'>): DataToolDescriptor {
  return {
    name: dataToolInternalName(ref.mountId, declared.name),
    connector: dataHandleNamespace(ref.installId),
    // Spec 024 AC27: a data plugin (runner without outbound network, only to its pinned sources) is an in-domain connector.
    connectorInDomain: true,
    tool: declared.name,
    title: declared.name,
    kind: 'read',
    level: confirmed.level,
    ...(confirmed.fieldLevels !== undefined && Object.keys(confirmed.fieldLevels).length > 0 ? { fieldLevels: confirmed.fieldLevels } : {}),
    ...(confirmed.identifiers !== undefined && Object.keys(confirmed.identifiers).length > 0 ? { identifiers: confirmed.identifiers } : {}),
    ...(confirmed.handleParams !== undefined && Object.keys(confirmed.handleParams).length > 0 ? { handleParams: confirmed.handleParams } : {}),
    data: { ...ref, purposes: confirmed.purposes, scopeSupport: confirmed.scopeSupport, claimsAccepted: confirmed.claimsAccepted === true && confirmed.scopeSupport === 'claims', resultFormat: declared.resultFormat },
  };
}
