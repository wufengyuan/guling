// Spec 051 revision (2026-11-29): the kernel side of a plugin's saved settings — the record Guling's config-editor shim
// (`host-plugins/guling-config-editor.mjs`) serves on the sandbox web server, and whether a saved config may enter Guling's
// last patch layer without the row being restricted at verify (spec 050 step 4: a mapping below a row's config with an
// `id`, or a `name` that is not a bare, non-kernel, non-built-in specifier, would make the plugin row restricted and the
// instance refuse to start). The record is untrusted (anything in the member's sandbox can answer the tunnel).
import { foreignSpecifier, packageOf, type RowPackageRule } from './dump-config.ts';

/** The shim's record route (Guling's own loopback path; plugin frames cannot request `/__guling/`). */
export const PLUGIN_SETTINGS_RECORD_PATH = '/__guling/plugin-config';
/** DSH's loader evaluates a config value `{ __jsExpr }` (`!!js`); a saved config never carries one. */
const EXPR_KEY = '__jsExpr';
const FORBIDDEN_KEYS = new Set([EXPR_KEY, '__proto__', 'constructor', 'prototype']);
const ROW_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PKG_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

/** The rows of the shim's record `{ rows: [{ id, name, config }] }`: plugin rows only (never a kernel package or a Guling row). */
export function parseSettingsRecord(body: unknown, kernelScope: RegExp): { rowId: string; packageName: string; config: unknown }[] {
  const rows = body !== null && typeof body === 'object' && Array.isArray((body as { rows?: unknown }).rows) ? (body as { rows: unknown[] }).rows : [];
  const out: { rowId: string; packageName: string; config: unknown }[] = [];
  for (const x of rows.slice(0, 64)) {
    if (x === null || typeof x !== 'object') continue;
    const r = x as Record<string, unknown>;
    if (typeof r.id !== 'string' || !ROW_RE.test(r.id) || r.id.startsWith('guling-') || typeof r.name !== 'string' || r.name.length > 300 || /^[a-z][a-z0-9+.-]*:/i.test(r.name)) continue;
    const packageName = packageOf(r.name);
    if (!PKG_RE.test(packageName) || kernelScope.test(packageName)) continue;
    out.push({ rowId: r.id, packageName, config: r.config });
  }
  return out;
}

/**
 * Whether a saved (plain JSON) config may enter the last layer: no expression or prototype key anywhere; below the top
 * level, no mapping with an `id`, and every `name` a literal bare specifier outside the kernel scope, the kernel's install
 * tree and the Node built-ins (spec 050 step 4 for a row loading the plugin's own code).
 */
export function configAdmissible(config: unknown, rule: Pick<RowPackageRule, 'kernelScope' | 'kernelTreePackages'>): boolean {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return false;
  let budget = 50_000;
  const walk = (v: unknown, depth: number, top: boolean): boolean => {
    if (--budget < 0 || depth > 32) return false;
    if (v === null || typeof v !== 'object') return true;
    if (Array.isArray(v)) return v.every((x) => walk(x, depth + 1, false));
    const o = v as Record<string, unknown>;
    if (Object.keys(o).some((k) => FORBIDDEN_KEYS.has(k))) return false;
    if (!top && Object.hasOwn(o, 'id')) return false;
    if (!top && Object.hasOwn(o, 'name') && (typeof o.name !== 'string' || foreignSpecifier(o.name, rule))) return false;
    return Object.values(o).every((x) => walk(x, depth + 1, false));
  };
  return walk(config, 0, true);
}
