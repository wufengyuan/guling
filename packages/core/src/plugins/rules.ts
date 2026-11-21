// Shared connector and plugin rules (spec 038 §2, AC2; REQ-DP-003, REQ-DP-008, NFR-PRIV-002): one implementation used
// by the data plane's catalog intake, the server's draft check, `plugin:try` / `plugin:pack` and the plugin runner.
import { posix } from 'node:path';
import { HANDLE_PATTERN, INTL, type HashFn } from '@guling/crypto';
import { canonicalJson } from '../audit.ts';
import { forbiddenTool } from '../console.ts';
import { metadataProblem, type GuardOptions } from '../injection-guard.ts';
import { DATA_LEVELS, toolMetaProblem, undeclaredIdentifyingParamNames, type DataLevel } from '../tool-policy.ts';
import { sensitiveFindings } from '../workspace.ts';

// ---------------------------------------------------------------------------------------------------------------------
// Connector tool intake (spec 010 / 014 / 017), moved here from apps/data-plane/src/catalog.ts with behaviour unchanged.

import type { BundleIssue, ListedTool, PluginBundle } from './types.ts';

export type { BundleIssue, ListedTool, PluginBundle } from './types.ts';

export const TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;


/** Why a listed tool cannot enter the directory, or undefined. Strings are for logs (connector-provided text inside). */
export function toolIntakeProblem(connector: string, t: ListedTool, guard: GuardOptions): string | undefined {
  const meta = t._meta?.guling as { handleParams?: Record<string, string> } | undefined;
  let problem = typeof t.name !== 'string' || !TOOL_NAME.test(t.name)
    ? 'bad tool name'
    : (t.title !== undefined && (typeof t.title !== 'string' || t.title.length > 100)) || (t.description !== undefined && typeof t.description !== 'string')
      ? 'bad title or description'
      : forbiddenTool(t.name) || forbiddenTool(`${connector}_${t.name}`) ? 'platform-forbidden tool' : toolMetaProblem(meta);
  // Spec 014 AC3: titles, descriptions and schemas reach the model as they are — bounded, no instructions in them.
  if (problem === undefined && ((t.description ?? '').length > 1000 || JSON.stringify(t.inputSchema ?? {}).length > 8 * 1024)) problem = 'metadata-too-large';
  // Spec 017 AC4 (heuristic, top-level parameters only): an identifying-looking parameter must be declared, or research
  // calls carrying it could not be refused.
  if (problem === undefined) {
    const props = (t.inputSchema as { properties?: unknown } | undefined)?.properties;
    const names = props !== null && typeof props === 'object' && !Array.isArray(props) ? Object.keys(props) : [];
    const undeclared = undeclaredIdentifyingParamNames(names, meta!.handleParams);
    if (undeclared.length > 0) problem = `undeclared identifying parameter ${undeclared.join(',').slice(0, 100)}`;
  }
  const injected = problem === undefined ? metadataProblem(t, guard) : undefined;
  if (injected !== undefined) problem = `injection:${injected}`;
  return problem;
}

// ---------------------------------------------------------------------------------------------------------------------
// Plugin tools.

export const PLUGIN_NAME = /^p-[a-z][a-z0-9-]{1,28}$/;
export const MAX_PLUGIN_TOOLS = 16;
const PLUGIN_MAX_LEVEL: DataLevel = 'L2';

/** Plugin-only rules on top of `toolIntakeProblem`: read-only, ≤ L2, no identifiers or handle parameters. */
export function pluginToolProblem(t: unknown): string | undefined {
  const meta = (t as ListedTool | null)?._meta?.guling;
  const base = toolMetaProblem(meta);
  if (base !== undefined) return base;
  const m = meta as { kind: string; level: DataLevel; identifiers?: unknown; handleParams?: unknown };
  if (m.kind !== 'read') return 'tool-not-read-only';
  if (DATA_LEVELS.indexOf(m.level) > DATA_LEVELS.indexOf(PLUGIN_MAX_LEVEL)) return 'level-too-high';
  if (m.identifiers !== undefined) return 'identifiers-declared';
  if (m.handleParams !== undefined) return 'handle-params-declared';
  return undefined;
}

