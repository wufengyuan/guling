// Client side of runtime-host: launches a plan remotely and exposes the same StdioChannel as launchLocal.
import { WebSocket } from 'ws';
import { KernelError, type LaunchPlanInput, type StdioChannel } from '@guling/kernel-port';

export interface RemoteHost {
  /** e.g. http://runtime-dsh-0-2-2:7070 */
  baseUrl: string;
  secret: string;
}

export async function launchRemote(host: RemoteHost, plan: LaunchPlanInput): Promise<StdioChannel> {
  const auth = { authorization: `Bearer ${host.secret}` };
  const res = await fetch(`${host.baseUrl}/instances`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(plan) });
  if (res.status !== 201) {
    const body = (await res.json().catch(() => ({}))) as { details?: string[] };
    throw new KernelError('launch-failed', `runtime-host HTTP ${res.status} ${(body.details ?? []).join('; ')}`);
  }
  const { attachToken } = (await res.json()) as { attachToken: string };
  const ws = new WebSocket(`${host.baseUrl.replace(/^http/, 'ws')}/instances/${plan.instanceId}/stdio`, { headers: { ...auth, 'x-attach-token': attachToken } });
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
      if (ws.readyState === WebSocket.OPEN) ws.send(chunk);
    },
  });
  return {
    readable,
    writable,
    exited,
    async kill() {
      await fetch(`${host.baseUrl}/instances/${plan.instanceId}`, { method: 'DELETE', headers: auth }).catch(() => undefined);
      await Promise.race([exited, new Promise((r) => setTimeout(r, 15000).unref())]);
    },
  };
}
