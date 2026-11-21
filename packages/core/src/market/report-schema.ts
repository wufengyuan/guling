// Strict validation of the intake sandbox's report (spec 041 design 3 / 4.4): unknown keys, types, lengths and counts.
// The report comes from untrusted code's neighbourhood: anything off is `intake-report-invalid` (never repaired).
import { SKILL_BODIES_TOTAL_BYTES, SKILL_BODY_MAX_BYTES, type IntakeReport } from './types.ts';

export const REPORT_MAX_BYTES = 8 * 1024 * 1024;
export const MAX_FINDINGS = 50_000;
export const MAX_FILES = 20_000;
export const MAX_PACKAGES = 2_000;

export class ReportInvalid extends Error {}

const fail = (where: string): never => {
  throw new ReportInvalid(`intake report invalid at ${where}`);
};
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
function keys(v: unknown, where: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!isObj(v)) return fail(where);
  for (const k of Object.keys(v)) if (!required.includes(k) && !optional.includes(k)) fail(`${where}.${k}`);
  for (const k of required) if (!(k in v)) fail(`${where}.${k}`);
  return v;
}
const str = (v: unknown, where: string, max: number, re?: RegExp): string => (typeof v === 'string' && v.length <= max && (re === undefined || re.test(v)) ? v : fail(where));
const int = (v: unknown, where: string, max = Number.MAX_SAFE_INTEGER): number => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max ? (v as number) : fail(where));
const bool = (v: unknown, where: string): boolean => (typeof v === 'boolean' ? v : fail(where));
function arr<T>(v: unknown, where: string, max: number, each: (x: unknown, w: string) => T): T[] {
  if (!Array.isArray(v) || v.length > max) return fail(where);
  return v.map((x, i) => each(x, `${where}[${i}]`));
}
const HEX64 = /^[0-9a-f]{64}$/;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const NPM = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const VERSION = /^[0-9A-Za-z.+-]{1,64}$/;
const CODE = /^[a-z][a-z0-9-]{1,48}$/;
const HINT_KINDS = ['executable', 'dsh-client', 'dsh-commands', 'network-address', 'child-process', 'node-vm', 'kernel-import', 'build-script', 'unscannable', 'bundled-code'];

