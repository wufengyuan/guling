// One read-only tool. Plugins are read-only, at most L2, and declare no identifiers or handle parameters.
import type { ToolDefinition } from '@guling/mcp-kit/plugin';
import { ToolFailure } from '@guling/mcp-kit/plugin';
import { z } from 'zod';
import { REFERENCE_RANGES } from './reference.ts';

const input = {
  item: z.string().min(1).max(32).describe('检验项目代码，例如 demo-glu'),
  value: z.number().describe('检验结果数值'),
};

export function interpret(item: string, value: number): { item: string; name: string; status: '偏低' | '正常' | '偏高'; range: string } {
  const range = REFERENCE_RANGES[item];
  if (range === undefined) throw new ToolFailure('未知的检验项目');
  const status = value < range.low ? '偏低' : value > range.high ? '偏高' : '正常';
  return { item, name: range.name, status, range: `${range.low}–${range.high} ${range.unit}` };
}

export const referenceCheck: ToolDefinition<typeof input> = {
  name: 'reference_check',
  title: '参考范围判断',
  description: '按参考范围判断检验结果偏低、正常或偏高（示例，合成参考表）。',
  kind: 'read',
  level: 'L0',
  inputSchema: input,
  handler: ({ item, value }) => interpret(item, value),
};
