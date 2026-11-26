// Client side of runtime-host: launches a plan remotely and exposes the same StdioChannel as launchLocal.
import { WebSocket } from 'ws';
import { KernelError, type LaunchPlanInput, type StdioChannel } from '@guling/kernel-port';

export interface RemoteHost {
  /** e.g. http://runtime-dsh-0-2-2:7070 */
  baseUrl: string;
  secret: string;
}

export async function launchRemote(host: RemoteHost, plan: LaunchPlanInput): Promise<StdioChannel> {
  const res = await fetch(`${host.baseUrl}/instances`, { method: 'POST', headers: { ...authOf(host), 'content-type': 'application/json' }, body: JSON.stringify(plan) });
  return attach(host, plan.instanceId, res);
}

/** In-place restart through runtime-host (ADR-0017): the host reuses the plan it validated at creation. */
export async function relaunchRemote(host: RemoteHost, instanceId: string): Promise<StdioChannel> {
  // Bounded: the host may wait up to its kill grace for a hung process before restarting it.
  const res = await fetch(`${host.baseUrl}/instances/${encodeURIComponent(instanceId)}/restart`, { method: 'POST', headers: authOf(host), signal: AbortSignal.timeout(30_000) });
  return attach(host, instanceId, res);
}

/** Instance ids the host knows (startup reconciliation). */
export async function listRemote(host: RemoteHost): Promise<string[]> {
  const res = await fetch(`${host.baseUrl}/instances`, { headers: authOf(host), signal: AbortSignal.timeout(10_000) });
  if (res.status !== 200) throw new KernelError('launch-failed', `runtime-host HTTP ${res.status}`);
  return ((await res.json()) as { instanceId: string }[]).map((i) => i.instanceId);
}

/** Spec 052: largest stdin frame sent to a runtime host (its WebSocket accepts ≤ 1 MiB). */
export const STDIN_FRAME_BYTES = 256 * 1024;
const authOf = (host: RemoteHost) => ({ authorization: `Bearer ${host.secret}` });

async function attach(host: RemoteHost, instanceId: string, res: Response): Promise<StdioChannel> {
  if (res.status !== 201) {
    const body = (await res.json().catch(() => ({}))) as { details?: string[] };
    throw new KernelError('launch-failed', `runtime-host HTTP ${res.status} ${(body.details ?? []).join('; ')}`);
  }
  return attachRemote(host, instanceId, res);
}

/**
 * Attaches the stdio WebSocket of a created (201) instance. `killQuery` is appended to the DELETE that `kill()` sends:
 * a personal host keeps the instance's data with `keepData=1` (spec 039: the pool removes data explicitly).
 */
export async function attachRemote(host: RemoteHost, instanceId: string, res: Response, opts: { killQuery?: string } = {}): Promise<StdioChannel> {
  const auth = authOf(host);
  const { attachToken } = (await res.json()) as { attachToken: string };
  const plan = { instanceId };
  const ws = new WebSocket(`${host.baseUrl.replace(/^http/, 'ws')}/instances/${instanceId}/stdio`, { headers: { ...auth, 'x-attach-token': attachToken } });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (error) => reject(new KernelError('launch-failed', `stdio attach failed: ${error.message}`)));
  });

  let resolveExit!: (v: { code: number | null; signal: string | null }) => void;
  const exited = new Promise<{ code: number | null; signal: string | null }>((r) => (resolveExit = r));
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      ws.on('message', (data: Buffer) => controller.enqueue(new Uint8Array(data)));
      ws.on('close', (code, reason) => {
        try {
          controller.close();
        } catch {
          // already closed
        }
        let exit: { code: number | null; signal: string | null } = { code: null, signal: `relay-closed:${code}` };
        if (code === 4000) {
          try {
            exit = JSON.parse(reason.toString()) as typeof exit;
          } catch {
            // malformed close reason: keep the generic relay-closed exit
          }
        }
        resolveExit(exit);
      });
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      if (ws.readyState !== WebSocket.OPEN) return;
      // Spec 052: the host accepts frames of ≤ 1 MiB; stdin is a byte stream, so a large message (a prompt with images)
      // goes out in slices.
      for (let at = 0; at < chunk.length; at += STDIN_FRAME_BYTES) ws.send(chunk.subarray(at, at + STDIN_FRAME_BYTES));
    },
  });
  return {
    readable,
    writable,
    exited,
    async kill() {
      await fetch(`${host.baseUrl}/instances/${plan.instanceId}${opts.killQuery ?? ''}`, { method: 'DELETE', headers: auth, signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
      await Promise.race([exited, new Promise((r) => setTimeout(r, 15000).unref())]);
    },
  };
}
