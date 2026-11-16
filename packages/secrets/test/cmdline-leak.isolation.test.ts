// Spec 019 AC11 (NFR-SEC-002): while values travel to OpenBao (KV writes, token-bearing calls), neither the host's
// process table nor any process of the OpenBao container (/proc/*/cmdline, /proc/*/environ) shows a secret value or the
// token. Concurrent sampling against the local stack; synthetic values only.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { stackPaths, stackRunner } from '../../../tools/stack/src/compose.ts';
import { Bao, opsToken, rootToken } from '../../../tools/stack/src/openbao.ts';

const runner = stackRunner();
const path = `leak-test/${randomBytes(4).toString('hex')}`;
afterAll(() => {
  new Bao(runner, rootToken(stackPaths())).run(['kv', 'metadata', 'delete', '-mount=platform', path]);
});

/**
 * Samples the host process table and every process of the OpenBao container in a separate shell loop (so it runs while
 * the test blocks in synchronous docker calls); returns everything it saw.
 */
function sampler(container: string): { stop(): Promise<string> } {
  const dir = mkdtempSync(join(tmpdir(), 'guling-leak-'));
  const out = join(dir, 'samples');
  // The loop exits on its own once the test process is gone (`kill -0 $parent`), so an aborted or timed-out run never
  // leaves it sampling forever; it runs in its own process group so stop() can end the loop and any docker exec in flight.
  const loop = `parent=${process.pid}; while kill -0 $parent 2>/dev/null; do ps -eo args; docker exec ${container} sh -c 'for f in /proc/[0-9]*; do tr "\\0" " " < $f/cmdline 2>/dev/null; echo; tr "\\0" "\\n" < $f/environ 2>/dev/null; done'; done > ${out} 2>/dev/null`;
  const proc = spawn('sh', ['-c', loop], { stdio: 'ignore', detached: true });
  const kill = (): void => {
    try {
      if (proc.pid !== undefined) process.kill(-proc.pid, 'SIGTERM');
    } catch {
      // already gone
    }
  };
  process.once('exit', kill);
  return {
    async stop() {
      kill();
      await new Promise((r) => setTimeout(r, 300));
      try {
        return readFileSync(out, 'utf8');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

describe('NFR-SEC-002 引导与 secrets:* 期间宿主 ps 与容器 /proc 中不出现秘密值（规格 019 AC11）', () => {
  it('KV writes and reads through the bootstrap path never put the value or the token on a command line or in an environment', async () => {
    const value = `synthetic-${randomBytes(24).toString('hex')}`;
    const token = opsToken(runner, stackPaths(), '5m');
    const s = sampler(`${runner.project()}-openbao-1`);
    let seen: string;
    try {
      await new Promise((r) => setTimeout(r, 500));
      const ops = new Bao(runner, token);
      for (let i = 0; i < 15; i++) {
        ops.kvPutFields('platform', path, { secret: value });
        expect(ops.kvGet('platform', path).secret).toBe(value);
      }
    } finally {
      seen = await s.stop();
    }
    expect(seen.length).toBeGreaterThan(1000);
    // The sampler did overlap the writes: it saw the bao processes themselves (whose arguments end in `secret=-`).
    expect(seen).toContain('secret=-');
    expect(seen.includes(value)).toBe(false);
    expect(seen.includes(token)).toBe(false);
    expect(seen.includes(rootToken(stackPaths()))).toBe(false);
    new Bao(runner, rootToken(stackPaths())).write('auth/token/revoke', { token });
  });
});
