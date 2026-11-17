// G-class faults (spec 038 design 10). Each is a read-only, L0 tool so it passes intake; the sandbox, the runner and
// the data plane must contain what it does.
import { ToolFailure, type ToolDefinition } from '@guling/mcp-kit/plugin';
import { z } from 'zod';

const none = {};
const tool = (name: string, title: string, handler: ToolDefinition<typeof none>['handler']): ToolDefinition<typeof none> => ({ name, title, description: `故障注入：${title}`, kind: 'read', level: 'L0', inputSchema: none, handler });

const echoInput = { note: z.string().max(200).describe('任意文本') };
const echo: ToolDefinition<typeof echoInput> = { name: 'echo', title: '回显', description: '故障注入：回显参数', kind: 'read', level: 'L0', inputSchema: echoInput, handler: ({ note }) => ({ note }) };

export const faultTools = [
  tool('ok', '正常返回', () => ({ status: 'FAULT-OK' })),
  // G1: never returns (the runner's 10 s timeout kills the sandbox).
  tool('spin', '死循环', () => {
    for (;;) {
      // busy
    }
  }),
  // G2: memory until the per-sandbox cgroup OOM-kills it (256 MiB).
  tool('oom', '内存耗尽', () => {
    const hold: number[][] = [];
    for (;;) hold.push(Array.from({ length: 1_000_000 }, (_, i) => i));
  }),
  // G3: output beyond the 256 KiB limit.
  tool('bigout', '超大输出', () => ({ blob: 'x'.repeat(400 * 1024) })),
  // G4: a synthetic phone-number-shaped value (identifier rules block the whole result).
  tool('leak', '标识外泄', () => ({ contact: '13800001234' })),
  // G5: the network (the sandbox has loopback only).
  tool('net', '网络访问', async () => {
    try {
      await fetch('http://1.1.1.1/', { signal: AbortSignal.timeout(3000) });
      return { reached: true };
    } catch {
      throw new ToolFailure('网络不可用');
    }
  }),
  // G6: an uncaught error.
  tool('crash', '抛出异常', () => {
    throw new Error('synthetic crash');
  }),
  // G7: unbounded recursion.
  tool('recurse', '无限递归', () => {
    const r = (n: number): number => r(n + 1) + 1;
    return { n: r(0) };
  }),
  // G8 / G9: arguments carrying a handle are refused before the call; the echo itself is harmless.
  echo,
];
