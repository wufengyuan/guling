// Synthetic reference data only: never real patient, customer or tenant data in a plugin (it is reviewed as source).
export const REFERENCE_RANGES: Readonly<Record<string, { name: string; low: number; high: number; unit: string }>> = {
  'demo-glu': { name: '空腹血糖（示例）', low: 3.9, high: 6.1, unit: 'mmol/L' },
  'demo-hb': { name: '血红蛋白（示例）', low: 115, high: 150, unit: 'g/L' },
};