export function pluginManifestProblem(tools: readonly unknown[]): string | undefined {
  return tools.length > MAX_PLUGIN_TOOLS ? 'too-many-tools' : undefined;
}

/**
 * Digest (hex) of the normalised manifest: name, title, description, input schema and `_meta.guling`, by name. The hash
 * is the deployment suite's (spec 021 table A A8: SHA-256 intl, SM3 sm); developer tools outside the domain use intl.
 */
export function manifestHash(tools: readonly ListedTool[], hash: HashFn = INTL.hash): string {
  const normalised = tools
    .map((t) => ({ name: t.name, title: t.title ?? null, description: t.description ?? null, inputSchema: t.inputSchema ?? null, guling: t._meta?.guling ?? null }))
    .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return hash.hex(Buffer.from(canonicalJson(normalised), 'utf8'));
}

// ---------------------------------------------------------------------------------------------------------------------
// Source bundles (`*.gplugin.json`).


/**
 * Builtins the sandbox hooks let through (`apps/plugin-runner/sandbox/hooks.ts` holds the same list; a test compares
 * them). Pure computation only: no file, network, process or interpreter access. With or without `node:`.
 */
export const PLUGIN_BUILTIN_ALLOWLIST: readonly string[] = Object.freeze(['buffer', 'crypto', 'util', 'util/types', 'url', 'events', 'string_decoder', 'timers', 'timers/promises', 'path', 'path/posix', 'assert', 'assert/strict']);
/** Packages a plugin may import (`zod` also with its subpath exports). */
export const PLUGIN_PACKAGE_ALLOWLIST: readonly string[] = Object.freeze(['@guling/mcp-kit/plugin', 'zod']);
const ZOD_SUBPATH = /^zod(\/[a-z0-9][a-z0-9_-]*)+$/;

/** A non-relative import specifier a plugin may use (relative ones are checked against the bundle). */
export function isAllowedPluginImport(specifier: string): boolean {
  if (PLUGIN_PACKAGE_ALLOWLIST.includes(specifier) || ZOD_SUBPATH.test(specifier)) return true;
  return PLUGIN_BUILTIN_ALLOWLIST.includes(specifier.startsWith('node:') ? specifier.slice(5) : specifier);
}

export const BUNDLE_LIMITS = Object.freeze({ maxFiles: 64, maxFileBytes: 256 * 1024, maxTotalBytes: 1024 * 1024, maxLineChars: 1000 });
const BUNDLE_PATH = /^src\/[a-z0-9_-]+(\/[a-z0-9_-]+)*\.ts$/;
const ENTRY = 'src/main.ts';
const BIDI = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/u;
const INVISIBLE = /[\u200B-\u200D\u2060\uFEFF]|\p{Cf}/u;
const issue = (code: string, message: string, file?: string, line?: number): BundleIssue => ({ code, message, ...(file !== undefined ? { file } : {}), ...(line !== undefined ? { line } : {}) });
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Every problem with a bundle (empty = acceptable). `expectedName`: the plugin it is uploaded to. The static import
 * check gives early feedback; the sandbox hooks decide at run time.
 */
