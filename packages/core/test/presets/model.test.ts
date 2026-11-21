import { testSuite } from '@guling/crypto';
import { describe, expect, it } from 'vitest';
import { assertRoutesUsable, presetContentHash, validatePreset, type CatalogModel, type PresetContent } from '../../src/index.ts';

const content = (over: Partial<PresetContent> = {}): PresetContent => ({ title: '出院小结助手', description: '合成描述', instructions: '你是病区的出院小结助手，输出使用 SOAP 格式。', tools: ['synth_lab_results'], routes: {}, ...over });
type Space = { modelRoute: { orchestrator?: string; executor?: string }; toolAllowlist: Record<string, string[]> };
const space: Space = { modelRoute: { orchestrator: 'local-qwen', executor: 'cloud-exec' }, toolAllowlist: { doctor: ['synth_lab_results', 'kb_search'], nurse: ['synth_vitals'] } };
const catalog: CatalogModel[] = [
  { name: 'local-qwen', egress: false, backend: 'ollama' },
  { name: 'local-small', egress: false, backend: 'sim' },
  { name: 'cloud-exec', egress: true, backend: 'deepseek' },
  { name: 'cloud-other', egress: true, backend: 'openai-compatible' },
  // Not flagged egress, but not an in-domain backend kind: possibly egress (spec 013).
  { name: 'compat-unflagged', egress: false, backend: 'openai-compatible' },
];
const codes = (c: PresetContent, s: Space = space) => validatePreset(c, s, catalog).map((i) => i.code);

describe('REQ-FAC-001 preset 字段校验与上限', () => {
  it('accepts a valid preset and hashes it canonically (tool order and duplicates do not matter)', () => {
    expect(validatePreset(content(), space, catalog)).toEqual([]);
    expect(presetContentHash(content({ tools: ['b_x', 'a_y', 'a_y'] }), testSuite().hash)).toBe(presetContentHash(content({ tools: ['a_y', 'b_x'] }), testSuite().hash));
    expect(presetContentHash(content(), testSuite().hash)).toMatch(/^[0-9a-f]{64}$/);
    expect(presetContentHash(content({ instructions: 'x' }), testSuite().hash)).not.toBe(presetContentHash(content(), testSuite().hash));
  });
  it('enforces title, description, instruction byte and tool count limits', () => {
    expect(codes(content({ title: '' }))).toContain('preset-content-invalid');
    expect(codes(content({ title: '题'.repeat(41) }))).toContain('preset-content-invalid');
    expect(codes(content({ description: '述'.repeat(201) }))).toContain('preset-content-invalid');
    expect(codes(content({ instructions: '说'.repeat(2731) }))).toContain('preset-content-invalid'); // 8,193 bytes
    expect(codes(content({ instructions: '说'.repeat(2730) }))).toEqual([]); // 8,190 bytes
    expect(codes(content({ tools: Array.from({ length: 65 }, (_, i) => `t_${i}`) }))).toContain('preset-content-invalid');
  });
});

describe('REQ-DP-003 preset 工具必须在空间白名单并集内', () => {
  it('allows the union of every role, refuses anything else', () => {
    expect(codes(content({ tools: ['synth_lab_results', 'synth_vitals', 'kb_search'] }))).toEqual([]);
    expect(codes(content({ tools: ['synth_orders_write'] }))).toEqual(['preset-tools-not-allowed']);
    expect(codes(content({ tools: ['ask_user'] }))).toEqual(['preset-tools-not-allowed']);
  });
});

