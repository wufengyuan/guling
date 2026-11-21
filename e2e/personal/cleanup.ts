// Shared clean-up of the spec 040 full-stack suites: the personal instances a suite created are stopped through the
// administrator interface and their data dropped on the host (control API `DELETE /instances/{id}?keepData=0`, with the
// host secret from the tools/stack custody copy), so the personal hosts can be recycled for other tenants (the browser
// end-to-end run uses a fresh tenant). Synthetic data only.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import type { Database } from '@guling/db';
import { ensureEnv } from '../../tools/stack/src/env.ts';
import { ENV_PATH } from '../../tools/stack/src/compose.ts';

const DRIVER = readFileSync(join(import.meta.dirname, 'prt-driver.mjs'), 'utf8');
const SECRET: Record<string, string> = { 'runtime-dsh-p1': 'RUNTIME_HOST_SECRET_P1', 'runtime-dsh-p2': 'RUNTIME_HOST_SECRET_P2', 'runtime-dsh-prt': 'RUNTIME_HOST_SECRET_PRT', 'runtime-dsh-pn1': 'RUNTIME_HOST_SECRET_PN1' };

/**
 * Stops (`stop`) and then drops the data of every personal and authoring (spec 043) instance of the given members (never
 * anyone else's). Spec 045 (security review L2): a missing host secret, a failed `docker exec` or a host answer other than
 * 2xx / 404 is an error — the row is then left as it is (never marked stopped), and the call throws after trying the rest.
 */
export async function dropMemberInstances(owner: Database, memberIds: readonly string[], stop: (instanceId: string) => Promise<unknown>): Promise<void> {
  const env = ensureEnv(ENV_PATH);
  const rows = (await owner.withOwner((tx) => tx.query<{ id: string; host_id: string; status: string }>("select id, host_id, status from kernel_instances where instance_class in ('personal', 'authoring') and member_id = any($1)", [memberIds]))).rows;
  const failures: string[] = [];
  for (const r of rows) {
    if (['starting', 'ready', 'draining'].includes(r.status)) {
      await stop(r.id).catch(() => undefined);
      // The host refuses to delete a running instance: wait for the stop to land (at most 90 s).
      for (let i = 0; i < 45; i++) {
        const st = (await owner.withOwner((tx) => tx.query<{ status: string }>('select status from kernel_instances where id = $1', [r.id]))).rows[0]?.status;
        if (st === undefined || !['starting', 'ready', 'draining'].includes(st)) break;
        await new Promise((res) => setTimeout(res, 2000));
      }
    }
    const name = SECRET[r.host_id];
    const secret = name === undefined ? undefined : env[name];
    if (secret === undefined || secret === '') {
      failures.push(`${r.id}: host ${r.host_id} has no recorded secret`);
      continue;
    }
    const out = spawnSync('docker', ['exec', '-i', '-w', '/app/apps/runtime-host', '-e', `RT_SECRET=${secret}`, '-e', `RT_REQ=${JSON.stringify({ op: 'raw', method: 'DELETE', path: `/instances/${r.id}?keepData=0` })}`, `guling-${r.host_id}-1`, 'node', '--input-type=module', '-'], { input: DRIVER, encoding: 'utf8', timeout: 60_000 });
    let status: number | undefined;
    try {
      status = (JSON.parse(out.stdout.trim().split('\n').pop() ?? '') as { status?: number }).status;
    } catch {
      status = undefined;
    }
    if (out.error !== undefined || out.status !== 0 || status === undefined || !((status >= 200 && status < 300) || status === 404)) {
      failures.push(`${r.id}: drop failed (exit ${String(out.status)}, host status ${String(status)})`);
      continue;
    }
    await owner.withOwner((tx) => tx.query("update kernel_instances set status = 'stopped', data_retained = false where id = $1", [r.id]));
  }
  if (failures.length > 0) throw new Error(`个人实例清理失败：${failures.join('; ')}`);
}
