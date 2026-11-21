// Spec 048 (security re-review F3, review L3): every operation under /api/admin/*, /api/platform/*, /api/space-grants*
// and /api/instructions/* in every OpenAPI document names the `authz` actions it goes through (`x-authz`, possibly `[]`).
// The isolation test derives the platform-admin refusal routes from these markers.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const DOCS = join(import.meta.dirname, '..', '..', '..', 'docs', '04-api', 'openapi');
const PREFIX = /^\/api\/(admin|platform)\/|^\/api\/space-grants|^\/api\/instructions\//;
const ACTION = /^[a-z][a-z-]*(\.[a-z][a-z-]*)+$/;

describe('REQ-TEN-002 x-authz 标记（规格 048）', () => {
  it('REQ-TEN-002 相关前缀下的每个操作都带 x-authz 且取值为动作名', () => {
    const problems: string[] = [];
    let marked = 0;
    for (const f of readdirSync(DOCS).filter((n) => n.endsWith('.yaml'))) {
      const doc = parse(readFileSync(join(DOCS, f), 'utf8')) as { paths?: Record<string, Record<string, { operationId?: string; 'x-authz'?: unknown }>> };
      for (const [path, item] of Object.entries(doc.paths ?? {})) {
        for (const op of Object.values(item)) {
          if (op?.operationId === undefined || !PREFIX.test(path)) continue;
          const a = op['x-authz'];
          if (!Array.isArray(a) || !a.every((x) => typeof x === 'string' && ACTION.test(x))) problems.push(`${f}:${op.operationId}`);
          else marked++;
        }
      }
    }
    expect(problems).toEqual([]);
    expect(marked).toBeGreaterThanOrEqual(91);
  });
});