export function pluginBundleProblems(bundle: unknown, expectedName?: string): BundleIssue[] {
  if (!isRecord(bundle)) return [issue('format', '源码包格式无效')];
  const out: BundleIssue[] = [];
  // AC13 (REQ-KER-005): no field can carry an entry script, skills, mounts or anything else into a DSH instance.
  for (const key of Object.keys(bundle)) if (!['format', 'name', 'files'].includes(key)) out.push(issue('bundle-field', `源码包不能包含字段 ${key.slice(0, 64)}`));
  if (bundle.format !== 1) out.push(issue('format', '源码包格式版本必须为 1'));
  if (typeof bundle.name !== 'string' || !PLUGIN_NAME.test(bundle.name)) out.push(issue('name', '插件名称必须符合 p-<小写字母、数字与连字符>，共 4–31 个字符'));
  else if (expectedName !== undefined && bundle.name !== expectedName) out.push(issue('name-mismatch', '源码包名称与插件不一致'));
  const files = bundle.files;
  if (!isRecord(files) || Object.values(files).some((c) => typeof c !== 'string')) return [...out, issue('format', '源码包的 files 必须是"路径 → 文本"的对象')];
  const paths = Object.keys(files);
  if (paths.length < 1 || paths.length > BUNDLE_LIMITS.maxFiles) out.push(issue('file-count', `源码包须有 1–${BUNDLE_LIMITS.maxFiles} 个文件`));
  let total = 0;
  for (const path of paths) {
    const content = files[path] as string;
    if (!BUNDLE_PATH.test(path)) {
      out.push(issue('path', '只允许 src/ 下的 .ts 文件（路径只含小写字母、数字、下划线与连字符）', path.slice(0, 200)));
      continue;
    }
    const bytes = Buffer.byteLength(content, 'utf8');
    total += bytes;
    if (bytes > BUNDLE_LIMITS.maxFileBytes) out.push(issue('file-size', '单个文件不能超过 256 KiB', path));
    if (!content.isWellFormed() || content.includes('\u0000')) out.push(issue('utf8', '文件必须是合法的 UTF-8 文本且不含 NUL', path));
    out.push(...textProblems(path, content));
  }
  if (total > BUNDLE_LIMITS.maxTotalBytes) out.push(issue('total-size', '源码包总计不能超过 1 MiB'));
  if (!Object.hasOwn(files, ENTRY)) out.push(issue('entry', '缺少入口 src/main.ts'));
  for (const path of paths.filter((p) => BUNDLE_PATH.test(p))) {
    const tokens = tokenize(files[path] as string);
    if (path === ENTRY && !tokens.some((t, i) => t.kind === 'id' && t.value === 'export' && tokens[i + 1]?.kind === 'id' && tokens[i + 1]?.value === 'default')) out.push(issue('entry', 'src/main.ts 必须默认导出 defineConnector(...) 的结果', path));
    for (const imp of importsOf(tokens)) {
      if (imp.specifier.startsWith('./') || imp.specifier.startsWith('../')) {
        const target = posix.normalize(posix.join(posix.dirname(path), imp.specifier));
        if (!BUNDLE_PATH.test(target) || !Object.hasOwn(files, target)) out.push(issue('import', `相对导入必须指向源码包中 src/ 下的 .ts 文件：${imp.specifier.slice(0, 100)}`, path, imp.line));
      } else if (!isAllowedPluginImport(imp.specifier)) {
        out.push(issue('import', `不允许导入 ${imp.specifier.slice(0, 100)}：只能导入相对路径、@guling/mcp-kit/plugin、zod 与内置模块 ${PLUGIN_BUILTIN_ALLOWLIST.join('、')}`, path, imp.line));
      }
    }
  }
  return out;
}

function textProblems(path: string, content: string): BundleIssue[] {
  const out: BundleIssue[] = [];
  const lines = content.split(/\r\n|\r|\n|\u2028|\u2029/);
  let longReported = false;
  lines.forEach((text, i) => {
    if (!longReported && text.length > BUNDLE_LIMITS.maxLineChars) {
      out.push(issue('line-length', `每行不能超过 ${BUNDLE_LIMITS.maxLineChars} 个字符`, path, i + 1));
      longReported = true;
    }
    if (BIDI.test(text)) out.push(issue('bidi-char', '不能包含双向控制字符', path, i + 1));
    else if (INVISIBLE.test(text)) out.push(issue('invisible-char', '不能包含零宽或不可见字符', path, i + 1));
  });
  return out;
}

