// ADR-0047 static, conservative classification of plugin archive content (spec 040 design 3.1): used by the 9.2 fixture
// build and, in 9.3, by intake. Never derived from `--dump-config` (the plugin can influence that). Pure functions over
// package files; anything not understood is executable.
import { isScalar, parseAllDocuments, visit } from 'yaml';

export interface PackageFile {
  /** Path relative to the package root (no leading `package/`). */
  path: string;
  data: Uint8Array;
}

export interface PackageContent {
  name: string;
  manifest: Record<string, unknown>;
  files: readonly PackageFile[];
}

export interface PackageClassification {
  executable: boolean;
  reasons: string[];
  hasInstallScript: boolean;
  /** The package declares `dsh.bundle`. */
  bundle: boolean;
  skills: { name: string; description: string }[];
  /** `bundleDependencies` names (their files are scanned as part of this package). */
  bundled: string[];
}

const JS_EXT = /\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx|wasm)$/i;
const NATIVE_EXT = /\.(?:node|so|dylib|dll|exe|bin)$/i;
/** Interpreted scripts (security re-review N3): runnable by a local tool or a skill even without a JS entry point. */
const SCRIPT_EXT = /\.(?:sh|bash|zsh|fish|ksh|csh|py|pyw|rb|pl|pm|php|lua|r|ps1|psm1|bat|cmd|vbs|awk|tcl|groovy|jl)$/i;
const TEXT_EXT = /\.(?:md|markdown|json|ya?ml|txt|svg|png|gyp|lock|license|css|html?)$/i;
const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall'] as const;
const SAFE_REL = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/**
 * The one `!!js` form a non-executable bundle may use: resolving a directory inside its own package (DSH's `resolve()` of
 * custom skill dirs is relative to the process cwd, so a pure-skill bundle cannot name its own files otherwise). The
 * expression must match exactly, name the package itself and a literal relative path without `..`.
 */
export function isOwnPathIdiom(expr: string, ownName: string): boolean {
  const m = /^process\.getBuiltinModule\('node:path'\)\.join\(process\.getBuiltinModule\('node:path'\)\.dirname\(process\.getBuiltinModule\('node:module'\)\.createRequire\(baseUrl\)\.resolve\('([^']+)\/package\.json'\)\), '([^']+)'\)$/.exec(expr.trim());
  return m !== null && m[1] === ownName && SAFE_REL.test(m[2]!) && !m[2]!.split('/').includes('..');
}

const JS_TAG = 'tag:yaml.org,2002:js';
/** Tags a patch may carry without counting as executable (the YAML core schema). */
const CORE_TAGS = new Set(['str', 'int', 'float', 'bool', 'null', 'map', 'seq'].map((t) => `tag:yaml.org,2002:${t}`));

/**
 * `!!js` uses, other tags and stdio MCP rows in a patch file (security review M5): parsed as YAML, every node walked.
 * Any directive (`%TAG`, `%YAML`), any tag outside the core schema, any `!!js` other than the own-path idiom (however it
 * is spelled — `!!%6As` is `!!js` too), any parse error or warning, and any `transport` that resolves to `stdio` (escapes
 * included) count as executable.
 */
export function classifyPatch(text: string, ownName: string): string[] {
  const reasons = new Set<string>();
  if (/^\s*%/m.test(text)) reasons.add('patch-directive');
  let docs: ReturnType<typeof parseAllDocuments>;
  try {
    docs = parseAllDocuments(text, { customTags: [{ tag: JS_TAG, resolve: (s: string) => s }], prettyErrors: false, uniqueKeys: false });
  } catch {
    return ['patch-unparseable'];
  }
  for (const doc of Array.isArray(docs) ? docs : [docs]) {
    if (doc.errors.length > 0 || doc.warnings.length > 0) reasons.add('patch-unparseable');
    if (doc.directives?.tags !== undefined && Object.keys(doc.directives.tags).some((h) => h !== '!' && h !== '!!')) reasons.add('patch-directive');
    visit(doc, {
      Node(_key, node) {
        const tag = (node as { tag?: string }).tag;
        if (tag === JS_TAG) {
          const v = isScalar(node) ? node.value : undefined;
          if (typeof v !== 'string' || !isOwnPathIdiom(v, ownName)) reasons.add('patch-js');
        } else if (tag !== undefined && !CORE_TAGS.has(tag)) reasons.add('patch-custom-tag');
      },
      Map(_key, map) {
        // A server row with `command` / `args` and no `transport` is stdio by default (security re-review N3).
        const keys = new Set(map.items.map((i) => (isScalar(i.key) ? i.key.value : i.key)));
        if ((keys.has('command') || keys.has('args')) && !keys.has('transport')) reasons.add('stdio-mcp');
      },
      Pair(_key, pair) {
        const k = isScalar(pair.key) ? pair.key.value : pair.key;
        const v = isScalar(pair.value) ? pair.value.value : pair.value;
        if (k === 'transport' && (typeof v !== 'string' || v.trim().toLowerCase() !== 'http')) reasons.add(v === 'stdio' ? 'stdio-mcp' : 'mcp-transport-unknown');
      },
    });
  }
  return [...reasons];
}

/**
 * Entry-point fields make the package loadable as code (security review M5): `main`, `module`, `browser`, `imports`, and
 * `exports` — except the exact self-reference `{ "./package.json": "./package.json" }` the own-path `!!js` idiom needs.
 */
export function entryPointReasons(manifest: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const f of ['main', 'module', 'browser', 'imports'] as const) if (manifest[f] !== undefined) out.push(`entry-${f}`);
  const e = manifest.exports;
  if (e !== undefined && !(e !== null && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).length === 1 && (e as Record<string, unknown>)['./package.json'] === './package.json')) out.push('entry-exports');
  return out;
}

