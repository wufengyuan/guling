// Trivial synthetic plugin for the per-call latency measurement (spec 038 T001 / E1 (e)).
import { defineConnector } from '@guling/mcp-kit/plugin';
import { z } from 'zod';

export default defineConnector({
  name: 'p-echo',
  tools: [{
    name: 'add',
    description: '两个数相加（合成示例）',
    level: 'L0',
    kind: 'read',
    inputSchema: { a: z.number(), b: z.number() },
    handler: async ({ a, b }: { a: number; b: number }) => ({ structured: { sum: a + b } }),
  }],
});
