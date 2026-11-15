// Spec 017 AC17 (REQ-APR-001, NFR-SEC-001) against the compose PostgreSQL: the member-level to-do stream only carries
// `todo.changed` signals with a kind, reaches exactly the right members, and ends when the web session does.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accessStack, type AccessStack } from './access-stack.ts';

let s: AccessStack;
let base: string;
beforeAll(async () => {
  s = await accessStack('todo', { heartbeatMs: 200 });
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await s?.close();
});

interface Stream {
  status: number;
  frames: string[];
  ended: Promise<void>;
  close(): void;
}

async function open(cookie: string): Promise<Stream> {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/me/todo-events`, { headers: { cookie }, signal: ctrl.signal });
  const frames: string[] = [];
  let ended: Promise<void> = Promise.resolve();
  if (res.status === 200 && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    ended = (async () => {
      let buffer = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split('\n\n');
          buffer = parts.pop()!;
          frames.push(...parts.filter((p) => p.startsWith('event:')));
        }
      } catch {
        // aborted
      }
    })();
  }
  return { status: res.status, frames, ended, close: () => ctrl.abort() };
}

describe('REQ-APR-001 成员级待办事件流（规格 017 AC17）', () => {
  it('REQ-APR-001 a grant request signals the target owners and the requester only; payload is the kind only', async () => {
    const streams = { ob: await open(s.cookies.ob!), ob2: await open(s.cookies.ob2!), x: await open(s.cookies.x!), y: await open(s.cookies.y!), aud: await open(s.cookies.aud!), other: await open(s.cookies.otherX!) };
    try {
      expect(Object.values(streams).every((st) => st.status === 200)).toBe(true);
      const reason = '会诊需要查看检验结果，合成理由';
      const g = await s.req('POST', '/api/space-grants', s.cookies.x!, { spaceId: s.B, reason, durationMinutes: 60 });
      expect(g.statusCode, g.body).toBe(201);
      const frame = 'event: todo.changed\ndata: {"kind":"space-grant"}';
      for (const who of ['ob', 'ob2', 'x'] as const) await expect.poll(() => streams[who].frames).toContain(frame);
      for (const who of ['y', 'aud', 'other'] as const) expect(streams[who].frames).toEqual([]);
      expect(streams.ob.frames.join()).not.toContain(reason);
      expect(streams.ob.frames.join()).not.toContain(g.json().id);
      // A decision signals again; the to-do list is the source of truth.
      await s.req('POST', `/api/space-grants/${g.json().id}/decision`, s.cookies.ob!, { action: 'reject' });
      await expect.poll(() => streams.x.frames.length).toBe(2);
    } finally {
      for (const st of Object.values(streams)) st.close();
    }
  });

  it('REQ-APR-001 the end of a break-glass access signals the auditors (review to-do)', async () => {
    const aud = await open(s.cookies.aud!);
    const x = await open(s.cookies.x!);
    try {
      const session = await s.session(s.cookies.x!, s.A);
      expect((await s.req('POST', `/api/sessions/${session.id}/break-glass`, s.cookies.x!, { reason: '急诊抢救需要全部患者，合成理由', minutes: 10 })).statusCode).toBe(201);
      expect((await s.req('DELETE', `/api/sessions/${session.id}/break-glass`, s.cookies.x!)).statusCode).toBe(204);
      await expect.poll(() => aud.frames).toContain('event: todo.changed\ndata: {"kind":"break-glass-review"}');
      expect(x.frames).toEqual([]);
      await s.req('DELETE', `/api/sessions/${session.id}`, s.cookies.x!);
    } finally {
      aud.close();
      x.close();
    }
  });

  it('REQ-APR-001 without a login: 401; after logout the open stream ends at the next heartbeat', async () => {
    expect((await open('guling_session=nope')).status).toBe(401);
    const cookie = await s.login('dr-y');
    const st = await open(cookie);
    expect(st.status).toBe(200);
    expect((await s.req('POST', '/api/auth/logout', cookie)).statusCode).toBe(204);
    await expect(Promise.race([st.ended.then(() => 'ended'), new Promise((r) => setTimeout(() => r('open'), 3000))])).resolves.toBe('ended');
  });

  it('NFR-SEC-001 a member keeps at most five streams: the oldest is closed', async () => {
    const streams = [];
    for (let i = 0; i < 6; i++) streams.push(await open(s.cookies.y!));
    await expect(Promise.race([streams[0]!.ended.then(() => 'ended'), new Promise((r) => setTimeout(() => r('open'), 3000))])).resolves.toBe('ended');
    for (const st of streams) st.close();
  });
});
