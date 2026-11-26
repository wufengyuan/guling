// Process 1 of an intake `scan` sandbox (spec 041 design 4.3; rewritten from the PX-E11 prototype
// `experiments/px-gates-b/sandbox/intake.mjs` with ADR-0047's "规格不得照搬" fixes). No network, no credential; reads only
// the job directory (`GULING_INTAKE_DIR`, default /in): `archive`, `formats.json`, `path-hmac.key`. Writes one JSON report
// to stdout (≤ 8 MiB) and nothing else. Any unexpected failure: exit 2 and a reason code line only — never exception text.
// Core code (classification, archive helpers, display checks, the egress detector) is a read-only copy in the sandbox root
// (`GULING_CORE_DIR`, default /opt/guling/core); this script never imports the host's code.
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { gunzipSync } from 'node:zlib';

const CORE = process.env.GULING_CORE_DIR ?? '/opt/guling/core';
const DIR = process.env.GULING_INTAKE_DIR ?? '/in';
const ARCHIVE_MAX = Math.min(Number(process.env.MARKET_ARCHIVE_MAX_BYTES ?? 67_108_864) || 67_108_864, 67_108_864);
const PACKAGE_MAX = 16 * 1024 * 1024;
const UNPACKED_MAX = 64 * 1024 * 1024;
const FILES_MAX = 20_000;
const FINDINGS_MAX = 50_000;
const REPORT_MAX = 8 * 1024 * 1024;
/** Spec 042 (design 3.5): SKILL.md bodies, each ≤ 64 KiB and ≤ 1 MiB per version (security review M3d). */
const SKILL_BODY_MAX = 65_536;
const SKILL_BODIES_TOTAL = 1_048_576;

class Abort extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Untrusted JSON: any `__proto__` / `constructor` / `prototype` key at any level rejects; objects are copied prototype-free. */
function safeJson(text: string): Json {
  let unsafe = false;
  const parsed = JSON.parse(text, (k, v) => {
    if (UNSAFE_KEYS.has(k)) unsafe = true;
    return v;
  }) as unknown;
  if (unsafe) throw new Abort('unsafe-json-key');
  const copy = (v: unknown): Json => {
    if (Array.isArray(v)) return v.map(copy);
    if (v !== null && typeof v === 'object') {
      const o = Object.create(null) as Obj;
      for (const k of Object.keys(v)) {
        if (UNSAFE_KEYS.has(k)) throw new Abort('unsafe-json-key');
        o[k] = copy((v as Record<string, unknown>)[k]);
      }
      return o;
    }
    return v as Json;
  };
  return copy(parsed);
}
const isObj = (v: Json | undefined): v is Obj => v !== null && v !== undefined && typeof v === 'object' && !Array.isArray(v);
const str = (v: Json | undefined): string | undefined => (typeof v === 'string' ? v : undefined);

interface Entry {
  path: string;
  type: string;
  offset: number;
  size: number;
}

const zero = (b: Buffer) => b.every((x) => x === 0);
const afterNul = (b: Buffer) => {
  const i = b.indexOf(0);
  return i < 0 || zero(b.subarray(i));
};
/** Octal digits, then only NUL / space padding (at least one terminator unless all digits); `zeroOrEmpty`: value 0 or all NUL. */
function octalField(b: Buffer, zeroOrEmpty = false): boolean {
  const t = b.toString('latin1');
  if (zeroOrEmpty && zero(b)) return true;
  const m = /^([0-7]+)([ \0]*)$/.exec(t);
  if (m === null || (m[2] === '' && t.length !== b.length)) return false;
  return !zeroOrEmpty || parseInt(m[1]!, 8) === 0;
}
function headerStrict(h: Buffer): boolean {
  if (!afterNul(h.subarray(0, 100)) || !afterNul(h.subarray(345, 500))) return false;
  if (![[100, 108], [124, 136], [136, 148]].every(([a, b]) => octalField(h.subarray(a, b)))) return false;
  // uid / gid: strict octal, or all NUL (read as 0) — some npm packers leave them empty (e.g. dsh-medical-pipeline
  // 0.1.3 on npm, 2026-11-26); an all-NUL field carries no byte of data, so every byte stays accounted for.
  if (![[108, 116], [116, 124]].every(([a, b]) => zero(h.subarray(a, b)) || octalField(h.subarray(a, b)))) return false;
  if (h.subarray(257, 263).toString('latin1') !== 'ustar\0' || h.subarray(263, 265).toString('latin1') !== '00') return false;
  if (!octalField(h.subarray(329, 337), true) || !octalField(h.subarray(337, 345), true)) return false;
  return zero(h.subarray(500, 512));
}
/**
 * Strict ustar reader: header checksums, regular files only, safe UTF-8 paths, no duplicates (after normalisation).
 * Security review M1 — every byte is accounted for: empty uname / gname / linkname, zero padding after each file, and
 * after the end the outer archive has exactly two zero blocks then EOF (a package tar: only zero bytes up to EOF).
 */
