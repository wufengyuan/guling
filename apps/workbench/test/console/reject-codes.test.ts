// Spec 050: the console's intake reject text and the authoring draft text for `kernel-package-row` (Chinese, not the raw code).
import { describe, expect, it } from 'vitest';
import { codeText as draftText } from '../../src/api/authoring.ts';
import { codeText, REJECT_TEXT } from '../../src/console/codes.ts';

describe('规格 050 拒绝码说明', () => {
  it('REQ-PLG-004 控制台与创作页对 kernel-package-row 给出中文说明', () => {
    expect(codeText(REJECT_TEXT, 'kernel-package-row')).toBe('插件行加载了不允许的包（内核包，或不属于本插件的包）');
    expect(draftText('kernel-package-row')).toBe('插件行加载了不允许的包（内核包，或不属于本插件的包）');
  });
});
