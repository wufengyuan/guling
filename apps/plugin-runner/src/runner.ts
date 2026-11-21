// Runner state: one load per boot, pinned tenant and plugin, manifest cached from a `list` sandbox (spec 038 design 3
// "POST /load", "按租户固定"). Transport-independent; control.ts and mcp.ts are thin HTTP layers over it.
import { join, posix } from 'node:path';
import { bundleHash, pluginBundleProblems } from '@guling/core';
import type { HashFn } from '@guling/crypto';
import { LOAD_TIMEOUT_MS, type SandboxOutcome } from './sandbox.ts';

export type RunnerClass = 'trial' | 'production';
export type SandboxStatus = 'gvisor' | 'unavailable' | 'pending';

export interface LoadRequest {
  tenantId: string;
  pluginId: string;
  pluginName: string;
  bundle: unknown;
  bundleHash: string;
}

export interface LoadedPlugin {
  pluginId: string;
  pluginName: string;
  bundleHash: string;
}

export interface RunnerStateView {
  runnerId: string;
  class: RunnerClass;
  bootNonce: string;
  sandbox: SandboxStatus;
  userns: string;
  tenantId: string | null;
  loaded: LoadedPlugin | null;
  /** How the container's own cgroup limits are protected (security review M2): reported so the server can refuse. */
  rootLimits: 'strict' | 'supervised';
  /** RUNNER_KEY_CHECK as configured (independent security review M2): the server refuses `shape` outside the dev form. */
  keyCheck: 'strict' | 'shape';
}

export type LoadErrorCode = 'already-loaded' | 'bundle-invalid' | 'load-failed' | 'not-ready';

export class RunnerError extends Error {
  readonly code: LoadErrorCode;
  readonly status: number;
  constructor(code: LoadErrorCode, status: number, message: string) {
    super(message);
    this.name = 'RunnerError';
    this.code = code;
    this.status = status;
  }
}

export interface ToolCallContext {
  purpose: 'clinical' | 'qc_audit' | 'research';
  scope: 'own' | 'space';
}

export interface RunnerDeps {
  /** The deployment suite's hash of source bundles (spec 021 table A A8); default intl SHA-256. */
  bundleHash?: HashFn;
  /** RUNNER_CGROUP_ROOT_LIMITS as configured (reported in /state; absent = strict). */
  rootLimits?: 'strict' | 'supervised';
  /** RUNNER_KEY_CHECK as configured (reported in /state; absent = strict). */
  keyCheck?: 'strict' | 'shape';
  runnerId: string;
  runnerClass: RunnerClass;
  bootNonce: string;
  userns: string;
  /** Where bundle files are written (root, 0444; directories 0555); mounted read-only at /plugin. */
  sourceDir: string;
  writeSource(path: string, content: string): void;
  makeSourceDir(path: string): void;
  sandbox: { run(request: unknown, options?: { timeoutMs?: number }): Promise<SandboxOutcome> };
  /** Called after a failed load and on recycle: the runner process ends (restart: always brings a new container). */
  exit(reason: string): void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function parseLoadRequest(body: unknown): LoadRequest | undefined {
  if (!isRecord(body)) return undefined;
  const { tenantId, pluginId, pluginName, bundle, bundleHash: hash } = body;
  if (typeof tenantId !== 'string' || !UUID.test(tenantId)) return undefined;
  if (typeof pluginId !== 'string' || !UUID.test(pluginId)) return undefined;
  if (typeof pluginName !== 'string' || typeof hash !== 'string' || !HASH.test(hash)) return undefined;
  return { tenantId, pluginId, pluginName, bundle, bundleHash: hash };
}

export class Runner {
  private readonly deps: RunnerDeps;
  sandboxStatus: SandboxStatus = 'pending';
  private tenantId: string | null = null;
  private loaded: LoadedPlugin | null = null;
  private loadStarted = false;
  private manifest: Record<string, unknown>[] | null = null;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
  }

  state(): RunnerStateView {
    return {
      runnerId: this.deps.runnerId,
      class: this.deps.runnerClass,
      bootNonce: this.deps.bootNonce,
      sandbox: this.sandboxStatus,
      userns: this.deps.userns,
      tenantId: this.tenantId,
      loaded: this.loaded,
      rootLimits: this.deps.rootLimits ?? 'strict',
      keyCheck: this.deps.keyCheck ?? 'strict',
    };
  }

  get pinnedTenant(): string | null {
    return this.tenantId;
  }

  get plugin(): LoadedPlugin | null {
    return this.loaded;
  }

  get tools(): Record<string, unknown>[] | null {
    return this.manifest;
  }

  /** Accepted once per boot. Any failure after the request is accepted ends the runner. */
  async load(request: LoadRequest): Promise<{ bootNonce: string; ready: true }> {
    if (this.loadStarted) throw new RunnerError('already-loaded', 409, '本运行容器已加载插件');
    if (this.sandboxStatus !== 'gvisor') throw new RunnerError('not-ready', 503, '沙箱不可用');
    this.loadStarted = true;
    // Pinned before anything else: a failed load still never serves another tenant (the runner exits).
    this.tenantId = request.tenantId;
    try {
      const problems = pluginBundleProblems(request.bundle, request.pluginName);
      const bundle = request.bundle as { files: Record<string, string> };
      if (problems.length > 0 || bundleHash(bundle, this.deps.bundleHash) !== request.bundleHash) throw new RunnerError('bundle-invalid', 400, '源码包无效或杂凑不一致');
      this.writeBundle(bundle.files);
      const outcome = await this.deps.sandbox.run({ op: 'list', name: request.pluginName }, { timeoutMs: LOAD_TIMEOUT_MS });
      const tools = outcome.ok ? outcome.response.tools : undefined;
      if (!Array.isArray(tools) || !tools.every(isRecord)) throw new RunnerError('load-failed', 422, '插件加载失败');
      this.manifest = tools;
      this.loaded = { pluginId: request.pluginId, pluginName: request.pluginName, bundleHash: request.bundleHash };
      return { bootNonce: this.deps.bootNonce, ready: true };
    } catch (error) {
      queueMicrotask(() => this.deps.exit('load-failed'));
      if (error instanceof RunnerError) throw error;
      throw new RunnerError('load-failed', 422, '插件加载失败');
    }
  }

  /** `src/a/b.ts` → `<sourceDir>/a/b.ts` (paths were checked by pluginBundleProblems). */
  private writeBundle(files: Record<string, string>): void {
    for (const path of Object.keys(files).toSorted()) {
      const relative = posix.normalize(path).replace(/^src\//, '');
      if (relative.startsWith('..') || posix.isAbsolute(relative)) throw new RunnerError('bundle-invalid', 400, '源码包无效或杂凑不一致');
      const parts = relative.split('/');
      for (let i = 1; i < parts.length; i++) this.deps.makeSourceDir(join(this.deps.sourceDir, ...parts.slice(0, i)));
      this.deps.writeSource(join(this.deps.sourceDir, ...parts), files[path] as string);
    }
  }

  /** Runs one tool in a fresh sandbox. The request carries tool, arguments and purpose/scope only — never a token. */
  async call(tool: string, args: unknown, context: ToolCallContext): Promise<SandboxOutcome> {
    if (this.loaded === null) return { ok: false, reason: 'unavailable' };
    return this.deps.sandbox.run({ op: 'call', name: this.loaded.pluginName, tool, args, context });
  }

  recycle(): void {
    this.deps.exit('recycle');
  }
}
