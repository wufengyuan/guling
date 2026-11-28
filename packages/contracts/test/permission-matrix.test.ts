// Spec 045 T004 (AC2, design 2.7): the permission expectation table is well formed — every operation exists in the API
// documents with that method, and every cell names an exact status code.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { MATRIX_ROLES, PERMISSION_MATRIX } from '../src/index.ts';

const DOCS = join(import.meta.dirname, '..', '..', '..', 'docs', '04-api', 'openapi');
const ops = new Map<string, { method: string; path: string }>();
for (const f of ['internal.yaml', 'admin-console.yaml', 'data-gateway.yaml', 'console-governance.yaml', 'knowledge.yaml', 'memory.yaml', 'evaluation.yaml', 'artifacts.yaml']) {
  const doc = parse(readFileSync(join(DOCS, f), 'utf8')) as { paths: Record<string, Record<string, { operationId?: string }>> };
  for (const [path, item] of Object.entries(doc.paths)) for (const [method, op] of Object.entries(item)) if (op?.operationId) ops.set(op.operationId, { method: method.toUpperCase(), path });
}

describe('AC2 权限期望表', () => {
  it('REQ-CH-009 权限说明表的每一格写明确切状态码且接口存在', () => {
    expect(new Set(PERMISSION_MATRIX.map((r) => r.id)).size).toBe(PERMISSION_MATRIX.length);
    for (const row of PERMISSION_MATRIX) {
      const op = ops.get(row.operation.operationId);
      expect(op, row.id).toBeDefined();
      expect(op!.method).toBe(row.operation.method);
      expect(row.operation.path.split('?')[0]).toBe(op!.path);
      for (const role of MATRIX_ROLES) {
        const c = row.cells[role];
        const codes = 'allow' in c ? [c.allow] : 'deny' in c ? [c.deny] : 'empty' in c ? [c.empty] : [c.own.allow, c.own.deny];
        for (const code of codes) expect([200, 201, 204, 403, 404], `${row.id}/${role}`).toContain(code);
      }
    }
  });
});
