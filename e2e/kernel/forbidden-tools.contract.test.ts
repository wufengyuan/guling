// Composition-level guard: the platform's forbidden-tool list (core) covers every kernel dialect's own
// forbidden tools, so a new dialect cannot add a native tool that a space allowlist could then open.
import { describe, expect, it } from 'vitest';
import { forbiddenTool } from '@guling/core';
import { DIALECTS } from '@guling/kernel-dsh';

describe('REQ-TEN-004 AC4 平台禁止工具覆盖所有内核方言', () => {
  it('every dialect forbidden tool is refused by the space allowlist check', () => {
    const dialects = DIALECTS;
    expect(dialects.length).toBeGreaterThan(0);
    for (const d of dialects) for (const tool of d.forbiddenToolNames) expect(forbiddenTool(tool), tool).toBe(true);
  });
});
