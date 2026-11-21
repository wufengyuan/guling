// `@guling/mcp-kit/dev` (spec 038 §2, AC1): try a plugin locally the way the bus would — bundle rules, catalog intake,
// plugin rules, argument and result checks — and show the result trimmed for the session purpose. The plugin runs in a
// local child process speaking the sandbox protocol; there is no gVisor and no module hooks here (format parity only).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACCESS_POLICY,
  DATA_LEVELS,
  PLUGIN_NAME,
  bundleAdvisories,
  bundleHash,
  inspectValue,
  manifestHash,
  pluginArgsProblem,
  pluginBundleProblems,
  pluginManifestProblem,
  pluginResultProblem,
  pluginToolProblem,
  redact,
  toolIntakeProblem,
  type BundleIssue,
  type DataLevel,
  type GuardOptions,
  type PluginBundle,
  type ToolDescriptor,
} from '@guling/core';
import type { PluginManifestTool, PluginRequest, PluginResponse } from './plugin.ts';
import { suiteFromEnv } from '@guling/crypto';

/** Spec 021 A8: the developer packs for the target deployment's suite (GULING_CRYPTO, default intl). */
const devHash = () => suiteFromEnv(process.env).hash;

export type TryPurpose = 'clinical' | 'qc_audit' | 'research';

export interface TryOptions {
  purpose?: TryPurpose;
  scope?: 'own' | 'space';
  /** Per call, like the sandbox (10 s). */
  timeoutMs?: number;
  guard?: GuardOptions;
}

export type TryStage = 'bundle' | 'intake' | 'args' | 'call' | 'result' | 'done';

export interface TryResult {
  ok: boolean;
  /** Where it stopped (`done` when the call went through every check). */
  stage: TryStage;
  /** Rule names / problem texts (never result content). */
  problems: string[];
  advisories: BundleIssue[];
  bundleHash?: string;
  manifestHash?: string;
  /** What the kernel would see for this purpose: the trimmed, guarded text (or a fixed refusal / error text). */
  output?: string;
  redacted?: number;
  injection?: string[];
}

const CHILD = fileURLToPath(new URL('./dev-child.ts', import.meta.url));
const MAX_OUTPUT = 256 * 1024;
const SOURCE = /\.ts$/;

/** `src/**\/*.ts` of a plugin directory as a bundle; the name is the plugin's `defineConnector` name or package name. */
export function readBundle(dir: string, name: string): PluginBundle {
  const root = resolve(dir);
  const files: Record<string, string> = {};
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true }).toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && SOURCE.test(entry.name)) files[relative(root, full).split(sep).join('/')] = readFileSync(full, 'utf8');
    }
  };
  if (statSync(join(root, 'src'), { throwIfNoEntry: false })?.isDirectory() === true) walk(join(root, 'src'));
  return { format: 1, name, files };
}