function readTar(buf: Buffer, rej: (code: string, path?: string) => void, mode: 'outer' | 'inner' = 'outer'): Entry[] {
  const out: Entry[] = [];
  const seen = new Set<string>();
  let off = 0;
  let ended = false;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (zero(h)) {
      ended = true;
      const rest = buf.subarray(off);
      if (mode === 'outer' ? rest.length !== 1024 || !zero(rest) : !zero(rest)) rej('tar-trailing-data');
      break;
    }
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
    const declared = parseInt(h.subarray(148, 156).toString('latin1').replace(/\0.*$/s, '').trim() || 'x', 8);
    if (declared !== sum) throw new Abort('tar-invalid');
    const rawName = h.subarray(0, 100);
    const rawPrefix = h.subarray(345, 500);
    const nameBytes = Buffer.concat([rawPrefix.subarray(0, Math.max(0, rawPrefix.indexOf(0) < 0 ? 155 : rawPrefix.indexOf(0))), rawPrefix[0] === 0 ? Buffer.alloc(0) : Buffer.from('/'), rawName.subarray(0, rawName.indexOf(0) < 0 ? 100 : rawName.indexOf(0))]);
    const path = nameBytes.toString('utf8');
    const type = String.fromCharCode(h[156]!);
    const size = parseInt(h.subarray(124, 136).toString('latin1').replace(/\0.*$/s, '').trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0 || off + 512 + size > buf.length) throw new Abort('tar-invalid');
    if (!zero(h.subarray(157, 257)) || !zero(h.subarray(265, 297)) || !zero(h.subarray(297, 329))) rej('tar-metadata', path);
    // Security re-review M1: no unread header byte — bytes after the name's / prefix's NUL are zero, numeric fields are
    // strict octal (digits, then only NUL or space; the forms node-tar / npm write), magic and version are POSIX ustar,
    // device numbers are zero or empty, bytes 500–511 are zero.
    if (!headerStrict(h)) rej('tar-header', path);
    const pad = buf.subarray(off + 512 + size, off + 512 + Math.ceil(size / 512) * 512);
    if (!zero(pad)) rej('tar-padding', path);
    off += 512;
    const display = path;
    if (!Buffer.from(path, 'utf8').equals(nameBytes)) rej('non-utf8-path');
    else if (type === '1' || type === '2') rej('link-entry', display);
    else if (type === '3' || type === '4' || type === '6') rej('device-entry', display);
    else if (type === '5') rej('directory-entry', display);
    else if (type !== '0' && type !== '\0') rej('unknown-entry', display);
    else if (path.startsWith('/') || path.split('/').some((s) => s === '..' || s === '.' || s === '')) rej('unsafe-path', display);
    // oxlint-disable-next-line no-control-regex -- control characters in a path are refused
    else if (/[\u0000-\u001f\u007f\\]/.test(path)) rej('unsafe-path');
    else if (Buffer.byteLength(path) > 255 || path.split('/').some((s) => Buffer.byteLength(s) > 255)) rej('path-too-long');
    else {
      const norm = path.normalize('NFC');
      if (seen.has(norm)) rej('duplicate-path', display);
      seen.add(norm);
      out.push({ path, type, offset: off, size });
    }
    off += Math.ceil(size / 512) * 512;
  }
  if (!ended) rej('tar-trailing-data');
  return out;
}

// ── Minimal semver (dependency closure) ─────────────────────────────────────────────────────────────────────────
type V = [number, number, number, string];
const parseV = (s: string): V | undefined => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? ''] : undefined;
};
const cmp = (a: V, b: V): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || (a[3] === b[3] ? 0 : a[3] === '' ? 1 : b[3] === '' ? -1 : a[3] < b[3] ? -1 : 1);
/** A partial version (`1`, `1.x`, `1.2.*`): the lower bound and how many parts are known. */
function partial(s: string): [V, number] | undefined {
  const m = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?$/.exec(s);
  if (!m) return undefined;
  const parts = [m[1], m[2], m[3]].map((x) => (x === undefined || /[xX*]/.test(x) ? undefined : Number(x)));
  const known = parts.findIndex((x) => x === undefined);
  const n = known < 0 ? 3 : known;
  return [[parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, m[4] ?? ''], n];
}