describe('REQ-EGR-001 preset 模型按角色判定，云端模型不能换到空间保持域内的角色', () => {
  it('orchestrator: the space orchestrator or an in-domain model only', () => {
    expect(codes(content({ routes: { orchestrator: 'local-qwen' } }))).toEqual([]);
    expect(codes(content({ routes: { orchestrator: 'local-small' } }))).toEqual([]);
    // The space's cloud EXECUTOR cannot be promoted to orchestrator; another cloud model neither.
    expect(codes(content({ routes: { orchestrator: 'cloud-exec' } }))).toEqual(['preset-route-not-allowed']);
    expect(codes(content({ routes: { orchestrator: 'cloud-other' } }))).toEqual(['preset-route-not-allowed']);
    expect(codes(content({ routes: { orchestrator: 'compat-unflagged' } }))).toEqual(['preset-route-not-allowed']);
    expect(codes(content({ routes: { orchestrator: 'missing-model' } }))).toEqual(['preset-route-not-allowed']);
  });
  it('executor: the space executor or an in-domain model; a cloud space orchestrator stays where it is', () => {
    expect(codes(content({ routes: { executor: 'cloud-exec' } }))).toEqual([]);
    expect(codes(content({ routes: { executor: 'local-qwen' } }))).toEqual([]);
    expect(codes(content({ routes: { executor: 'cloud-other' } }))).toEqual(['preset-route-not-allowed']);
    const cloudOrch = { ...space, modelRoute: { orchestrator: 'cloud-other', executor: 'local-qwen' } };
    expect(codes(content({ routes: { executor: 'cloud-other' } }), cloudOrch)).toEqual(['preset-route-not-allowed']);
    expect(codes(content({ routes: { orchestrator: 'cloud-other' } }), cloudOrch)).toEqual([]);
  });
  it('guling-default stays allowed as orchestrator when the space configures none', () => {
    expect(codes(content({ routes: { orchestrator: 'guling-default' } }), { ...space, modelRoute: {} })).toEqual([]);
  });
  it('session time: routes no longer eligible are 409 preset-route-unavailable', () => {
    expect(() => assertRoutesUsable({ orchestrator: 'local-qwen' }, { modelRoute: { orchestrator: 'cloud-other' } }, catalog.filter((m) => m.name !== 'local-qwen'))).toThrowError(expect.objectContaining({ status: 409, publicCode: 'preset-route-unavailable' }));
  });
});

describe('REQ-KER-003 空间未配置执行模型时 preset 不能启用委派', () => {
  it('refuses any executor route, even an in-domain one', () => {
    const noExec = { ...space, modelRoute: { orchestrator: 'local-qwen' } };
    expect(codes(content({ routes: { executor: 'local-qwen' } }), noExec)).toEqual(['preset-route-not-allowed']);
    expect(() => assertRoutesUsable({ executor: 'local-qwen' }, noExec, catalog)).toThrowError(expect.objectContaining({ publicCode: 'preset-route-unavailable' }));
  });
});

describe('REQ-KER-005 preset 结构不接受 patch 与不安全能力', () => {
  it.each([
    ['patch', { patch: [{ id: 'tool-bash', disabled: false }] }],
    ['row config', { rows: { 'tool-web': {} } }],
    ['mcp mounts', { mcpServers: [{ url: 'http://x' }] }],
    ['policy switches', { purpose: 'research', defaultScope: 'space', breakGlass: true, egress: true }],
    ['skills and subagents', { skills: ['x'], subagents: true }],
  ])('refuses %s', (_name, extra) => {
    expect(codes({ ...content(), ...(extra as object) } as PresetContent)).toEqual(['preset-content-invalid']);
  });
  it('refuses unknown route keys and platform-forbidden tools', () => {
    expect(codes(content({ routes: { orchestrator: 'local-qwen', profile: 'x' } as never }))).toEqual(['preset-content-invalid']);
    expect(codes(content({ tools: ['bash'] }), { ...space, toolAllowlist: { doctor: ['bash'] } })).toEqual(['preset-tools-not-allowed']);
  });
  it('refuses identifiers and handles split by zero-width characters', () => {
    expect(codes(content({ instructions: '联系 138​1234​5678' }))).toContain('preset-content-invalid');
    expect(codes(content({ instructions: '句柄 h_​abcdefghijklmnopqrst' }))).toContain('preset-content-invalid');
  });
});