/** One request to the plugin in a fresh child process (stdin → one JSON line on stdout). */
export function runPlugin(dir: string, request: PluginRequest, timeoutMs = 10_000): Promise<PluginResponse> {
  const main = join(resolve(dir), 'src', 'main.ts');
  return new Promise((done) => {
    // Empty environment apart from PATH: the plugin gets nothing it would not get in the sandbox.
    const child = spawn(process.execPath, ['--disallow-code-generation-from-strings', CHILD, main], { cwd: resolve(dir), env: { PATH: process.env.PATH ?? '' }, stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    let settled = false;
    const finish = (r: PluginResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      done(r);
    };
    const timer = setTimeout(() => finish({ failure: 'error', message: 'timeout' }), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > MAX_OUTPUT) finish({ failure: 'error', message: 'output-too-large' });
    });
    child.on('error', () => finish({ failure: 'error' }));
    child.on('close', () => {
      try {
        finish(JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as PluginResponse);
      } catch {
        finish({ failure: 'error' });
      }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

/** Lists the plugin's tools: its name and MCP-shaped manifest, or a failure. */
export async function listPlugin(dir: string, timeoutMs?: number): Promise<{ name: string; tools: PluginManifestTool[] } | { failure: string }> {
  const r = await runPlugin(dir, { op: 'list' }, timeoutMs);
  if ('tools' in r) return r;
  return { failure: 'failure' in r ? r.failure : 'error' };
}

export interface PluginCheck {
  /** Bundle rules (format, paths, text, imports) and load failures. */
  bundleProblems: string[];
  /** Catalog intake and plugin tool rules, per tool. */
  toolProblems: string[];
  advisories: BundleIssue[];
  bundle?: PluginBundle;
  tools?: PluginManifestTool[];
  manifestHash?: string;
}

const issueText = (p: BundleIssue) => `${p.file !== undefined ? `${p.file}${p.line !== undefined ? `:${p.line}` : ''}: ` : ''}${p.code}: ${p.message}`;

/** Bundle, intake and plugin rules for the whole plugin (what `plugin:pack` and the server's draft check enforce). */
export async function checkPlugin(dir: string, opts: Pick<TryOptions, 'guard' | 'timeoutMs'> = {}): Promise<PluginCheck> {
  const listed = await listPlugin(dir, opts.timeoutMs);
  if ('failure' in listed) return { bundleProblems: [`plugin did not load: ${listed.failure}`], toolProblems: [], advisories: [] };
  const bundle = readBundle(dir, listed.name);
  const bundleProblems = pluginBundleProblems(bundle).map(issueText);
  const toolProblems: string[] = [];
  const many = pluginManifestProblem(listed.tools);
  if (many !== undefined) toolProblems.push(many);
  for (const t of listed.tools) {
    const problem = toolIntakeProblem(listed.name, t, opts.guard ?? {}) ?? pluginToolProblem(t);
    if (problem !== undefined) toolProblems.push(`${String(t.name).slice(0, 64)}: ${problem}`);
  }
  return { bundleProblems, toolProblems, advisories: bundleAdvisories(bundle), bundle, tools: listed.tools, manifestHash: manifestHash(listed.tools, devHash()) };
}

const HIDDEN_ERROR = '工具返回错误（详情超出可见级别，未展示）';
const rank = (l: DataLevel) => DATA_LEVELS.indexOf(l);

/**
 * Calls one tool locally with the bus's checks in the bus's order: bundle and plugin rules, catalog intake, argument
 * check, the call, result check, then trimming to the purpose's level and the input guard (spec 010 / 011 / 014).
 */
export async function tryTool(dir: string, tool: string, args: unknown, opts: TryOptions = {}): Promise<TryResult> {
  const checked = await checkPlugin(dir, opts);
  const base = { advisories: checked.advisories, ...(checked.bundle ? { bundleHash: bundleHash(checked.bundle, devHash()) } : {}), ...(checked.manifestHash ? { manifestHash: checked.manifestHash } : {}) };
  // Like a draft check: any bundle problem, or any tool the bus would not take, stops here.
  if (checked.bundle === undefined || checked.bundleProblems.length > 0) return { ok: false, stage: 'bundle', problems: checked.bundleProblems, ...base };
  const listedTool = checked.tools?.find((t) => t.name === tool);
  if (listedTool === undefined) checked.toolProblems.push(`unknown tool: ${tool.slice(0, 64)}`);
  if (listedTool === undefined || checked.toolProblems.length > 0) return { ok: false, stage: 'intake', problems: checked.toolProblems, ...base };
  const argsProblem = pluginArgsProblem(args);
  if (argsProblem !== undefined) return { ok: false, stage: 'args', problems: [argsProblem], ...base, output: argsProblem === 'plugin-args-handle' ? '插件参数不能包含句柄' : '插件参数过大' };
  const purpose = opts.purpose ?? 'clinical';
  const response = await runPlugin(dir, { op: 'call', tool, args, context: { purpose, scope: opts.scope ?? 'own' } }, opts.timeoutMs);
  const meta = listedTool._meta.guling;
  const descriptor: ToolDescriptor = { name: `${checked.bundle!.name}_${tool}`, connector: checked.bundle!.name, tool, title: listedTool.title, kind: meta.kind, level: meta.level, ...(meta.fieldLevels ? { fieldLevels: meta.fieldLevels } : {}) };
  const allowed = ACCESS_POLICY.purposes[purpose]?.maxLevel ?? 'L0';
  if ('failure' in response) {
    if (response.failure === 'tool') return { ok: false, stage: 'call', problems: ['tool-failure'], ...base, output: rank(meta.level) <= rank(allowed) ? (response.message ?? '') : HIDDEN_ERROR };
    return { ok: false, stage: 'call', problems: [response.failure, ...(response.message ? [response.message] : [])], ...base, output: '插件暂不可用' };
  }
  if ('tools' in response) return { ok: false, stage: 'call', problems: ['bad-response'], ...base, output: '插件暂不可用' };
  // A synthetic stand-in token: the local child never sees one, but the rule runs exactly as in the data plane.
  const token = `local.${randomBytes(24).toString('base64url')}`;
  const value: unknown = 'structured' in response ? response.structured : response.text;
  const blocked = pluginResultProblem(value, token);
  if (blocked !== undefined) return { ok: false, stage: 'result', problems: [blocked], ...base, output: '插件返回了不允许的内容，已拦截' };
  if ('structured' in response) {
    const r = redact(response.structured, descriptor, allowed);
    const g = inspectValue(r.value, opts.guard ?? {});
    return { ok: true, stage: 'done', problems: [], ...base, output: JSON.stringify(g.value), redacted: r.redacted, injection: g.hits.map((h) => h.rule) };
  }
  if (rank(meta.level) > rank(allowed)) return { ok: false, stage: 'result', problems: ['unstructured-above-level'], ...base, output: '结果无法按字段裁剪' };
  const g = inspectValue(response.text, opts.guard ?? {});
  return { ok: true, stage: 'done', problems: [], ...base, output: String(g.value), redacted: 0, injection: g.hits.map((h) => h.rule) };
}

// ---------------------------------------------------------------------------------------------------------------------
// `plugin:new` and `plugin:pack` (tools/plugin is a thin command line over these).

const TEMPLATE = fileURLToPath(new URL('../template/', import.meta.url));
const TEMPLATE_NAME = 'p-template';

/** `demo` or `p-demo` → `p-demo`; throws when the result is not a plugin name. */
export function pluginNameOf(input: string): string {
  const name = input.startsWith('p-') ? input : `p-${input}`;
  if (!PLUGIN_NAME.test(name)) throw new Error(`插件名称必须符合 p-<小写字母开头，小写字母、数字与连字符>，共 4–31 个字符：${input.slice(0, 64)}`);
  return name;
}

/** Copies the template into `targetDir` (which must not exist) with the plugin name filled in. */
export function scaffoldPlugin(name: string, targetDir: string): void {
  if (existsSync(targetDir)) throw new Error(`目录已存在：${targetDir}`);
  const copy = (from: string, to: string) => {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const src = join(from, entry.name);
      if (entry.isDirectory()) copy(src, join(to, entry.name));
      else if (entry.isFile()) writeFileSync(join(to, entry.name), readFileSync(src, 'utf8').replaceAll(TEMPLATE_NAME, name));
    }
  };
  copy(TEMPLATE, targetDir);
}

/** The workspace root above `dir` (holds `pnpm-workspace.yaml`), or undefined. */
export function workspaceRootOf(dir: string): string | undefined {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, 'pnpm-workspace.yaml'))) return d;
    if (dirname(d) === d) return undefined;
  }
}