/** Parses and validates the raw stdout of the scan sandbox. */
export function parseIntakeReport(raw: string | Buffer): IntakeReport {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');
  if (Buffer.byteLength(text) > REPORT_MAX_BYTES) fail('size');
  let v: unknown;
  try {
    v = JSON.parse(text, (k, x) => (k === '__proto__' || k === 'constructor' || k === 'prototype' ? fail(`key ${k}`) : x));
  } catch (error) {
    if (error instanceof ReportInvalid) throw error;
    fail('json');
  }
  const r = keys(v, 'report', ['format', 'archiveSha256', 'root', 'rejects', 'packages', 'findings', 'redactedPaths', 'classification', 'hints', 'display', 'files'], ['dataDeclaration', 'dataDeclarationError', 'bundlePatches']);
  if (r.format !== 1) fail('format');
  const out: IntakeReport = {
    format: 1,
    archiveSha256: str(r.archiveSha256, 'archiveSha256', 64, HEX64),
    root: r.root === null ? null : (() => {
      const o = keys(r.root, 'root', ['name', 'version']);
      return { name: str(o.name, 'root.name', 214, NPM), version: str(o.version, 'root.version', 64, VERSION) };
    })(),
    rejects: arr(r.rejects, 'rejects', 1000, (x, w) => {
      const o = keys(x, w, ['code'], ['package', 'path']);
      return { code: str(o.code, `${w}.code`, 48, CODE), ...(o.package !== undefined ? { package: int(o.package, `${w}.package`, MAX_PACKAGES) } : {}), ...(o.path !== undefined ? { path: str(o.path, `${w}.path`, 1024) } : {}) };
    }),
    packages: arr(r.packages, 'packages', MAX_PACKAGES, (x, w) => {
      const o = keys(x, w, ['name', 'version', 'integrity', 'file', 'offset', 'length', 'hasInstallScript', 'installScripts', 'dependencies', 'bundled', 'declaresBundle'], ['engines', 'loadable']);
      let engines: Record<string, string> | undefined;
      if (o.engines !== undefined) {
        if (!isObj(o.engines) || Object.keys(o.engines).length > 16) fail(`${w}.engines`);
        engines = Object.create(null) as Record<string, string>;
        for (const [k, val] of Object.entries(o.engines as Record<string, unknown>)) engines[str(k, `${w}.engines`, 32, /^[a-z0-9._-]{1,32}$/)] = str(val, `${w}.engines.${k}`, 128);
      }
      const deps = keys(o.dependencies, `${w}.dependencies`, [], ['dependencies', 'optionalDependencies', 'peerDependencies']);
      const depOut: Record<string, Record<string, string>> = {};
      for (const [field, m] of Object.entries(deps)) {
        if (!isObj(m) || Object.keys(m).length > 1000) fail(`${w}.dependencies.${field}`);
        const entries: Record<string, string> = Object.create(null) as Record<string, string>;
        for (const [n, s] of Object.entries(m as Record<string, unknown>)) entries[str(n, `${w}.dep`, 214, NPM)] = str(s, `${w}.dep.${n}`, 256);
        depOut[field] = entries;
      }
      return {
        name: str(o.name, `${w}.name`, 214, NPM), version: str(o.version, `${w}.version`, 64, VERSION), integrity: str(o.integrity, `${w}.integrity`, 100, INTEGRITY),
        file: str(o.file, `${w}.file`, 300, /^[A-Za-z0-9._~@+-]+\.tgz$/), offset: int(o.offset, `${w}.offset`, 64 * 1024 * 1024), length: int(o.length, `${w}.length`, 64 * 1024 * 1024),
        hasInstallScript: bool(o.hasInstallScript, `${w}.hasInstallScript`), installScripts: arr(o.installScripts, `${w}.installScripts`, 4, (s, ww) => str(s, ww, 20, /^(preinstall|install|postinstall|binding\.gyp)$/)),
        dependencies: depOut, bundled: arr(o.bundled, `${w}.bundled`, 1000, (s, ww) => str(s, ww, 214, NPM)), declaresBundle: bool(o.declaresBundle, `${w}.declaresBundle`),
        ...(engines !== undefined ? { engines } : {}),
        ...(o.loadable !== undefined ? { loadable: bool(o.loadable, `${w}.loadable`) } : {}),
      };
    }),
    findings: arr(r.findings, 'findings', MAX_FINDINGS, (x, w) => {
      const o = keys(x, w, ['package', 'location', 'path', 'rule', 'count']);
      return { package: int(o.package, `${w}.package`, MAX_PACKAGES), location: str(o.location, `${w}.location`, 8, /^(content|path|string)$/) as 'content', path: str(o.path, `${w}.path`, 1024), rule: str(o.rule, `${w}.rule`, 64, /^[A-Za-z0-9._:-]{1,64}$/), count: int(o.count, `${w}.count`) };
    }),
    redactedPaths: arr(r.redactedPaths, 'redactedPaths', MAX_FINDINGS, (x, w) => {
      const o = keys(x, w, ['placeholder', 'hmac']);
      return { placeholder: str(o.placeholder, `${w}.placeholder`, 40, /^<redacted-path-\d{1,6}>$/), hmac: str(o.hmac, `${w}.hmac`, 64, HEX64) };
    }),
    classification: (() => {
      const o = keys(r.classification, 'classification', ['executable', 'reasons', 'hasSkills', 'skills', 'contentKinds']);
      return {
        executable: bool(o.executable, 'classification.executable'), reasons: arr(o.reasons, 'classification.reasons', 200, (s, w) => str(s, w, 300)),
        hasSkills: bool(o.hasSkills, 'classification.hasSkills'),
        skills: (() => {
          let total = 0;
          return arr(o.skills, 'classification.skills', 200, (x, w) => {
            const s = keys(x, w, ['name', 'description'], ['body', 'bodyOmitted']);
            if (s.body !== undefined && s.bodyOmitted !== undefined) fail(`${w}.body`);
            const body = s.body === undefined ? undefined : str(s.body, `${w}.body`, SKILL_BODY_MAX_BYTES);
            // Spec 042: the per-version body budget is checked here again (security review M3d).
            if (body !== undefined && (Buffer.byteLength(body) > SKILL_BODY_MAX_BYTES || (total += Buffer.byteLength(body)) > SKILL_BODIES_TOTAL_BYTES)) fail(`${w}.body`);
            return {
              name: str(s.name, `${w}.name`, 64), description: str(s.description, `${w}.description`, 1024),
              ...(body === undefined ? {} : { body }),
              ...(s.bodyOmitted === undefined ? {} : { bodyOmitted: str(s.bodyOmitted, `${w}.bodyOmitted`, 20, /^(too-large|not-utf8|sensitive|budget)$/) as 'too-large' }),
            };
          });
        })(),
        contentKinds: arr(o.contentKinds, 'classification.contentKinds', 6, (s, w) => str(s, w, 20, /^(host-code|mcp|skill|preset|browser-module|native)$/)),
      };
    })(),
    hints: arr(r.hints, 'hints', 5000, (x, w) => {
      const o = keys(x, w, ['kind', 'package'], ['path', 'detail']);
      const kind = str(o.kind, `${w}.kind`, 20);
      if (!HINT_KINDS.includes(kind)) fail(`${w}.kind`);
      return { kind: kind as IntakeReport['hints'][number]['kind'], package: int(o.package, `${w}.package`, MAX_PACKAGES), ...(o.path !== undefined ? { path: str(o.path, `${w}.path`, 1024) } : {}), ...(o.detail !== undefined ? { detail: str(o.detail, `${w}.detail`, 300) } : {}) };
    }),
    display: (() => {
      const o = keys(r.display, 'display', ['readme', 'icon']);
      return {
        readme: o.readme === null ? null : str(o.readme, 'display.readme', 64 * 1024),
        icon: o.icon === null ? null : (() => {
          const i = keys(o.icon, 'display.icon', ['type', 'base64']);
          return { type: str(i.type, 'display.icon.type', 3, /^(png|svg)$/) as 'png' | 'svg', base64: str(i.base64, 'display.icon.base64', 350_000, /^[A-Za-z0-9+/]*={0,2}$/) };
        })(),
      };
    })(),
    files: arr(r.files, 'files', MAX_FILES, (x, w) => {
      const o = keys(x, w, ['package', 'path', 'size', 'sha256']);
      return { package: int(o.package, `${w}.package`, MAX_PACKAGES), path: str(o.path, `${w}.path`, 1024), size: int(o.size, `${w}.size`, 64 * 1024 * 1024), sha256: str(o.sha256, `${w}.sha256`, 64, HEX64) };
    }),
  };
  for (const f of [...out.findings, ...out.files, ...out.hints]) if (f.package >= Math.max(out.packages.length, 1)) fail('package index');
  if (r.bundlePatches !== undefined) {
    out.bundlePatches = arr(r.bundlePatches, 'bundlePatches', 16 * MAX_PACKAGES, (x, w) => {
      const o = keys(x, w, ['package', 'path']);
      return { package: int(o.package, `${w}.package`, MAX_PACKAGES), path: str(o.path, `${w}.path`, 1024) };
    });
    for (const f of out.bundlePatches) if (f.package >= Math.max(out.packages.length, 1)) fail('package index');
  }
  // Spec 044: the declaration is opaque here (bounded size); parseDataDeclaration validates it strictly.
  if (r.dataDeclaration !== undefined) {
    if (Buffer.byteLength(JSON.stringify(r.dataDeclaration)) > 65_536) fail('dataDeclaration');
    out.dataDeclaration = r.dataDeclaration;
  }
  if (r.dataDeclarationError !== undefined) {
    if (r.dataDeclarationError !== 'too-large' && r.dataDeclarationError !== 'not-json') fail('dataDeclarationError');
    out.dataDeclarationError = r.dataDeclarationError as 'too-large' | 'not-json';
  }
  return out;
}
