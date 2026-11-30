// Spec 051 revision (2026-11-29): a third-party DSH plugin's settings page, saved per member and plugin.
// The plugin saves inside the member's own sandbox, where the instance applies the values and records them; the server
// reads the record through the app tunnel after the member's plugin requests (path and record shape from the kernel
// adapter's `pluginSettings` facet), checks it again here and stores it; the next start writes it into the last patch layer
// (`InstanceComposition.pluginConfigs`). Nothing here is a credential: a typed key or a secret-like value is refused, model
// endpoint keys are stored empty (the adapter points them at the gateway). The record is untrusted (anything in the
// member's sandbox can answer the tunnel): rows are bound to the instance's own plugins and their reference rows.
import type { CompositionPolicy, KernelRow, McpServerDef, PluginRowConfig } from '@guling/kernel-port';
import { sensitiveFindings } from './workspace.ts';

/** One row's stored config (JSON text) and all rows written into one launch (the patch file is at most 64 KiB). */
export const PLUGIN_CONFIG_MAX_BYTES = 16 * 1024;
export const PLUGIN_CONFIGS_MAX_BYTES = 32 * 1024;

const PKG_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const ROW_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
/** Plugin-ecosystem convention for an OpenAI-compatible endpoint (`baseURL`, `verifyBaseURL`, `base_url`). */
const ENDPOINT_KEY = /^(.*?)(base_url|baseurl)$/i;
// Credential refusal policy (any depth, key names case-insensitive; the instance applies the same rule before applying).
const API_KEY = /api[-_]?key$/i;
const SECRET_KEY = /(?:passphrase|password|passwd|secret|credential|authorization|bearer|private[-_]?key|access[-_]?key)$/i;
const TOKEN_KEY = /token$/i;
const SECRET_VALUE = /^\s*(?:(?:sk|ak|pk|rk)-[A-Za-z0-9_-]{16,}|Bearer\s+\S{8,})/i;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface PluginSettingsRecord {
  packageName: string;
  rowId: string;
  packageVersion: string;
  config: Record<string, unknown>;
}

export interface PluginSettingsStore {
  /** The member's saved rows of these packages. */
  list(tenantId: string, memberId: string, packageNames: readonly string[]): Promise<PluginSettingsRecord[]>;
  /** Insert or replace one row; true when the stored config changed. */
  put(tenantId: string, memberId: string, r: PluginSettingsRecord): Promise<boolean>;
  /** The member used the instance through a plugin's interface just now (model turn window, migration 0066). */
  touchApp(tenantId: string, instanceId: string): Promise<void>;
}

function plain(v: unknown, depth = 0): boolean {
  if (depth > 16) return false;
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.length <= 10_000 && v.every((x) => plain(x, depth + 1));
  if (typeof v !== 'object' || Object.getPrototypeOf(v) !== Object.prototype) return false;
  return Object.entries(v).every(([k, x]) => !PROTOTYPE_KEYS.has(k) && plain(x, depth + 1));
}

const empty = (v: unknown) => v === '' || v === null || v === undefined || v === false;

function credentialIn(value: unknown, depth = 0): boolean {
  if (depth > 16) return false;
  if (typeof value === 'string') return SECRET_VALUE.test(value);
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((x) => credentialIn(x, depth + 1));
  return Object.entries(value).some(([k, v]) => ((API_KEY.test(k) || SECRET_KEY.test(k)) && !empty(v)) || (TOKEN_KEY.test(k) && typeof v === 'string' && v !== '') || credentialIn(v, depth + 1));
}

export type PluginConfigVerdict = { ok: true; config: Record<string, unknown> } | { ok: false; reason: 'shape' | 'too-large' | 'credential' | 'sensitive' };

/**
 * The server's own check of a recorded config (the instance already did the same; the sandbox is the member's trust domain,
 * not Guling's): plain JSON data without prototype keys, ≤ 16 KiB; no credential at any depth (empty top-level API key
 * values are dropped, anything else is refused); model endpoint keys stored empty; no sensitive data.
 */
export function checkPluginConfig(config: unknown): PluginConfigVerdict {
  if (config === null || typeof config !== 'object' || Array.isArray(config) || !plain(config)) return { ok: false, reason: 'shape' };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config as Record<string, unknown>)) {
    if (ENDPOINT_KEY.test(k) && typeof v === 'string') out[k] = '';
    else if (!(API_KEY.test(k) && empty(v))) out[k] = v;
  }
  if (credentialIn(out)) return { ok: false, reason: 'credential' };
  const text = JSON.stringify(out);
  if (Buffer.byteLength(text) > PLUGIN_CONFIG_MAX_BYTES) return { ok: false, reason: 'too-large' };
  if (sensitiveFindings(text).length > 0) return { ok: false, reason: 'sensitive' };
  return { ok: true, config: out };
}

export function validRecord(r: PluginSettingsRecord): boolean {
  return PKG_RE.test(r.packageName) && ROW_RE.test(r.rowId) && VERSION_RE.test(r.packageVersion) && checkPluginConfig(r.config).ok;
}

/** The parts of an archive reference `pluginConfigsFor` reads (reference rows, MCP and data rows per kernel version). */
export interface PluginConfigArchive {
  root: { name: string; version: string };
  referenceRows?: Record<string, Partial<Record<CompositionPolicy, KernelRow[]>> & { prepareFails?: boolean }>;
  mcpServers?: Record<string, McpServerDef[]>;
  dataServers?: { row: string; serverName: string }[];
}

/**
 * The saved configs that enter a composition (fail closed): rows the archive's reference preparation attributes to its own
 * package under this kernel version and policy (no reference → none), never a base row, an MCP server row or a data row,
 * re-checked and admissible for the kernel (`pluginSettings.admissible`), unique by row id, within the launch budget;
 * sorted by row id.
 */
export function pluginConfigsFor(records: readonly PluginSettingsRecord[], plugins: readonly PluginConfigArchive[], kernelVersion: string, policy: CompositionPolicy, baseRows: ReadonlySet<string>, admissible: (config: unknown) => boolean): PluginRowConfig[] {
  const out: PluginRowConfig[] = [];
  let total = 0;
  for (const r of [...records].toSorted((a, b) => (a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : 0))) {
    if (baseRows.has(r.rowId) || out.some((o) => o.rowId === r.rowId)) continue;
    const p = plugins.find((x) => x.root.name === r.packageName);
    if (p === undefined) continue;
    const ref = p.referenceRows?.[kernelVersion]?.[policy];
    if (ref === undefined || !ref.some((row) => row.id === r.rowId && row.bundle === r.packageName)) continue;
    if ((p.mcpServers?.[kernelVersion] ?? []).some((m) => m.rowId === r.rowId) || (p.dataServers ?? []).some((d) => d.row === r.rowId)) continue;
    const v = checkPluginConfig(r.config);
    if (!v.ok || !admissible(v.config)) continue;
    const size = Buffer.byteLength(JSON.stringify(v.config));
    if (total + size > PLUGIN_CONFIGS_MAX_BYTES) continue;
    total += size;
    out.push({ rowId: r.rowId, config: v.config });
  }
  return out;
}