export interface PackResult {
  file: string;
  bundleHash: string;
  manifestHash: string;
  advisories: BundleIssue[];
}

export class PackFailure extends Error {
  readonly problems: string[];
  constructor(message: string, problems: string[]) {
    super(message);
    this.name = 'PackFailure';
    this.problems = problems;
  }
}

/** Runs the plugin's own tests (`vitest run` in its directory); resolves to whether they passed. */
export function runPluginTests(dir: string, timeoutMs = 300_000): Promise<boolean> {
  const root = workspaceRootOf(dir);
  const bin = root === undefined ? undefined : join(root, 'node_modules', 'vitest', 'vitest.mjs');
  if (bin === undefined || !existsSync(bin)) return Promise.resolve(false);
  return new Promise((done) => {
    const child = spawn(process.execPath, [bin, 'run', '--root', resolve(dir)], { cwd: resolve(dir), stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, CI: '1' } });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', () => done(false));
    child.on('close', (code) => {
      clearTimeout(timer);
      done(code === 0);
    });
  });
}

/**
 * Checks (bundle, intake and plugin rules), runs the plugin's tests, then writes `<name>-<hash 8>.gplugin.json` with
 * only `src/**\/*.ts`. Throws `PackFailure` with the problems when anything fails.
 */
export async function packPlugin(dir: string, opts: { outDir?: string; runTests?: boolean; guard?: GuardOptions } = {}): Promise<PackResult> {
  const checked = await checkPlugin(dir, opts);
  const problems = [...checked.bundleProblems, ...checked.toolProblems];
  if (checked.bundle === undefined || problems.length > 0) throw new PackFailure('检查未通过', problems);
  if (opts.runTests !== false && !(await runPluginTests(dir))) throw new PackFailure('插件测试未通过', ['tests-failed']);
  const hash = bundleHash(checked.bundle, devHash());
  const file = join(resolve(opts.outDir ?? dir), `${checked.bundle.name}-${hash.slice(0, 8)}.gplugin.json`);
  const { format, name, files } = checked.bundle;
  writeFileSync(file, `${JSON.stringify({ format, name, files }, null, 2)}\n`);
  return { file, bundleHash: hash, manifestHash: checked.manifestHash!, advisories: checked.advisories };
}
