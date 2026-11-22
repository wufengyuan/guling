// Spec 023 AC18 (security review M3): the leak run's test-only recorders copy what passes and never change it.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { recordingInvoker } from '../src/composition.ts';
import { recordResponse } from '../src/mcp.ts';

describe('NFR-PRIV-001 测试录制器只复制、不改变（规格 023 安全审查 M3）', () => {
  it('NFR-PRIV-001 中继方向的响应体与运行器结果被原样录制，录制失败不影响请求', async () => {
    const seen: string[] = [];
    const server = createServer((_req, res) => {
      recordResponse(res, (b) => void seen.push(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"a":');
      res.end('1}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    expect(await res.text()).toBe('{"a":1}');
    expect(seen).toEqual(['{"a":1}']);
    await new Promise<void>((r) => server.close(() => r()));
    const records: Record<string, unknown>[] = [];
    const inner = { call: async () => ({ content: [], structuredContentText: '{"rows":[{"patient_id":"SYN1"}]}', isError: false }), toolsLive: async () => [] };
    const inv = recordingInvoker(inner as never, (e) => void records.push(e));
    expect(await inv.call({ tenantId: 't' } as never, 'list', {}, {})).toEqual(await inner.call());
    expect(records[0]).toMatchObject({ kind: 'runner-result', tool: 'list' });
    expect(String(records[0]!.body)).toContain('SYN1');
    const broken = recordingInvoker(inner as never, () => {
      throw new Error('disk full');
    });
    expect((await broken.call({ tenantId: 't' } as never, 'list', {}, {})).isError).toBe(false);
  });
});
