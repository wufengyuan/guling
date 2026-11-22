// Spec 023 AC16 (security review L2): the reveal context's evaluation flag is the constant false of migration 0037 until
// spec 035. This guard fails as soon as a migration adds an evaluation column or table while the reveal context (or
// auth_tool_context) still answers the constant: then the query must read the real flag.
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = resolve(import.meta.dirname, '../migrations');
const source = readFileSync(resolve(import.meta.dirname, '../src/handle-reveal.ts'), 'utf8');

describe('NFR-SEC-001 评测标记常量的守卫（规格 023 AC16）', () => {
  it('NFR-SEC-001 规格 035 增加评测列后显示上下文不得仍取常量 false', () => {
    const migrations = readdirSync(dir).filter((f) => f.endsWith('.sql')).map((f) => readFileSync(resolve(dir, f), 'utf8')).join('\n');
    const evaluationSchema = /\b(add\s+column\s+\w*evaluat\w*|create\s+table\s+\w*evaluat\w*)/i.test(migrations);
    const constant = /false\s+as\s+instance_evaluation/.test(source);
    expect(evaluationSchema && constant, 'spec 035 added evaluation data: read it in PgRevealContextSource').toBe(false);
  });
});
