// PX gates part B driver helpers (NOT product). Runs on the Mac. Part A's lib.ts (instances over the ACP bridge,
// stamp-verifying upstream with the scripted sim model) is reused; run.sh points it at this project's ports.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { px } from '../px-gates/lib.ts';

export const GULING = resolve(import.meta.dirname, '../..');
export const OUT = join(GULING, '.tmp', 'px-gates-b');
mkdirSync(join(OUT, 'archives'), { recursive: true });
export const save = (name: string, v: unknown) => { const f = join(OUT, name); writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v, null, 2)); return f; };
export const secrets = (): Record<string, string> => Object.fromEntries(readFileSync(join(OUT, 'secrets.env'), 'utf8').trim().split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2) as [string, string]));
export async function ds<T = any>(path: string, body: unknown = {}): Promise<T> {
  const r = await fetch('http://127.0.0.1:17810' + path, { method: path === '/state' ? 'GET' : 'POST', body: path === '/state' ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  return (await r.json()) as T;
}
export const YAML = (await import(join(GULING, 'node_modules/.pnpm/yaml@2.8.1/node_modules/yaml/dist/index.js'))) as typeof import('yaml');
export const SBX_MOUNTS = [{ src: '/opt/pxbsbx', dst: '/opt/pxb' }, { src: '/opt/core', dst: '/opt/core' }, { src: '/opt/yaml', dst: '/opt/yaml' }, { src: '/opt/certs', dst: '/opt/certs' }, { src: '/opt/archives', dst: '/archives' }];
export const DSH = '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js';

/** One-shot sandbox. pkgUrl: give it the `pkg` relay (package-source); otherwise no network at all (--host-uds=none). */
export async function sbx(id: string, cmd: string[], o: { keepDirs?: boolean; pkgUrl?: string; env?: Record<string, string>; mounts?: { src: string; dst: string; ro?: boolean }[]; patches?: string[]; timeoutMs?: number; args?: string[]; uds?: boolean } = {}) {
  const r = await px('/exec', {
    id, keepDirs: o.keepDirs ?? false, timeoutMs: o.timeoutMs ?? 300_000, patches: o.patches,
    upstreams: o.pkgUrl ? { pkg: o.pkgUrl } : {}, hostUds: o.pkgUrl || o.uds ? 'open' : 'none',
    mounts: [...SBX_MOUNTS, ...(o.mounts ?? [])], args: o.args,
    env: { PX_FWD: 'pkg=18082', npm_config_update_notifier: 'false', PX_EXEC: JSON.stringify(cmd), ...o.env },
  });
  return { code: r.code as number, runMs: r.runMs as number, memoryPeakMiB: r.memoryPeakMiB as number, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '').slice(-3000), relay: (r.relayLog ?? []).map((e: any) => `${e.decision} ${e.method ?? ''} ${e.path ?? e.reason}`), timedOut: r.timedOut as boolean };
}
export const sh = (script: string) => ['/bin/sh', '-c', script];
export const REG = '--registry=http://127.0.0.1:18082/';

/** pnpm lockfile -> { "name@version": integrity } over `packages`, plus the snapshot keys. */
export function lockPackages(text: string): { packages: Record<string, string>; snapshots: string[] } {
  const d = YAML.parse(text) ?? {};
  const packages: Record<string, string> = {};
  for (const [k, v] of Object.entries(d.packages ?? {})) packages[k] = (v as any)?.resolution?.integrity ?? '?';
  return { packages, snapshots: Object.keys(d.snapshots ?? {}).toSorted() };
}
