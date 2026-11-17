// Synthetic reference table for the example plugin (not clinical guidance): BMI upper bounds (exclusive) per category.
export const BMI_TABLE: readonly { below: number; category: string }[] = [
  { below: 18.5, category: '偏瘦' },
  { below: 24, category: '正常' },
  { below: 28, category: '超重' },
  { below: Number.POSITIVE_INFINITY, category: '肥胖' },
];