/** Conservative `satisfies`: anything not understood is unsatisfied (the closure check then rejects). */
function satisfies(version: string, range: string): boolean {
  const v = parseV(version);
  if (v === undefined) return false;
  return range.split('||').some((alt) => {
    const a = alt.trim();
    if (a === '' || a === '*' || a === 'x') return v[3] === '';
    const hy = /^(\S+)\s+-\s+(\S+)$/.exec(a);
    const comps: [string, V][] = [];
    const upper = (p: V, n: number): V => (n === 0 ? [Infinity, 0, 0, ''] : n === 1 ? [p[0] + 1, 0, 0, ''] : [p[0], p[1] + 1, 0, '']);
    const add = (op: string, s: string): boolean => {
      const p = partial(s);
      if (p === undefined) return false;
      const [lo, n] = p;
      if (op === '^') {
        comps.push(['>=', lo]);
        comps.push(['<', lo[0] > 0 || n < 2 ? [lo[0] + 1, 0, 0, ''] : lo[1] > 0 || n < 3 ? [0, lo[1] + 1, 0, ''] : [0, 0, lo[2] + 1, '']]);
      } else if (op === '~') {
        comps.push(['>=', lo]);
        comps.push(['<', n < 2 ? [lo[0] + 1, 0, 0, ''] : [lo[0], lo[1] + 1, 0, '']]);
      } else if (op === '' || op === '=') {
        if (n === 3) comps.push(['=', lo]);
        else {
          comps.push(['>=', lo]);
          comps.push(['<', upper(lo, n)]);
        }
      } else if (n === 3 || op === '>=' || op === '<') comps.push([op, lo]);
      else if (op === '>') comps.push(['>=', upper(lo, n)]);
      else if (op === '<=') comps.push(['<', upper(lo, n)]);
      else return false;
      return true;
    };
    if (hy) {
      if (!add('>=', hy[1]!)) return false;
      const p = partial(hy[2]!);
      if (p === undefined) return false;
      comps.push(p[1] === 3 ? ['<=', p[0]] : ['<', upper(p[0], p[1])]);
    } else {
      for (const tok of a.split(/\s+/)) {
        const m = /^(<=|>=|<|>|=|~|\^)?(.+)$/.exec(tok);
        if (!m || !add(m[1] ?? '', m[2]!)) return false;
      }
    }
    // A prerelease only satisfies a comparator set naming a prerelease of the same tuple (npm semantics, simplified).
    if (v[3] !== '' && !comps.some(([, c]) => c[3] !== '' && c[0] === v[0] && c[1] === v[1] && c[2] === v[2])) return false;
    return comps.every(([op, c]) => {
      const r = cmp(v, c);
      return op === '>=' ? r >= 0 : op === '>' ? r > 0 : op === '<' ? r < 0 : op === '<=' ? r <= 0 : r === 0;
    });
  });
}

/** Triples of a lock file (pnpm `resolution: {integrity: …}` or the fixture form `integrity: …`), section `packages:` only. */
function lockTriples(text: string): Set<string> | undefined {
  const out = new Set<string>();
  let inPackages = false;
  let key: string | undefined;
  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) {
      inPackages = /^packages:\s*$/.test(line);
      key = undefined;
      continue;
    }
    if (!inPackages) continue;
    const k = /^ {2}'?((?:@[^@\s/']+\/)?[^@\s/']+)@([^'\s:()]+)'?:\s*$/.exec(line);
    if (k) {
      key = `${k[1]}@${k[2]}`;
      continue;
    }
    const i = /integrity:\s*(sha512-[A-Za-z0-9+/]+=*)/.exec(line);
    if (i && key !== undefined) {
      out.add(`${key}#${i[1]}`);
      key = undefined;
    }
  }
  return out;
}

// The copied core modules, typed structurally here (the sandbox never imports host code, not even its types).
interface PackageContent {
  name: string;
  manifest: Record<string, unknown>;
  files: readonly { path: string; data: Uint8Array }[];
}
interface ClassifyModule {
  isRegistrySpec(spec: unknown): boolean;
  hasInstallScript(manifest: Record<string, unknown>, files: readonly { path: string }[]): boolean;
  isStaticallyLoadable(manifest: Record<string, unknown>, files: readonly { path: string }[]): boolean;
  classifyPackage(p: PackageContent): { executable: boolean; reasons: string[]; hasInstallScript: boolean; bundle: boolean; skills: { name: string; description: string }[]; bundled: string[] };
  classifyArchiveFiles(ps: readonly PackageContent[]): { executableStatic: boolean; reasons: string[]; hasSkills: boolean; skills: { name: string; description: string }[] };
  skillEntries(p: PackageContent): { name: string; description: string; body: Uint8Array }[];
}
interface DisplayModule {
  README_MAX_BYTES: number;
  sanitizeMarkdown(text: string): string;
  checkSvg(text: string): string[];
  checkPng(buf: Buffer): string[];
  isNestedArchive(path: string, head: Uint8Array): boolean;
}
interface EgressModule {
  compileFormats(list: unknown): { name: string; pattern: RegExp }[];
  scanRequest(body: unknown, formats: { name: string; pattern: RegExp }[]): { rule: string; count: number }[];
}

