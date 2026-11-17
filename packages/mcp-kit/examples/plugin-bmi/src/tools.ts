// One read-only, L0 tool: computes BMI from height and weight and looks the category up in the synthetic table.
import type { ToolDefinition } from '@guling/mcp-kit/plugin';
import { z } from 'zod';
import { BMI_TABLE } from './reference.ts';

const input = {
  heightCm: z.number().min(50).max(250).describe('身高（厘米）'),
  weightKg: z.number().min(2).max(400).describe('体重（千克）'),
};

export function bmiOf(heightCm: number, weightKg: number): { bmi: number; category: string } {
  const bmi = Math.round((weightKg / (heightCm / 100) ** 2) * 10) / 10;
  const row = BMI_TABLE.find((r) => bmi < r.below) ?? BMI_TABLE[BMI_TABLE.length - 1]!;
  return { bmi, category: row.category };
}

export const bmiCategory: ToolDefinition<typeof input> = {
  name: 'bmi_category',
  title: 'BMI 分级',
  description: '按身高与体重计算 BMI，并按参考表给出分级（示例，合成参考表）。',
  kind: 'read',
  level: 'L0',
  inputSchema: input,
  handler: ({ heightCm, weightKg }) => bmiOf(heightCm, weightKg),
};
