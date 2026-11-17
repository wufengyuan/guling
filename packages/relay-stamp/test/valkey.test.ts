// Spec 039 AC5 / review H4: the nonce store's strict reply matching against a fake RESP server. Every server and
// client is closed in afterEach.
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { NonceStoreUnavailable, ValkeyNonceStore } from '../src/index.ts';

type Handler = (cmd: string[], sock: Socket, n: number) => void;
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) f();
});

/** Parses RESP arrays of bulk strings; calls `handler` per command with a running command index. */
async function fake(handler: Handler): Promise<{ port: number; commands: string[][] }> {
  const commands: string[][] = [];
  const sockets = new Set<Socket>();
  const srv: Server = createServer((sock) => {
    sockets.add(sock);
    let buf = '';
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      for (;;) {
        const m = /^\*(\d+)\r\n/.exec(buf);
        if (!m) return;
        let i = m[0].length;
        const args: string[] = [];
        for (let k = 0; k < Number(m[1]); k++) {
          const l = /^\$(\d+)\r\n/.exec(buf.slice(i));
          if (!l) return;
          const len = Number(l[1]);
          if (buf.length < i + l[0].length + len + 2) return;
          args.push(buf.slice(i + l[0].length, i + l[0].length + len));
          i += l[0].length + len + 2;
        }
        buf = buf.slice(i);
        commands.push(args);
        handler(args, sock, commands.length);
      }
    });
    sock.on('error', () => {});
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  cleanup.push(() => {
    for (const s of sockets) s.destroy();
    srv.close();
  });
  return { port: (srv.address() as AddressInfo).port, commands };
}

const N1 = 'a'.repeat(32);
const N2 = 'b'.repeat(32);
function client(port: number, timeoutMs = 200): ValkeyNonceStore {
  let t = 0;
  const c = new ValkeyNonceStore({ host: '127.0.0.1', port, user: 'stamp', password: 'synthetic-pw', timeoutMs, clock: () => (t += 10_000) });
  cleanup.push(() => c.close());
  return c;
}
const authOk: Handler = (cmd, sock) => {
  if (cmd[0] === 'AUTH') sock.write('+OK\r\n');
};

describe('ValkeyNonceStore (spec 039 design 6)', () => {
  it('REQ-EGR-005 首次为真、重复为假，只发送 AUTH 与固定格式的 SET', async () => {
    const seen = new Set<string>();
    const s = await fake((cmd, sock) => {
      if (cmd[0] === 'AUTH') return void sock.write('+OK\r\n');
      if (seen.has(cmd[1]!)) return void sock.write('$-1\r\n');
      seen.add(cmd[1]!);
      sock.write('+OK\r\n');
    });
    const c = client(s.port);
    expect(await c.claim('runtime-dsh-p1', N1)).toBe(true);
    expect(await c.claim('runtime-dsh-p1', N1)).toBe(false);
    expect(s.commands).toEqual([
      ['AUTH', 'stamp', 'synthetic-pw'],
      ['SET', `stamp:runtime-dsh-p1:${N1}`, '1', 'NX', 'PX', '60000'],
      ['SET', `stamp:runtime-dsh-p1:${N1}`, '1', 'NX', 'PX', '60000'],
    ]);
    await expect(c.claim('../x', N1)).rejects.toBeInstanceOf(NonceStoreUnavailable);
    await expect(c.claim('runtime-dsh-p1', 'zz')).rejects.toBeInstanceOf(NonceStoreUnavailable);
  });

  it('REQ-EGR-005 随机数存储不可用、超时、迟到回复与协议错误即 503', async () => {
    // error reply, wrong type, extra bytes
    for (const reply of ['-ERR no\r\n', ':1\r\n', '$1\r\n1\r\n', '+OK\r\n+OK\r\n', '+OKAY\r\n']) {
      const s = await fake((cmd, sock) => (cmd[0] === 'AUTH' ? sock.write('+OK\r\n') : sock.write(reply)));
      await expect(client(s.port).claim('runtime-dsh-p1', N1)).rejects.toBeInstanceOf(NonceStoreUnavailable);
    }
    // AUTH refused: every queued request fails
    const refused = await fake((cmd, sock) => (cmd[0] === 'AUTH' ? sock.write('-WRONGPASS\r\n') : sock.write('+OK\r\n')));
    await expect(client(refused.port).claim('runtime-dsh-p1', N1)).rejects.toBeInstanceOf(NonceStoreUnavailable);
    // disconnect: all outstanding requests fail
    const drop = await fake((cmd, sock) => (cmd[0] === 'AUTH' ? sock.write('+OK\r\n') : sock.destroy()));
    const d = client(drop.port);
    const results = await Promise.allSettled([d.claim('runtime-dsh-p1', N1), d.claim('runtime-dsh-p1', N2)]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    // connection refused
    const gone = await fake(authOk);
    cleanup.pop()!();
    await expect(client(gone.port).claim('runtime-dsh-p1', N1)).rejects.toBeInstanceOf(NonceStoreUnavailable);
  });

  it('REQ-EGR-005 超时后迟到的回复不会交给后续请求', async () => {
    // The first SET is answered late (after the timeout) with +OK; the second SET on a NEW connection must get its own
    // reply ($-1, a replay), never the stale +OK.
    let conns = 0;
    const s = await fake((cmd, sock, n) => {
      if (cmd[0] === 'AUTH') {
        conns++;
        return void sock.write('+OK\r\n');
      }
      if (n === 2) setTimeout(() => sock.writable && sock.write('+OK\r\n'), 120);
      else sock.write('$-1\r\n');
    });
    const c = client(s.port, 50);
    await expect(c.claim('runtime-dsh-p1', N1)).rejects.toBeInstanceOf(NonceStoreUnavailable);
    await new Promise((r) => setTimeout(r, 150));
    expect(await c.claim('runtime-dsh-p1', N1)).toBe(false);
    expect(conns).toBe(2);
  });

  it('REQ-EGR-005 退避期间的请求立即失败', async () => {
    const s = await fake(authOk);
    cleanup.pop()!();
    const c = new ValkeyNonceStore({ host: '127.0.0.1', port: s.port, user: 'stamp', password: 'p', clock: () => 1_000 });
    cleanup.push(() => c.close());
    await expect(c.claim('runtime-dsh-p1', N1)).rejects.toThrow();
    await expect(c.claim('runtime-dsh-p1', N1)).rejects.toThrow(/backing off/);
  });
});