/** Digest (hex, the suite's hash: spec 021 A8) over the files sorted by path: `path \0 content \0` each, UTF-8. */
export function bundleHash(bundle: Pick<PluginBundle, 'files'>, hash: HashFn = INTL.hash): string {
  const parts: Buffer[] = [];
  for (const path of Object.keys(bundle.files).toSorted()) parts.push(Buffer.from(`${path}\0${bundle.files[path]}\0`, 'utf8'));
  return hash.hex(Buffer.concat(parts));
}

const BASE64 = /^[A-Za-z0-9+/_-]{512,}={0,2}$/;
const DATA_BLOCK_BYTES = 2048;

/** Things a reviewer should look at (never a rejection): dynamic code, global reach-through and data blocks. */
export function bundleAdvisories(bundle: Pick<PluginBundle, 'files'>): BundleIssue[] {
  const out: BundleIssue[] = [];
  for (const path of Object.keys(bundle.files).toSorted()) {
    const content = bundle.files[path];
    if (typeof content !== 'string') continue;
    const tokens = tokenize(content);
    tokens.forEach((t, i) => {
      const prev = tokens[i - 1];
      const next = tokens[i + 1];
      const member = prev?.kind === 'punct' && (prev.value === '.' || prev.value === '?.');
      if (t.kind === 'id' && !member) {
        if (t.value === 'import' && next?.value === '(' && next.kind === 'punct') out.push(issue('dynamic-import', '动态 import(', path, t.line));
        else if (t.value === 'eval' && next?.value === '(' && next.kind === 'punct') out.push(issue('eval', 'eval(', path, t.line));
        else if (t.value === 'Function' && next?.value === '(' && next.kind === 'punct') out.push(issue('function-constructor', 'Function(', path, t.line));
        else if (t.value === 'process' && next?.kind === 'punct' && (next.value === '.' || next.value === '?.' || next.value === '[')) out.push(issue('process', 'process.', path, t.line));
        else if (t.value === 'globalThis') out.push(issue('global-this', 'globalThis', path, t.line));
      } else if (t.kind === 'string' || t.kind === 'template') {
        if (t.kind === 'string' && BASE64.test(t.value)) out.push(issue('base64-blob', '长度 ≥ 512 的 base64 形态字符串', path, t.line));
        else if (Buffer.byteLength(t.value, 'utf8') >= DATA_BLOCK_BYTES) out.push(issue('data-block', '长度 ≥ 2 KiB 的字符串（疑似数据块）', path, t.line));
      } else if (t.kind === 'punct' && t.value === '[' && t.end !== undefined && t.end - t.start >= DATA_BLOCK_BYTES) {
        out.push(issue('data-block', '长度 ≥ 2 KiB 的数组字面量（疑似数据块）', path, t.line));
      }
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Call arguments and results (data plane `PluginInvoker`, `plugin:try`).

export const MAX_PLUGIN_ARGS_BYTES = 16 * 1024;
/** Spec 012's handle format anywhere inside a string (NFKC, case-insensitive): a handle never reaches a plugin. */
const HANDLE_INSIDE = new RegExp(`(?<![a-z0-9_])${HANDLE_PATTERN.source.replace(/^\^|\$$/g, '')}(?![a-z2-7])`, 'i');

/** `plugin-args-too-large` (> 16 KiB serialised) or `plugin-args-handle` (a handle-shaped string anywhere), or undefined. */
export function pluginArgsProblem(args: unknown): string | undefined {
  const serialised = JSON.stringify(args ?? null) ?? 'null';
  if (Buffer.byteLength(serialised, 'utf8') > MAX_PLUGIN_ARGS_BYTES) return 'plugin-args-too-large';
  return stringsOf(args).some((s) => HANDLE_INSIDE.test(s.normalize('NFKC'))) ? 'plugin-args-handle' : undefined;
}

/**
 * The first rule a plugin result breaks, by name only (never content): an identifier rule of `sensitiveFindings`
 * (the same rules as workspace and instruction texts) or `token` for the raw service token (or its signature).
 */
export function pluginResultProblem(result: unknown, token: string): string | undefined {
  const texts = [JSON.stringify(result ?? null) ?? '', ...stringsOf(result)];
  const signature = token.split('.').at(-1) ?? '';
  if (token !== '' && texts.some((s) => s.includes(token) || (signature.length >= 16 && s.includes(signature)))) return 'token';
  for (const text of texts) {
    const found = sensitiveFindings(text);
    if (found.length > 0) return found[0];
  }
  return undefined;
}

/** Every string, object key and finite number (as text) inside a JSON-like value; iterative, cycle-safe. */
function stringsOf(value: unknown): string[] {
  const out: string[] = [];
  const stack: unknown[] = [value];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === 'string') out.push(v);
    else if (typeof v === 'number' && Number.isFinite(v)) out.push(String(v));
    else if (v !== null && typeof v === 'object' && !seen.has(v)) {
      seen.add(v);
      if (Array.isArray(v)) stack.push(...v);
      else for (const [k, x] of Object.entries(v)) {
        out.push(k);
        stack.push(x);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// A small TypeScript tokenizer: enough to tell code from comments, strings, templates and regular expressions, so the
// import and advisory checks look only at code. On anything it cannot follow it keeps scanning (worst case: an extra
// problem or advisory, never a skipped region of code that is then treated as a comment).

interface Token {
  kind: 'id' | 'string' | 'template' | 'punct' | 'other';
  value: string;
  line: number;
  start: number;
  /** For `[`: offset just after the matching `]`. */
  end?: number;
}

const ID = /[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*/uy;
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  /** Brace depth per open template `${`; a `}` at depth 0 resumes the template. */
  const templates: number[] = [];
  const brackets: Token[] = [];
  const count = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (src[k] === '\n') line++;
  };
  const regexAllowed = () => {
    const prev = tokens.at(-1);
    if (prev === undefined) return true;
    if (prev.kind === 'id') return REGEX_AFTER_WORD.has(prev.value);
    if (prev.kind === 'punct') return ![')', ']', '}'].includes(prev.value);
    return false;
  };
  const readTemplate = (from: number, startLine: number): void => {
    // from: just after "`" or after the "}" closing an expression.
    let k = from;
    let text = '';
    while (k < src.length) {
      const c = src[k]!;
      if (c === '\\') {
        text += src.slice(k, k + 2);
        k += 2;
        continue;
      }
      if (c === '`') {
        tokens.push({ kind: 'template', value: text, line: startLine, start: from });
        count(from, k + 1);
        i = k + 1;
        return;
      }
      if (c === '$' && src[k + 1] === '{') {
        tokens.push({ kind: 'template', value: text, line: startLine, start: from });
        count(from, k + 2);
        templates.push(0);
        tokens.push({ kind: 'punct', value: '${', line, start: k });
        i = k + 2;
        return;
      }
      text += c;
      k++;
    }
    tokens.push({ kind: 'template', value: text, line: startLine, start: from });
    count(from, src.length);
    i = src.length;
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === '\n') {
      line++;
      i++;
    } else if (/\s/u.test(c)) {
      i++;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      const to = close === -1 ? src.length : close + 2;
      count(i, to);
      i = to;
    } else if (c === '\'' || c === '"') {
      let k = i + 1;
      let value = '';
      while (k < src.length && src[k] !== c && src[k] !== '\n') {
        if (src[k] === '\\') {
          value += src[k + 1] ?? '';
          k += 2;
        } else value += src[k++];
      }
      tokens.push({ kind: 'string', value, line, start: i });
      i = Math.min(k + 1, src.length);
    } else if (c === '`') {
      readTemplate(i + 1, line);
    } else if (c === '}' && templates.length > 0 && templates.at(-1) === 0) {
      templates.pop();
      tokens.push({ kind: 'punct', value: '}', line, start: i });
      readTemplate(i + 1, line);
    } else if (c === '/' && regexAllowed()) {
      let k = i + 1;
      let inClass = false;
      while (k < src.length && src[k] !== '\n') {
        if (src[k] === '\\') k += 2;
        else if (src[k] === '[') {
          inClass = true;
          k++;
        } else if (src[k] === ']') {
          inClass = false;
          k++;
        } else if (src[k] === '/' && !inClass) break;
        else k++;
      }
      k++;
      while (k < src.length && /[a-z]/i.test(src[k]!)) k++;
      tokens.push({ kind: 'other', value: 'regex', line, start: i });
      i = k;
    } else {
      ID.lastIndex = i;
      const m = ID.exec(src);
      if (m !== null) {
        tokens.push({ kind: 'id', value: m[0], line, start: i });
        i += m[0].length;
      } else if (/[0-9]/.test(c)) {
        let k = i + 1;
        while (k < src.length && /[0-9a-zA-Z_.]/.test(src[k]!)) k++;
        tokens.push({ kind: 'other', value: 'number', line, start: i });
        i = k;
      } else {
        const value = c === '?' && src[i + 1] === '.' && !/[0-9]/.test(src[i + 2] ?? '') ? '?.' : c;
        const t: Token = { kind: 'punct', value, line, start: i };
        tokens.push(t);
        if (templates.length > 0 && c === '{') templates[templates.length - 1]!++;
        if (templates.length > 0 && c === '}') templates[templates.length - 1]!--;
        if (c === '[') brackets.push(t);
        if (c === ']') {
          const open = brackets.pop();
          if (open !== undefined) open.end = i + 1;
        }
        i += value.length;
      }
    }
  }
  return tokens;
}

/** Import specifiers: static `import … 'x'`, `export … from 'x'`, and `import('x')` with a literal. */
function importsOf(tokens: Token[]): { specifier: string; line: number }[] {
  const out: { specifier: string; line: number }[] = [];
  tokens.forEach((t, i) => {
    if (t.kind !== 'id' || (t.value !== 'import' && t.value !== 'export')) return;
    const prev = tokens[i - 1];
    if (prev?.kind === 'punct' && (prev.value === '.' || prev.value === '?.')) return;
    const next = tokens[i + 1];
    if (t.value === 'import') {
      if (next?.kind === 'punct' && (next.value === '.' || next.value === ':')) return; // import.meta, `{ import: … }`
      if (next?.kind === 'punct' && next.value === '(') {
        const arg = tokens[i + 2];
        if (arg?.kind === 'string') out.push({ specifier: arg.value, line: arg.line });
        return;
      }
      // Static import: the first string is the specifier (`import x from 'y'`, `import 'y'`, `import x = require('y')`).
      for (let k = i + 1; k < tokens.length; k++) {
        const u = tokens[k]!;
        if (u.kind === 'string') {
          out.push({ specifier: u.value, line: u.line });
          return;
        }
        if (u.kind === 'punct' && u.value === ';') return;
        if (u.kind === 'template' || u.kind === 'other') return;
      }
      return;
    }
    // export: only re-exports (`export * from`, `export * as ns from`, `export { a } from`, `export type { A } from`).
    let k = i + 1;
    if (tokens[k]?.kind === 'id' && tokens[k]?.value === 'type') k++;
    const first = tokens[k];
    if (first?.kind !== 'punct' || (first.value !== '*' && first.value !== '{')) return;
    for (; k < tokens.length; k++) {
      const u = tokens[k]!;
      if (u.kind === 'id' && u.value === 'from') {
        const s = tokens[k + 1];
        if (s?.kind === 'string') out.push({ specifier: s.value, line: s.line });
        return;
      }
      if (u.kind !== 'id' && !(u.kind === 'punct' && ['{', '}', ',', '*'].includes(u.value))) return;
    }
  });
  return out;
}
