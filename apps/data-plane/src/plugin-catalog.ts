// Spec 038 design 5: the plugin catalog — every 10 s (and on the server's refreshPluginCatalog) the data plane reads
// the valid runner assignments through `plugin_catalog_assignments()`, lists each ready runner's tools with a
// `typ: catalog` token (aud = plugin uuid, bound to runner, bundle and tenant), applies the intake and plugin rules and
// compares the manifest hash. Entries are scoped: published tools only in their tenant's space, draft tools only in
// the trial sessions binding that draft on that runner. Eviction stops new calls, waits for in-flight ones (≤ 15 s,
// then aborts them) and confirms (AC11).
import { manifestHash as manifestHashOf, pluginManifestProblem, pluginToolProblem, toolIntakeProblem, type DataLevel, type GuardOptions, type ListedTool, type PluginDraftBinding, type PluginProblem, type PluginToolSource, type ToolDescriptor, type ToolKind } from '@guling/core';
import type { HashFn, ServiceTokenSigner } from '@guling/crypto';
import { logSafe, type CatalogEntry } from './catalog.ts';

/** What the data plane needs from an assignment (plugin_catalog_assignments row). */
export interface PluginAssignment {
  runnerId: string;
  tenantId: string;
  spaceId: string;
  class: 'trial' | 'production';
  pluginId: string;
  pluginName: string;
  draftId: string | null;
  versionId: string | null;
  bundleHash: string;
  manifestHash: string | null;
  runnerInstance: string | null;
  status: 'loading' | 'ready' | 'restarted' | 'evicting';
}

export interface PluginEntry extends CatalogEntry {
  plugin: NonNullable<ToolDescriptor['plugin']>;
}

type Rpc = (url: string, token: string, method: string, params: Record<string, unknown>, timeoutMs: number, limitBytes: number) => Promise<unknown>;

/** Catalog reads: 5 s and 128 KiB per answer (design 5). */
export const CATALOG_TIMEOUT_MS = 5_000;
export const CATALOG_LIMIT_BYTES = 128 * 1024;
/** Eviction waits this long for in-flight calls, then aborts them. */
export const EVICT_WAIT_MS = 15_000;

interface RunnerEntries {
  assignment: PluginAssignment;
  entries: PluginEntry[];
}

export class PluginCatalog implements PluginToolSource {
  private byRunner = new Map<string, RunnerEntries>();
  /** Runners being evicted or found anomalous after a call: no entries until the assignment's instance changes. */
  private readonly blocked = new Map<string, string | null>();
  private readonly inflight = new Map<string, Set<AbortController>>();
  private timer: NodeJS.Timeout | undefined;
  private readonly source: () => Promise<PluginAssignment[]>;
  private readonly runnerUrl: (runnerId: string) => string | undefined;
  private readonly signer: ServiceTokenSigner;
  private readonly manifestHashFn: HashFn;
  private readonly rpc: Rpc;
  private readonly guard: GuardOptions;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly evictWaitMs: number;
  private readonly markAnomalous: (runnerId: string, runnerInstance: string | null) => Promise<void>;

  constructor(deps: { source: () => Promise<PluginAssignment[]>; runnerUrl: (runnerId: string) => string | undefined; signer: ServiceTokenSigner; /** The suite's hash of manifests (spec 021 A8). */ manifestHash: HashFn; rpc: Rpc; guard?: GuardOptions; log?: (e: Record<string, unknown>) => void; evictWaitMs?: number; markAnomalous?: (runnerId: string, runnerInstance: string | null) => Promise<void> }) {
    this.source = deps.source;
    this.runnerUrl = deps.runnerUrl;
    this.signer = deps.signer;
    this.manifestHashFn = deps.manifestHash;
    this.rpc = deps.rpc;
    this.guard = deps.guard ?? {};
    this.log = deps.log ?? (() => undefined);
    this.evictWaitMs = deps.evictWaitMs ?? EVICT_WAIT_MS;
    this.markAnomalous = deps.markAnomalous ?? (async () => undefined);
  }

  /** The session's plugin tools: published ones of its space (tenant-pinned runners), and its bound drafts. */
  entries(scope: { tenantId: string; spaceId: string; pluginDrafts: readonly PluginDraftBinding[] | null }): ToolDescriptor[] {
    const out: ToolDescriptor[] = [];
    for (const { assignment: a, entries } of this.byRunner.values()) {
      if (a.tenantId !== scope.tenantId || a.spaceId !== scope.spaceId || this.blocked.has(a.runnerId)) continue;
      if (a.class === 'production') {
        out.push(...entries);
        continue;
      }
      // Draft tools: only in the trial session that binds this draft at this hash on this runner (design 5).
      const bound = scope.pluginDrafts?.some((b) => b.draftId === a.draftId && b.bundleHash === a.bundleHash && b.runnerId === a.runnerId && b.pluginId === a.pluginId) === true;
      if (bound) out.push(...entries);
    }
    return out;
  }

