// Host-process side of the launcher IPC channel (spec 039 design 3.1). Requests carry a numeric rid; `start` and
// `restart` responses are preceded by two `stdio` events whose handles are the sandbox's stdin and stdout sockets.
import type { Socket } from 'node:net';
import { LauncherError, type InstanceStat, type LauncherErrorCode, type LauncherEvent, type LauncherHealth, type CreateParams, type PrepExec, type PrepAllocation, type ProfileMountParams } from '../launcher-protocol.ts';

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; stdin?: Socket; stdout?: Socket };
export type InitEvent = Extract<LauncherEvent, { ev: 'init' }>;

export interface SandboxStdio {
  gen: number;
  stdin: Socket;
  stdout: Socket;
}

export class LauncherLink {
  private readonly sendRaw: (msg: unknown) => void;
  private rid = 0;
  private readonly pending = new Map<number, Pending>();
  private initResolve!: (e: InitEvent) => void;
  /** First event of the launcher: host secret and mTLS material (N6). */
  readonly init: Promise<InitEvent> = new Promise((r) => (this.initResolve = r));
  onExit: (id: string, gen: number, code: number | null, signal: string | null) => void = () => undefined;

  constructor(send: (msg: unknown) => void) {
    this.sendRaw = send;
  }

  receive(msg: unknown, handle?: unknown): void {
    if (typeof msg !== 'object' || msg === null) return;
    const m = msg as Record<string, unknown>;
    if (m.ev === 'init') return this.initResolve(m as unknown as InitEvent);
    if (m.ev === 'exited') return this.onExit(String(m.id), Number(m.gen), (m.code as number | null) ?? null, (m.signal as string | null) ?? null);
    if (m.ev === 'stdio') {
      const p = this.pending.get(Number(m.rid));
      if (p === undefined) {
        (handle as Socket | undefined)?.destroy();
        return;
      }
      if (m.which === 'stdin') p.stdin = handle as Socket;
      else p.stdout = handle as Socket;
      return;
    }
    if (typeof m.rid !== 'number') return;
    const p = this.pending.get(m.rid);
    if (p === undefined) return;
    this.pending.delete(m.rid);
    if (m.ok === true) {
      const result = m.result as Record<string, unknown> | undefined;
      if (p.stdin !== undefined || p.stdout !== undefined) p.resolve({ ...result, stdin: p.stdin, stdout: p.stdout });
      else p.resolve(result);
    } else p.reject(new LauncherError((m.code as LauncherErrorCode) ?? 'internal', String(m.message ?? 'launcher error')));
  }

  /** All outstanding requests fail (the launcher went away). */
  failAll(): void {
    for (const [rid, p] of this.pending) {
      this.pending.delete(rid);
      p.reject(new LauncherError('internal', 'launcher unavailable'));
    }
  }

  private request<T>(body: Record<string, unknown>): Promise<T> {
    const rid = ++this.rid;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(rid, { resolve: resolve as (v: unknown) => void, reject });
      try {
        this.sendRaw({ ...body, rid });
      } catch {
        this.pending.delete(rid);
        reject(new LauncherError('internal', 'launcher unavailable'));
      }
    });
  }

  private withStdio(body: Record<string, unknown>): Promise<SandboxStdio> {
    return this.request<SandboxStdio>(body).then((r) => {
      if (r.stdin === undefined || r.stdout === undefined) throw new LauncherError('internal', 'stdio not received');
      return r;
    });
  }

  create(params: CreateParams): Promise<{ quotaMiB: number; dataRetained: boolean }> {
    return this.request({ op: 'create', params });
  }
  start(id: string): Promise<SandboxStdio> {
    return this.withStdio({ op: 'start', id });
  }
  restart(id: string, params?: CreateParams): Promise<SandboxStdio> {
    return this.withStdio({ op: 'restart', id, ...(params === undefined ? {} : { params }) });
  }
  stop(id: string, keepData: boolean): Promise<{ dataRetained: boolean }> {
    return this.request({ op: 'stop', id, keepData });
  }
  instructions(id: string, files: { path: string; content: string }[]): Promise<void> {
    return this.request({ op: 'instructions', id, files });
  }
  pin(tenantId: string): Promise<{ tenantId: string }> {
    return this.request({ op: 'pin', tenantId });
  }
  health(): Promise<LauncherHealth> {
    return this.request({ op: 'health' });
  }
  stats(): Promise<InstanceStat[]> {
    return this.request({ op: 'stats' });
  }
  // Spec 040
  prepareSetup(id: string, generation: number, pnpmRc: Record<string, number>, allocation: PrepAllocation): Promise<void> {
    return this.request({ op: 'prepare-setup', id, generation, pnpmRc, allocation });
  }
  prepare(id: string, generation: number, runs: PrepExec[], env: Record<string, string>): Promise<{ exit: number; ms: number; present: string[]; report: string }> {
    return this.request({ op: 'prepare', id, generation, runs, env });
  }
  verify(id: string, generation: number, exec: PrepExec, profileFiles: { name: string; content: string }[], profile: ProfileMountParams): Promise<{ code: number; stdout: string; ms: number }> {
    return this.request({ op: 'verify', id, generation, exec, profileFiles, profile });
  }
  rebuild(id: string): Promise<void> {
    return this.request({ op: 'rebuild', id });
  }
  workspace(id: string, wsop: 'quarantine' | 'index-skills' | 'export' | 'reset' | 'read-skill' | 'index-plugins', cwd?: string, name?: string): Promise<Record<string, unknown>> {
    return this.request({ op: 'workspace', id, wsop, ...(cwd === undefined ? {} : { cwd }), ...(name === undefined ? {} : { name }) });
  }
  // Spec 043 AC7
  authoringPack(id: string, dir: string, limits: { files: number; bytes: number }): Promise<{ archiveBase64: string } | { failure: { code: string; items: string[] } }> {
    return this.request({ op: 'authoring-pack', id, dir, limits });
  }
  // Spec 053
  workspaceSeed(id: string, target: string, files: { path: string; base64: string }[]): Promise<Record<string, unknown>> {
    return this.request({ op: 'workspace-seed', id, target, files });
  }
  dropGenerations(id: string, keep: number): Promise<void> {
    return this.request({ op: 'drop-generations', id, keep });
  }
  // Spec 041
  build(id: string, generation: number, exec: PrepExec, packages: { name: string; version: string; integrity: string }[]): Promise<{ ms: number }> {
    return this.request({ op: 'build', id, generation, exec, packages });
  }
  /** Intake jobs: the body's fields are passed through; the launcher's parser refuses anything off-shape. */
  intake(kind: 'scan' | 'vuln' | 'reference' | 'read-file' | 'done', body: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    return this.request({ ...body, op: `intake-${kind}` } as never);
  }
}