const NETWORK = /\bhttps?:\/\/([A-Za-z0-9.-]{1,253}|\[[0-9a-fA-F:]{2,39}\])(?::\d{1,5})?/g;
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const CHILD = /(?:require\s*\(\s*|from\s+|import\s*\(\s*)['"](?:node:)?child_process['"]/;
const VM = /(?:require\s*\(\s*|from\s+|import\s*\(\s*)['"](?:node:)?vm['"]/;
const KERNEL = /['"]@deepseek-ai\//;
const TEXTISH = /\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx|json|ya?ml|md|txt|sh|py)$/i;
// The Latin keyword needs a boundary on both sides (base64 such as package integrity values must not match by chance).
const MRN = /(?:病历号|住院号|(?<![A-Za-z0-9+/])MRN(?![A-Za-z]))[:：\s-]*[A-Za-z0-9]{5,}/gi;
/** Validated integrity values (`sha512-<base64>`) are masked before archive.json is scanned: they are hashes, not text. */
const INTEGRITY = /sha512-[A-Za-z0-9+/]{86}==/g;

async function main(): Promise<void> {
  const classify = (await import(join(CORE, 'dsh-plugins/classify.ts'))) as ClassifyModule;
  const display = (await import(join(CORE, 'market/display.ts'))) as DisplayModule;
  const egress = (await import(join(CORE, 'egress-guard.ts'))) as EgressModule;

  let formats: { name: string; pattern: RegExp }[];
  try {
    formats = egress.compileFormats(JSON.parse(readFileSync(join(DIR, 'formats.json'), 'utf8')));
  } catch {
    throw new Abort('intake-formats-invalid');
  }
  const hmacKey = readFileSync(join(DIR, 'path-hmac.key'));
  if (hmacKey.length < 32) throw new Abort('intake-key-invalid');
  // Spec 021 table A A10: the host passes its suite's hash (sha256 intl, sm3 sm; OpenSSL provides SM3); anything else aborts.
  const hmacAlg = process.env.GULING_INTAKE_HMAC_ALG;
  if (hmacAlg !== 'sha256' && hmacAlg !== 'sm3') throw new Abort('intake-key-invalid');
  const bytes = readFileSync(join(DIR, 'archive'));

  const rejects: { code: string; package?: number; path?: string }[] = [];
  const findings: { package: number; location: 'content' | 'path' | 'string'; path: string; rule: string; count: number }[] = [];
  const redacted = new Map<string, string>();
  const hints: { kind: string; package: number; path?: string; detail?: string }[] = [];
  /** Spec 044 (kernel review L4): each package's own `dsh.bundle.patch` file(s), never shown as a review hint. */
  const bundlePatches: { package: number; path: string }[] = [];
  const files: { package: number; path: string; size: number; sha256: string }[] = [];

  /** Rule names and counts in one text (never the text): built-in egress rules, the record-number keyword, registered formats. */
  const scan = (text: string): { rule: string; count: number }[] => {
    const hits = egress.scanRequest(text, formats).map((h) => (formats.some((f) => f.name === h.rule) ? { rule: `idfmt:${h.rule}`, count: h.count } : h));
    MRN.lastIndex = 0;
    const mrn = text.match(MRN)?.length ?? 0;
    if (mrn > 0) hits.push({ rule: 'mrn-keyword', count: mrn });
    return hits;
  };
  /** A path that leaves the sandbox: scanned; a hit replaces it by `<redacted-path-N>` everywhere (HMAC per deployment). */
  const outPath = (pkg: number, path: string): string => {
    const known = redacted.get(path);
    if (known !== undefined) return known;
    const hits = scan(path);
    if (hits.length === 0) return path;
    const placeholder = `<redacted-path-${redacted.size + 1}>`;
    redacted.set(path, placeholder);
    for (const h of hits) findings.push({ package: pkg, location: 'path', path: placeholder, rule: h.rule, count: h.count });
    return placeholder;
  };
  /** An extracted string that leaves the sandbox: with any hit it is replaced by a placeholder. */
  const outString = (pkg: number, where: string, text: string): string => {
    const hits = scan(text);
    for (const h of hits) findings.push({ package: pkg, location: 'string', path: where, rule: h.rule, count: h.count });
    return hits.length > 0 ? '<redacted>' : text;
  };
  const rej = (code: string, pkg?: number, path?: string) => rejects.push({ code, ...(pkg !== undefined ? { package: pkg } : {}), ...(path !== undefined ? { path: outPath(pkg ?? 0, path) } : {}) });
  const archiveSha256 = createHash('sha256').update(bytes).digest('hex');
  const empty = (code: string) => ({ format: 1, archiveSha256, root: null, rejects: [{ code }], packages: [], findings: [], redactedPaths: [], classification: { executable: true, reasons: [], hasSkills: false, skills: [], contentKinds: [] }, hints: [], display: { readme: null, icon: null }, files: [] });
  if (bytes.length > ARCHIVE_MAX) return void emit(empty('archive-too-large'));

  // ── Outer layout ───────────────────────────────────────────────────────────────────────────────────────────────
  let outer: Entry[];
  try {
    outer = readTar(bytes, (code, path) => rej(code, undefined, path));
  } catch (error) {
    if (error instanceof Abort) return void emit(empty(error.code));
    throw error;
  }
  const doc = outer.find((e) => e.path === 'archive.json');
  if (doc === undefined) return void emit(empty('manifest-invalid'));
  let manifest: Json;
  try {
    manifest = safeJson(bytes.subarray(doc.offset, doc.offset + doc.size).toString('utf8'));
  } catch (error) {
    return void emit(empty(error instanceof Abort ? error.code : 'manifest-invalid'));
  }
  const list = isObj(manifest) && Array.isArray(manifest.packages) ? manifest.packages : undefined;
  const rootSpec = isObj(manifest) ? str(manifest.root) : undefined;
  // Security review M1: archive.json carries only the known keys (no place for unscanned payload).
  if (isObj(manifest) && Object.keys(manifest).some((k) => !['format', 'root', 'packages', 'bundled', 'lockfile'].includes(k))) return void emit(empty('manifest-invalid'));
  if (Array.isArray(isObj(manifest) ? manifest.packages : undefined) && (manifest as Obj & { packages: unknown[] }).packages.some((p) => isObj(p) && Object.keys(p).some((k) => !['name', 'version', 'integrity', 'file'].includes(k)))) return void emit(empty('manifest-invalid'));
  if (!isObj(manifest) || manifest.format !== 1 || list === undefined || rootSpec === undefined || typeof manifest.lockfile !== 'string' || list.length === 0 || list.length > 2000) return void emit(empty('manifest-invalid'));
  const declared: { name: string; version: string; integrity: string; file: string }[] = [];
  for (const p of list) {
    if (!isObj(p) || typeof p.name !== 'string' || typeof p.version !== 'string' || typeof p.integrity !== 'string' || typeof p.file !== 'string') return void emit(empty('manifest-invalid'));
    if (!/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(p.name) || p.name.length > 214 || !/^[0-9A-Za-z.+-]{1,64}$/.test(p.version) || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(p.integrity) || !/^[A-Za-z0-9._~@+-]+\.tgz$/.test(p.file)) return void emit(empty('manifest-invalid'));
    declared.push({ name: p.name, version: p.version, integrity: p.integrity, file: p.file });
  }
  const at = rootSpec.lastIndexOf('@');
  const root = at > 0 ? { name: rootSpec.slice(0, at), version: rootSpec.slice(at + 1) } : null;
  const expectedOuter = new Set(['archive.json', ...declared.map((d) => `packages/${d.file}`)]);
  if (expectedOuter.size !== declared.length + 1) rej('outer-layout');
  for (const e of outer) if (!expectedOuter.has(e.path)) rej('outer-layout', undefined, e.path);
  for (const p of expectedOuter) if (!outer.some((e) => e.path === p)) rej('outer-layout');

  // ── Packages ───────────────────────────────────────────────────────────────────────────────────────────────────
  type Pkg = (typeof declared)[number] & { offset: number; length: number; pj: Obj; content: { path: string; data: Buffer }[]; deps: Record<string, Record<string, string>> };
  const pkgs: Pkg[] = [];
  let fileCount = 0;
  for (const [i, d] of declared.entries()) {
    const e = outer.find((x) => x.path === `packages/${d.file}`);
    const base: Pkg = { ...d, offset: e?.offset ?? 0, length: e?.size ?? 0, pj: Object.create(null) as Obj, content: [], deps: {} };
    pkgs.push(base);
    if (e === undefined) continue;
    const data = bytes.subarray(e.offset, e.offset + e.size);
    if (data.length > PACKAGE_MAX) {
      rej('package-too-large', i);
      continue;
    }
    if (`sha512-${createHash('sha512').update(data).digest('base64')}` !== d.integrity) rej('integrity-mismatch', i);
    if (d.file !== `${d.name.split('/').pop()}-${d.version}.tgz`) rej('package-basename-mismatch', i);
    let tarBytes: Buffer;
    try {
      // Security re-review M1: no optional gzip header fields (FEXTRA, FNAME, FCOMMENT) that the scan would not see.
      if (data.length < 10 || (data[3]! & 0x1c) !== 0) rej('package-gzip-header', i);
      const z = gunzipSync(data, { maxOutputLength: UNPACKED_MAX, info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
      // Security review M1: gzip must consume every input byte (no hidden trailer the scan would never see).
      if (z.engine.bytesWritten !== data.length) rej('package-trailing-data', i);
      tarBytes = z.buffer;
    } catch {
      rej('package-unreadable', i);
      continue;
    }
    let inner: Entry[];
    try {
      inner = readTar(tarBytes, (code, path) => rej(code, i, path), 'inner');
    } catch {
      rej('package-unreadable', i);
      continue;
    }
    // H1 (T001 E3): pnpm strips the first segment whatever it is and merges several first segments: exactly one, `package/`.
    const firsts = new Set(inner.map((x) => x.path.split('/')[0]));
    if (firsts.size !== 1 || !firsts.has('package') || inner.some((x) => !x.path.includes('/'))) {
      rej('package-prefix', i);
      continue;
    }
    const seen = new Set<string>();
    for (const x of inner) {
      const rel = x.path.slice('package/'.length);
      const key = rel.normalize('NFC');
      if (seen.has(key)) rej('duplicate-path', i, rel);
      seen.add(key);
      base.content.push({ path: rel, data: tarBytes.subarray(x.offset, x.offset + x.size) });
    }
    fileCount += base.content.length;
    const pjFile = base.content.find((x) => x.path === 'package.json');
    if (pjFile === undefined) {
      rej('package-json-missing', i);
      continue;
    }
    let pj: Json;
    try {
      pj = safeJson(pjFile.data.toString('utf8'));
    } catch (error) {
      rej(error instanceof Abort ? error.code : 'package-json-invalid', i);
      continue;
    }
    if (!isObj(pj)) {
      rej('package-json-invalid', i);
      continue;
    }
    base.pj = pj;
    if (pj.name !== d.name || pj.version !== d.version) rej('package-name-mismatch', i);
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      const m = pj[field];
      if (m === undefined) continue;
      if (!isObj(m)) {
        rej('non-registry-spec', i);
        continue;
      }
      const copy = Object.create(null) as Record<string, string>;
      for (const [n, s] of Object.entries(m)) {
        if (typeof s !== 'string' || !classify.isRegistrySpec(s) || !/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(n)) rej('non-registry-spec', i);
        else copy[n] = s;
      }
      base.deps[field] = copy;
    }
  }
  if (fileCount > FILES_MAX) rej('too-many-files');

  // ── Closure, lock file, internal conflicts, root ─────────────────────────────────────────────────────────────
  for (const [i, p] of pkgs.entries()) {
    for (const [n, range] of Object.entries(p.deps.dependencies ?? {})) if (!pkgs.some((q) => q.name === n && satisfies(q.version, range))) rej('dependency-closure', i);
    for (const [n, range] of Object.entries(p.deps.optionalDependencies ?? {})) if (pkgs.some((q) => q.name === n) && !pkgs.some((q) => q.name === n && satisfies(q.version, range))) rej('dependency-closure', i);
  }
  const lock = lockTriples(String(manifest.lockfile));
  const mine = new Set(pkgs.map((p) => `${p.name}@${p.version}#${p.integrity}`));
  if (lock === undefined || lock.size !== mine.size || [...mine].some((t) => !lock.has(t))) rej('lockfile-mismatch');
  const byKey = new Map<string, Set<string>>();
  for (const p of pkgs) byKey.set(`${p.name}@${p.version}`, (byKey.get(`${p.name}@${p.version}`) ?? new Set()).add(p.integrity));
  if ([...byKey.values()].some((s) => s.size > 1)) rej('name-version-conflict');
  const rootIndex = root === null ? -1 : pkgs.findIndex((p) => p.name === root.name && p.version === root.version);
  if (rootIndex < 0) rej('root-missing');
  const attribution = rootIndex < 0 ? 0 : rootIndex;
  // The outer layout's own paths (package file names) and archive.json's strings belong to their package / the root.
  for (const [i, p] of pkgs.entries()) outPath(i, `packages/${p.file}`);
  // Security review M1: the whole archive.json text (lock file included) is scanned and belongs to the root package.
  for (const h of scan(bytes.subarray(doc.offset, doc.offset + doc.size).toString('utf8').replace(INTEGRITY, 'sha512-<integrity>'))) findings.push({ package: attribution, location: 'string', path: 'archive.json', rule: h.rule, count: h.count });

  // ── Content, paths, hints, files ─────────────────────────────────────────────────────────────────────────────
  for (const [i, p] of pkgs.entries()) {
    const hosts = new Set<string>();
    for (const f of p.content) {
      const path = outPath(i, f.path);
      files.push({ package: i, path, size: f.data.length, sha256: createHash('sha256').update(f.data).digest('hex') });
      const utf8 = f.data.toString('utf8');
      const text = Buffer.from(utf8, 'utf8').equals(f.data) ? utf8 : f.data.toString('latin1');
      for (const h of scan(text)) findings.push({ package: i, location: 'content', path, rule: h.rule, count: h.count });
      if (findings.length > FINDINGS_MAX) break;
      if (display.isNestedArchive(f.path, f.data.subarray(0, 512))) hints.push({ kind: 'unscannable', package: i, path });
      if (TEXTISH.test(f.path)) {
        if (CHILD.test(text)) hints.push({ kind: 'child-process', package: i, path });
        if (VM.test(text)) hints.push({ kind: 'node-vm', package: i, path });
        if (KERNEL.test(text)) hints.push({ kind: 'kernel-import', package: i, path });
        for (const m of text.matchAll(NETWORK)) if (hosts.size < 50) hosts.add(m[1]!.toLowerCase());
        for (const m of text.matchAll(IPV4)) if (hosts.size < 50) hosts.add(m[0]);
      }
    }
    for (const h of [...hosts].toSorted()) hints.push({ kind: 'network-address', package: i, detail: outString(i, 'network-address', h) });
    const dsh = p.pj.dsh;
    if (isObj(dsh) && dsh.client !== undefined) hints.push({ kind: 'dsh-client', package: i });
    if (isObj(dsh) && dsh.bundle !== undefined && p.content.some((f) => f.path.startsWith('commands/'))) hints.push({ kind: 'dsh-commands', package: i });
    // Spec 044 (kernel review L4): the package's own `dsh.bundle.patch` file(s), so a data plugin's kernel-import exemption
    // covers only the root's (never another YAML file). Only paths of files present in the package.
    if (isObj(dsh) && isObj(dsh.bundle)) {
      const raw = dsh.bundle.patch;
      const patches = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
      const seen = new Set<string>();
      for (const entry of patches.slice(0, 16)) {
        const norm = posix.normalize(entry.replace(/^(?:\.\/)+/, ''));
        if (norm.startsWith('/') || norm === '..' || norm.startsWith('../') || seen.has(norm) || !p.content.some((f) => f.path === norm)) continue;
        seen.add(norm);
        bundlePatches.push({ package: i, path: outPath(i, norm) });
      }
    }
    if (classify.hasInstallScript(p.pj as Record<string, unknown>, p.content)) hints.push({ kind: 'build-script', package: i });
  }
  if (findings.length > FINDINGS_MAX) {
    rejects.push({ code: 'too-many-findings' });
    findings.length = 0;
  }

  // ── Classification (every package; ADR-0047 L5) ──────────────────────────────────────────────────────────────
  const contents = pkgs.map((p) => ({ name: p.name, manifest: p.pj as Record<string, unknown>, files: p.content }));
  const cls = classify.classifyArchiveFiles(contents);
  const kinds = new Set<string>();
  for (const [i, c] of contents.entries()) {
    const one = classify.classifyPackage(c);
    if (one.bundled.length > 0 && c.files.some((f) => /^node_modules\/.+\.(?:js|mjs|cjs|node)$/.test(f.path))) hints.push({ kind: 'bundled-code', package: i });
    if (!one.bundle) continue;
    if (one.reasons.some((r) => r.startsWith('entry-') || r === 'js-file')) kinds.add('host-code');
    const patchText = c.files.filter((f) => /\.ya?ml$/i.test(f.path)).map((f) => f.data.toString('utf8')).join('\n');
    if (/dsh-mcp-client/.test(patchText)) kinds.add('mcp');
    if (/dsh-agent|preset/i.test(patchText)) kinds.add('preset');
    if (one.skills.length > 0) kinds.add('skill');
    if (isObj(c.manifest.dsh as Json) && (c.manifest.dsh as Obj).client !== undefined) kinds.add('browser-module');
  }
  if (cls.reasons.some((r) => /native-file/.test(r)) || pkgs.some((p) => p.content.some((f) => f.path.endsWith('binding.gyp')))) kinds.add('native');
  if (cls.executableStatic) hints.push({ kind: 'executable', package: attribution });

  // ── Display resources (root package) ─────────────────────────────────────────────────────────────────────────
  let readme: string | null = null;
  let icon: { type: 'png' | 'svg'; base64: string } | null = null;
  const rootPkg = rootIndex < 0 ? undefined : pkgs[rootIndex];
  if (rootPkg !== undefined) {
    const r = rootPkg.content.find((f) => /^readme\.md$/i.test(f.path));
    if (r !== undefined) {
      if (r.data.length > display.README_MAX_BYTES) rej('readme-too-large', rootIndex);
      else readme = outString(rootIndex, 'README.md', display.sanitizeMarkdown(r.data.toString('utf8')));
    }
    const png = rootPkg.content.find((f) => f.path === 'icon.png');
    const svg = rootPkg.content.find((f) => f.path === 'icon.svg');
    if (png !== undefined) {
      if (display.checkPng(Buffer.from(png.data)).length > 0) rej('icon-unsafe', rootIndex);
      else icon = { type: 'png', base64: Buffer.from(png.data).toString('base64') };
    } else if (svg !== undefined) {
      if (display.checkSvg(svg.data.toString('utf8')).length > 0) rej('icon-unsafe', rootIndex);
      else icon = { type: 'svg', base64: Buffer.from(svg.data).toString('base64') };
    }
  }
  if (readme === '<redacted>') readme = null;
  // Spec 044 AC1: the data declaration is read here only (root package, a regular file ≤ 64 KiB, JSON without prototype
  // keys) and handed over as a report field; the server re-validates it strictly (parseDataDeclaration).
  let dataDeclaration: Json | undefined;
  let dataDeclarationError: string | undefined;
  const decl = rootPkg?.content.find((f) => f.path === 'guling-data.json');
  if (decl !== undefined) {
    if (decl.data.length > 65_536) dataDeclarationError = 'too-large';
    else {
      try {
        dataDeclaration = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decl.data), (k, v: Json) => {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') throw new Error('prototype key');
          return v;
        }) as Json;
      } catch {
        dataDeclarationError = 'not-json';
      }
    }
  }

  // ── Report (every outgoing string scanned) ───────────────────────────────────────────────────────────────────
  const packagesOut = pkgs.map((p, i) => {
    const one = classify.classifyPackage({ name: p.name, manifest: p.pj as Record<string, unknown>, files: p.content });
    const scripts = p.pj.scripts;
    const installScripts = [...(isObj(scripts) ? ['preinstall', 'install', 'postinstall'].filter((h) => typeof scripts[h] === 'string') : []), ...(p.content.some((f) => f.path.endsWith('binding.gyp')) ? ['binding.gyp'] : [])];
    const deps: Record<string, Record<string, string>> = {};
    for (const [field, m] of Object.entries(p.deps)) {
      deps[field] = {};
      for (const [n, s] of Object.entries(m)) deps[field]![n] = outString(i, `package.json#${field}`, s);
    }
    const eng = p.pj.engines;
    const engines: Record<string, string> = {};
    if (isObj(eng)) for (const [k, v] of Object.entries(eng).slice(0, 16)) if (/^[a-z0-9._-]{1,32}$/.test(k) && typeof v === 'string' && v.length <= 128) engines[k] = outString(i, 'package.json#engines', v);
    return { name: p.name, version: p.version, integrity: p.integrity, file: p.file, offset: p.offset, length: p.length, hasInstallScript: one.hasInstallScript, installScripts, dependencies: deps, ...(Object.keys(engines).length > 0 ? { engines } : {}), bundled: one.bundled.filter((b) => b !== '*' && /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(b)), declaresBundle: one.bundle, loadable: classify.isStaticallyLoadable(p.pj as Record<string, unknown>, p.content) };
  });
  // Spec 042: each skill's SKILL.md body (front matter removed) from the bundle packages, first by package order. Any
  // sensitive hit — exempted or not — drops the body (security review M3a); the file itself was already scanned above.
  // Security review L4: names and bodies come from the classifier's own parse (`skillEntries`), the same that lists them.
  const rawBodies = new Map<string, Buffer>();
  for (const p of pkgs) {
    for (const e of classify.skillEntries({ name: p.name, manifest: p.pj as Record<string, unknown>, files: p.content })) {
      if (!rawBodies.has(e.name)) rawBodies.set(e.name, Buffer.from(e.body));
    }
  }
  let bodyBudget = SKILL_BODIES_TOTAL;
  const bodyOf = (name: string): { body: string } | { bodyOmitted: 'too-large' | 'not-utf8' | 'sensitive' | 'budget' } | Record<string, never> => {
    const raw = rawBodies.get(name);
    if (raw === undefined) return {};
    if (raw.length > SKILL_BODY_MAX) return { bodyOmitted: 'too-large' };
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      return { bodyOmitted: 'not-utf8' };
    }
    const clean = display.sanitizeMarkdown(text);
    if (scan(clean).length > 0 || scan(text).length > 0) return { bodyOmitted: 'sensitive' };
    const n = Buffer.byteLength(clean);
    if (n > bodyBudget || n > SKILL_BODY_MAX) return { bodyOmitted: 'budget' };
    bodyBudget -= n;
    return { body: clean };
  };
  const skills = cls.skills
    .map((s) => ({ name: outString(attribution, 'skill.name', s.name).slice(0, 64), description: outString(attribution, 'skill.description', s.description).slice(0, 1024), raw: s.name }))
    .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((s) => ({ name: s.name, description: s.description, ...(s.name === '<redacted>' ? {} : bodyOf(s.raw)) }));
  const reasons = cls.reasons.map((r) => outString(attribution, 'classification.reason', r).slice(0, 300));
  if (findings.length > FINDINGS_MAX) {
    rejects.push({ code: 'too-many-findings' });
    findings.length = 0;
  }
  const hmac = (p: string) => createHmac(hmacAlg, hmacKey).update(p).digest('hex');
  emit({
    format: 1,
    archiveSha256,
    root: root !== null && rootIndex >= 0 ? root : null,
    rejects,
    packages: packagesOut,
    findings,
    redactedPaths: [...redacted.entries()].map(([path, placeholder]) => ({ placeholder, hmac: hmac(path) })),
    classification: { executable: cls.executableStatic || rootIndex < 0, reasons, hasSkills: cls.hasSkills, skills, contentKinds: [...kinds].toSorted() },
    hints: hints.slice(0, 5000),
    display: { readme, icon },
    files,
    ...(bundlePatches.length > 0 ? { bundlePatches } : {}),
    ...(dataDeclaration !== undefined ? { dataDeclaration } : {}),
    ...(dataDeclarationError !== undefined ? { dataDeclarationError } : {}),
  });
}

function emit(report: unknown): void {
  const text = JSON.stringify(report);
  if (Buffer.byteLength(text) > REPORT_MAX) throw new Abort('report-too-large');
  process.stdout.write(`${text}\n`);
}

try {
  await main();
} catch (error) {
  // Only a reason code ever leaves on failure (no exception text, no stack).
  process.stdout.write(`${error instanceof Abort ? error.code : 'intake-crash'}\n`);
  process.exitCode = 2;
}