/**
 * Spec 050 design §5: whether a package is statically loadable as code — an entry-point field (as above) or any JS file.
 * The intake report records it per package (`loadable`); only such packages may be loaded by the composition's own rows.
 */
export function isStaticallyLoadable(manifest: Record<string, unknown>, files: readonly { path: string }[]): boolean {
  return entryPointReasons(manifest).length > 0 || files.some((f) => JS_EXT.test(f.path));
}

/** Install scripts by package content: an install hook, or a `binding.gyp` (an implicit `node-gyp rebuild`). */
export function hasInstallScript(manifest: Record<string, unknown>, files: readonly { path: string }[]): boolean {
  const scripts = manifest.scripts;
  if (scripts !== null && typeof scripts === 'object' && INSTALL_HOOKS.some((h) => typeof (scripts as Record<string, unknown>)[h] === 'string')) return true;
  return files.some((f) => f.path === 'binding.gyp' || f.path.endsWith('/binding.gyp'));
}

/** Registry-form dependency specs only (NFR-SEC-010 note): exact versions or semver ranges — never file / link / git / URL / alias / tag. */
export function isRegistrySpec(spec: unknown): boolean {
  if (typeof spec !== 'string') return false;
  const s = spec.trim();
  if (s.length === 0 || s.length > 128) return false;
  const COMPARATOR = /^(?:[<>]=?|=|~|\^)?v?(?:\d+|[xX*])(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z.-]+)?$/;
  return s.split('||').every((alt) => {
    const tokens = alt.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return false;
    // hyphen range: a - b
    if (tokens.length === 3 && tokens[1] === '-') return COMPARATOR.test(tokens[0]!) && COMPARATOR.test(tokens[2]!);
    return tokens.every((t) => COMPARATOR.test(t));
  });
}

/**
 * A SKILL.md's front matter (name, description) and the body after it. Spec 042 T013 (security review L4): the one parse
 * both the classifier's skill list and the intake's body records use, so a body is always paired with the listed name.
 * The body offset is in bytes of the original data (UTF-8); a file that is not valid UTF-8 keeps its whole data as body
 * (the intake then omits it as `not-utf8`).
 */
