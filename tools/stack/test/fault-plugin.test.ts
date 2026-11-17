// Spec 038 T012: the fault-injection plugin passes the same bundle rules as any plugin (so the sandbox, not the
// upload check, has to contain it), and only the fault driver uses it.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pluginBundleProblems } from '@guling/core';

describe('p-fault (spec 038 design 10)', () => {
  it('REQ-FAC-004 故障插件通过源码包规则（由沙箱而不是上传检查来约束它）', () => {
    const dir = join(import.meta.dirname, '../fault/p-fault/src');
    const files: Record<string, string> = {};
    for (const f of readdirSync(dir)) files[`src/${f}`] = readFileSync(join(dir, f), 'utf8');
    expect(pluginBundleProblems({ format: 1, name: 'p-fault', files }, 'p-fault')).toEqual([]);
  });
});
