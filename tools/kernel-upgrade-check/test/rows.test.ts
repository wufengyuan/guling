import { describe, expect, it } from 'vitest';
import { diffRows, parseRowIds } from '../src/rows.ts';

describe('REQ-KER-007 升级检查：组合差异', () => {
  it('parses row ids from a dump', () => {
    expect(parseRowIds("# == x\n- id: a\n  name: 'p'\n- id: b-c\n  disabled: true\n")).toEqual(['a', 'b-c']);
  });

  it('flags disabled rows that disappeared in the candidate as a security gap', () => {
    expect(diffRows(['tool-bash', 'tool-web', 'agent'], ['tool-shell', 'tool-web', 'agent', 'tool-new'], ['tool-bash', 'tool-web', 'never-existed'])).toEqual({
      addedRows: ['tool-shell', 'tool-new'],
      removedRows: ['tool-bash'],
      missingDisabledRows: ['tool-bash'],
    });
  });
});