export function parseSkillFile(data: Uint8Array): { name?: string; description?: string; body: Uint8Array } {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const text = buf.toString('utf8');
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?/.exec(text);
  if (!m) return { body: data };
  const out: { name?: string; description?: string } = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^(name|description):\s*(.*)$/.exec(line);
    if (kv) out[kv[1] as 'name' | 'description'] = kv[2]!.replace(/^['"]|['"]$/g, '').trim();
  }
  const valid = Buffer.from(text, 'utf8').equals(buf);
  return { ...out, body: valid ? data.subarray(Buffer.byteLength(m[0], 'utf8')) : data };
}

/** The skills of a bundle package: SKILL.md files directly under `skills/<dir>/` with a front-matter name, in file order. */
export function skillEntries(p: PackageContent): { name: string; description: string; body: Uint8Array }[] {
  const dsh = p.manifest.dsh as { bundle?: unknown } | undefined;
  if (dsh === undefined || dsh === null || typeof dsh !== 'object' || dsh.bundle === undefined) return [];
  const out: { name: string; description: string; body: Uint8Array }[] = [];
  for (const f of p.files) {
    if (!/^skills\/[^/]+\/SKILL\.md$/.test(f.path)) continue;
    const fm = parseSkillFile(f.data);
    if (fm.name) out.push({ name: fm.name, description: fm.description ?? '', body: fm.body });
  }
  return out;
}

export function classifyPackage(p: PackageContent): PackageClassification {
  const reasons: string[] = [];
  const dsh = p.manifest.dsh as { bundle?: { patch?: unknown } } | undefined;
  const bundle = dsh !== undefined && dsh !== null && typeof dsh === 'object' && dsh.bundle !== undefined;
  if (p.manifest.bin !== undefined) reasons.push('bin');
  reasons.push(...entryPointReasons(p.manifest));
  const skills: { name: string; description: string }[] = [];
  for (const f of p.files) {
    const base = f.path.split('/').pop() ?? '';
    if (!base.includes('.') || base.startsWith('.') && !base.slice(1).includes('.')) reasons.push('extensionless-file');
    else if (JS_EXT.test(f.path)) reasons.push('js-file');
    else if (NATIVE_EXT.test(f.path)) reasons.push('native-file');
    else if (SCRIPT_EXT.test(f.path)) reasons.push('script-file');
    else if (!TEXT_EXT.test(f.path) && Buffer.from(f.data).includes(0)) reasons.push('unknown-binary');
    if (f.data[0] === 0x23 && f.data[1] === 0x21) reasons.push('shebang');
    // `commands/` is read by DSH like `skills/` (security re-review N3): only markdown there.
    const command = /^commands\/(.+)$/.exec(f.path);
    if (command && bundle && !/\.(?:md|markdown)$/i.test(command[1]!)) reasons.push('command-non-markdown');
    const skill = /^skills\/([^/]+)\/(.+)$/.exec(f.path);
    if (skill && bundle) {
      if (!/\.(?:md|markdown)$/i.test(skill[2]!)) reasons.push('skill-non-markdown');
    }
  }
  for (const e of skillEntries(p)) skills.push({ name: e.name, description: e.description });
  if (bundle) {
    const patchPath = typeof dsh!.bundle!.patch === 'string' ? String(dsh!.bundle!.patch).replace(/^\.\//, '') : undefined;
    const patch = patchPath === undefined ? undefined : p.files.find((f) => f.path === patchPath);
    if (patch === undefined) reasons.push('patch-missing');
    else reasons.push(...classifyPatch(Buffer.from(patch.data).toString('utf8'), p.name));
  }
  const bd = p.manifest.bundleDependencies ?? p.manifest.bundledDependencies;
  const bundled = Array.isArray(bd) ? bd.filter((x): x is string => typeof x === 'string') : bd === true ? ['*'] : [];
  return { executable: reasons.length > 0, reasons: [...new Set(reasons)], hasInstallScript: hasInstallScript(p.manifest, p.files), bundle, skills, bundled };
}

/** An archive is executable when any package in it is (ADR-0047: every package, not only the root). */
export function classifyArchiveFiles(packages: readonly PackageContent[]): { executableStatic: boolean; reasons: string[]; hasSkills: boolean; skills: { name: string; description: string }[] } {
  const all = packages.map((p) => ({ name: p.name, c: classifyPackage(p) }));
  const skills = all.flatMap((x) => x.c.skills);
  return { executableStatic: all.some((x) => x.c.executable), reasons: all.flatMap((x) => x.c.reasons.map((r) => `${x.name}:${r}`)), hasSkills: skills.length > 0, skills };
}