  /** The assignment and runner URL of an entry, or undefined when it is no longer in the catalog. */
  live(runnerId: string): { assignment: PluginAssignment; url: string } | undefined {
    const r = this.byRunner.get(runnerId);
    const url = this.runnerUrl(runnerId);
    if (r === undefined || url === undefined || this.blocked.has(runnerId)) return undefined;
    return { assignment: r.assignment, url };
  }

  private tokenFor(a: PluginAssignment): string {
    return this.signer.sign({ sub: 'data-plane', aud: a.pluginId, typ: 'catalog', runner: a.runnerId, bundle: a.bundleHash, tenantId: a.tenantId }, 60);
  }

  /** Lists one runner's tools; returns the manifest, problems and whether it was collected. */
  private async collect(a: PluginAssignment): Promise<{ collected: boolean; manifest: ListedTool[]; manifestHash: string | null; problems: PluginProblem[]; entries: PluginEntry[] }> {
    const url = this.runnerUrl(a.runnerId);
    if (url === undefined) throw new Error('unknown runner');
    const token = this.tokenFor(a);
    await this.rpc(url, token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'guling-data-plane', version: '1' } }, CATALOG_TIMEOUT_MS, CATALOG_LIMIT_BYTES);
    const listed = (await this.rpc(url, token, 'tools/list', {}, CATALOG_TIMEOUT_MS, CATALOG_LIMIT_BYTES)) as { tools?: ListedTool[] };
    const tools = Array.isArray(listed.tools) ? listed.tools : [];
    const problems: PluginProblem[] = [];
    const manifestProblem = pluginManifestProblem(tools);
    if (manifestProblem !== undefined) problems.push({ code: manifestProblem, message: '插件工具数量超过上限（16 个）' });
    const entries: PluginEntry[] = [];
    for (const t of tools) {
      const intake = toolIntakeProblem(a.pluginName, t, this.guard);
      const rule = pluginToolProblem(t);
      if (intake !== undefined || rule !== undefined) {
        problems.push({ code: rule ?? 'intake', tool: logSafe(t.name, 48), message: rule !== undefined ? PROBLEM_TEXT[rule] ?? '工具不符合插件规则' : `工具不符合收录规则：${logSafe(intake, 120)}` });
        this.log({ level: 'warn', event: 'catalog.tool-skipped', connector: a.pluginName, tool: logSafe(t.name), problem: logSafe(rule ?? intake) });
        continue;
      }
      const meta = t._meta!.guling as { kind: ToolKind; level: DataLevel; fieldLevels?: Record<string, DataLevel> };
      entries.push({
        name: `${a.pluginName}_${t.name}`,
        connector: a.pluginName,
        tool: t.name,
        title: t.title ?? t.name,
        kind: meta.kind,
        level: meta.level,
        ...(meta.fieldLevels ? { fieldLevels: meta.fieldLevels } : {}),
        description: t.description ?? '',
        inputSchema: t.inputSchema ?? { type: 'object' },
        plugin: { pluginId: a.pluginId, runnerId: a.runnerId, tenantId: a.tenantId, spaceId: a.spaceId, bundleHash: a.bundleHash, trial: a.class === 'trial', ...(a.draftId ? { draftId: a.draftId } : {}), ...(a.versionId ? { versionId: a.versionId } : {}) },
      });
    }
    const hash = manifestHashOf(tools, this.manifestHashFn);
    // Production: the manifest must be the approved one, else nothing is collected (plugin.manifest-mismatch).
    if (a.class === 'production' && a.manifestHash !== hash) {
      this.log({ level: 'alert', event: 'plugin.manifest-mismatch', tenantId: a.tenantId, pluginId: a.pluginId, runnerId: a.runnerId, expected: a.manifestHash, actual: hash });
      return { collected: false, manifest: tools, manifestHash: hash, problems: [...problems, { code: 'manifest-mismatch', message: '工具清单与批准时不一致' }], entries: [] };
    }
    if (problems.length > 0) return { collected: false, manifest: tools, manifestHash: hash, problems, entries: [] };
    // A trial whose check passed earlier: the manifest must still be the checked one.
    if (a.class === 'trial' && a.manifestHash !== null && a.manifestHash !== hash) {
      return { collected: false, manifest: tools, manifestHash: hash, problems: [{ code: 'manifest-mismatch', message: '工具清单与检查时不一致，请重新检查' }], entries: [] };
    }
    return { collected: true, manifest: tools, manifestHash: hash, problems, entries };
  }

  /** Periodic refresh of every ready assignment (runners in parallel). */
  async refresh(): Promise<void> {
    let all: PluginAssignment[];
    try {
      all = await this.source();
    } catch (error) {
      this.log({ level: 'warn', event: 'plugin.catalog-source-failed', error: logSafe(error, 200) });
      return;
    }
    const next = new Map<string, RunnerEntries>();
    await Promise.all(
      all.map(async (a) => {
        if (a.status !== 'ready') return;
        // An anomalous runner stays out until its assignment shows another observed instance (server recycled it).
        if (this.blocked.has(a.runnerId)) {
          if (this.blocked.get(a.runnerId) === a.runnerInstance) return;
          this.blocked.delete(a.runnerId);
        }
        const prev = this.byRunner.get(a.runnerId);
        if (prev !== undefined && sameAssignment(prev.assignment, a)) {
          next.set(a.runnerId, { assignment: a, entries: prev.entries });
          return;
        }
        try {
          const r = await this.collect(a);
          if (r.collected) next.set(a.runnerId, { assignment: a, entries: r.entries });
        } catch (error) {
          this.log({ level: 'warn', event: 'plugin.runner-unavailable', runnerId: a.runnerId, error: logSafe(error, 120) });
        }
      }),
    );
    this.byRunner = next;
  }

  /** The server's refreshPluginCatalog for one runner (after a load). Undefined = no valid assignment. */
  async refreshRunner(runnerId: string): Promise<{ runnerId: string; collected: boolean; manifest: unknown[]; manifestHash: string | null; problems: PluginProblem[] } | undefined> {
    const a = (await this.source()).find((x) => x.runnerId === runnerId);
    if (a === undefined || a.status !== 'ready') return undefined;
    // Security review M1: a block holds until the assignment shows another supervisor-observed instance.
    if (this.blocked.has(runnerId)) {
      if (this.blocked.get(runnerId) === a.runnerInstance) return undefined;
      this.blocked.delete(runnerId);
    }
    const r = await this.collect(a);
    if (r.collected) this.byRunner.set(runnerId, { assignment: a, entries: r.entries });
    else this.byRunner.delete(runnerId);
    const manifest = r.manifest.map((t) => ({
      name: String(t.name),
      busName: `${a.pluginName}_${String(t.name)}`,
      title: t.title ?? String(t.name),
      description: t.description ?? '',
      kind: (t._meta?.guling as { kind?: string } | undefined)?.kind ?? 'read',
      level: (t._meta?.guling as { level?: string } | undefined)?.level ?? 'L0',
      inputSchema: t.inputSchema ?? { type: 'object' },
      _meta: t._meta,
    }));
    return { runnerId, collected: r.collected, manifest, manifestHash: r.manifestHash, problems: r.problems };
  }

  /** In-flight bookkeeping (the invoker): undefined = evicting / unknown, the call must not start. */
  begin(runnerId: string): AbortController | undefined {
    if (this.blocked.has(runnerId) || !this.byRunner.has(runnerId)) return undefined;
    const set = this.inflight.get(runnerId) ?? new Set<AbortController>();
    const c = new AbortController();
    set.add(c);
    this.inflight.set(runnerId, set);
    return c;
  }

  end(runnerId: string, c: AbortController): void {
    const set = this.inflight.get(runnerId);
    set?.delete(c);
    if (set !== undefined && set.size === 0) this.inflight.delete(runnerId);
  }

  inflightCount(runnerId: string): number {
    return this.inflight.get(runnerId)?.size ?? 0;
  }

  /** After a failed supervisor verify: out of the catalog until the server recycles the runner (instance changes). */
  block(runnerId: string): void {
    this.blocked.set(runnerId, this.byRunner.get(runnerId)?.assignment.runnerInstance ?? null);
    this.byRunner.delete(runnerId);
  }

  /**
   * Security review M1: the anomaly is made durable in the assignment (status `restarted`), so a runner that tidies up
   * afterwards is never reused without a supervisor-confirmed recycle (the server's poll recycles `restarted`).
   */
  async anomaly(runnerId: string): Promise<void> {
    const instance = this.byRunner.get(runnerId)?.assignment.runnerInstance ?? this.blocked.get(runnerId) ?? null;
    this.block(runnerId);
    this.blocked.set(runnerId, instance);
    try {
      await this.markAnomalous(runnerId, instance);
    } catch (error) {
      this.log({ level: 'alert', event: 'plugin.anomaly-mark-failed', runnerId, error: logSafe(error, 120) });
    }
  }

  /** AC11: evicting → no new calls; wait for in-flight calls (≤ 15 s), abort the rest; remove; confirm. */
  async evict(runnerId: string): Promise<{ evicted: true; aborted: number }> {
    this.block(runnerId);
    const until = Date.now() + this.evictWaitMs;
    while (this.inflightCount(runnerId) > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    let aborted = 0;
    for (const c of this.inflight.get(runnerId) ?? []) {
      c.abort();
      aborted++;
    }
    this.inflight.delete(runnerId);
    return { evicted: true, aborted };
  }

  start(intervalMs = 10_000): void {
    this.timer ??= setInterval(() => void this.refresh(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

const sameAssignment = (x: PluginAssignment, y: PluginAssignment) =>
  x.tenantId === y.tenantId && x.pluginId === y.pluginId && x.bundleHash === y.bundleHash && x.runnerInstance === y.runnerInstance && x.manifestHash === y.manifestHash && x.draftId === y.draftId && x.versionId === y.versionId && x.class === y.class;

const PROBLEM_TEXT: Record<string, string> = {
  'tool-not-read-only': '插件工具只能是只读工具',
  'level-too-high': '插件工具的级别不能高于 L2',
  'identifiers-declared': '插件工具不能声明标识字段',
  'handle-params-declared': '插件工具不能声明句柄参数',
  'too-many-tools': '插件工具数量超过上限（16 个）',
};
