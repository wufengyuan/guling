import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { IDENTIFYING_PARAM_WORDS, ToolFailure, normaliseParamName, createConnector, definitionProblems, withResultMeta, type CallerContext } from '../src/index.ts';
import { callToken, catalogToken, rpc, startTestConnector, testSigner } from '../src/testing.ts';

const context: CallerContext = { tenantId: 't-1', spaceId: 's-1', memberId: 'm-1', sessionId: 'sess-1', purpose: 'clinical', scope: 'own', level: 'L2' };
let c: Awaited<ReturnType<typeof startTestConnector>>;
const seen: CallerContext[] = [];

beforeAll(async () => {
  c = await startTestConnector('lab', [
    {
      name: 'query',
      title: '检验查询',
      description: '查询检验结果',
      kind: 'read',
      level: 'L2',
      fieldLevels: { 'items[].item': 'L1' },
      inputSchema: { code: z.string() },
      handler: ({ code }, ctx) => {
        seen.push(ctx);
        return { items: [{ item: code, value: 3.5 }] };
      },
    },
    { name: 'not_found', title: '未找到', description: '声明的失败', kind: 'read', level: 'L2', inputSchema: {}, handler: () => { throw new ToolFailure(`未找到患者${'。'.repeat(300)}`); } },
    { name: 'coded', title: '带码', description: '带错误码的失败', kind: 'read', level: 'L1', inputSchema: {}, handler: () => { throw new ToolFailure('数据湖暂不可用', 'lake-unavailable'); } },
    { name: 'badcode', title: '坏码', description: '错误码不合规', kind: 'read', level: 'L1', inputSchema: {}, handler: () => { throw new ToolFailure('失败', 'Bad Code!'); } },
    { name: 'role', title: '角色', description: '报告所用角色', kind: 'read', level: 'L1', revision: 'syn-1', inputSchema: {}, handler: () => withResultMeta({ rows: [] }, { sourceRole: 'L1' }) },
    { name: 'boom', title: '出错', description: '总是出错', kind: 'read', level: 'L0', inputSchema: {}, handler: () => Promise.reject(new Error('internal db password=x')) },
  ]);
});
afterAll(async () => c.close());

describe('REQ-DP-008 mcp-kit 连接器模板（规格 010 AC5/AC6）', () => {
  it('lists tools with _meta.guling (kind, level, field levels) for a directory token', async () => {
    const r = await rpc(c.url, catalogToken(c.signer, 'lab'), 'tools/list');
    expect(r.status).toBe(200);
    expect(r.body.result.tools.find((t: { name: string }) => t.name === 'query')._meta).toEqual({ guling: { kind: 'read', level: 'L2', fieldLevels: { 'items[].item': 'L1' } } });
  });

  it('calls a tool statelessly (no initialize) with a call token; the handler gets the verified context; result is structured', async () => {
    const r = await rpc(c.url, callToken(c.signer, 'lab', 'query', context), 'tools/call', { name: 'query', arguments: { code: 'K' } });
    expect(r.body.result.structuredContent).toEqual({ items: [{ item: 'K', value: 3.5 }] });
    expect(seen.at(-1)).toEqual(context);
  });

  it('a directory token cannot call tools; a call token is bound to its tool', async () => {
    const viaCatalog = await rpc(c.url, catalogToken(c.signer, 'lab'), 'tools/call', { name: 'query', arguments: { code: 'K' } });
    expect(viaCatalog.body.result).toMatchObject({ isError: true, content: [{ text: '身份校验失败' }] });
    const otherTool = await rpc(c.url, callToken(c.signer, 'lab', 'boom', context), 'tools/call', { name: 'query', arguments: { code: 'K' } });
    expect(otherTool.body.result.isError).toBe(true);
  });

  it('rejects missing, expired, wrong-audience, wrong-subject, wrong-type and foreign-key tokens before the MCP layer', async () => {
    const s = c.signer;
    const now = Math.floor(Date.now() / 1000);
    const bad = [
      '',
      s.sign({ sub: 'data-plane', aud: 'lab', typ: 'connector', tool: 'lab_query', ...context }, 60, now - 120),
      s.sign({ sub: 'data-plane', aud: 'other', typ: 'connector', tool: 'lab_query', ...context }, 60),
      s.sign({ sub: 'mallory', aud: 'lab', typ: 'connector', tool: 'lab_query', ...context }, 60),
      s.sign({ sub: 'data-plane', aud: 'lab', typ: 'internal', tool: 'lab_query', ...context }, 60),
      testSigner().sign({ sub: 'data-plane', aud: 'lab', typ: 'connector', tool: 'lab_query', ...context }, 60),
    ];
    for (const token of bad) expect((await rpc(c.url, token, 'tools/list')).status).toBe(401);
  });

  it('a declared ToolFailure returns its fixed text (≤ 200 characters) as a tool error', async () => {
    const r = await rpc(c.url, callToken(c.signer, 'lab', 'not_found', context), 'tools/call', { name: 'not_found', arguments: {} });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.structuredContent).toBeUndefined();
    const text = r.body.result.content[0].text as string;
    expect(text.startsWith('未找到患者')).toBe(true);
    expect(text.length).toBe(200);
  });

  it('tool errors never echo internal details', async () => {
    const r = await rpc(c.url, callToken(c.signer, 'lab', 'boom', context), 'tools/call', { name: 'boom', arguments: {} });
    expect(r.body.result).toMatchObject({ isError: true, content: [{ text: '工具执行失败' }] });
    expect(JSON.stringify(r.body)).not.toContain('password');
  });

  it('publishes identifiers and handle parameters; a handle parameter must exist in the input schema (spec 012 AC1)', async () => {
    const tools = [{ name: 'find', title: '查找', description: 'd', kind: 'read' as const, level: 'L3' as const, identifiers: { 'items[].mrn': 'patient' }, handleParams: { patient: 'patient' }, inputSchema: { patient: z.string() }, handler: () => ({ items: [] }) }];
    const p = await startTestConnector('idx', tools);
    try {
      const r = await rpc(p.url, catalogToken(p.signer, 'idx'), 'tools/list');
      expect(r.body.result.tools[0]._meta).toEqual({ guling: { kind: 'read', level: 'L3', identifiers: { 'items[].mrn': 'patient' }, handleParams: { patient: 'patient' } } });
    } finally {
      await p.close();
    }
    expect(definitionProblems({ name: 'idx', tools: [{ ...tools[0]!, handleParams: { other: 'patient' } }] }).join()).toMatch(/not in the input schema/);
    expect(definitionProblems({ name: 'idx', tools: [{ ...tools[0]!, level: 'L1' }] }).join()).toMatch(/L2/);
  });

  it('refuses invalid definitions at start: names, reserved words, field levels above the tool level', () => {
    const tool = { title: 't', description: 'd', kind: 'read' as const, level: 'L1' as const, inputSchema: {}, handler: () => '' };
    expect(definitionProblems({ name: 'guling-x', tools: [] })).toHaveLength(1);
    expect(definitionProblems({ name: 'ask', tools: [] })).toHaveLength(1);
    expect(definitionProblems({ name: 'has_underscore', tools: [] })).toHaveLength(1);
    expect(definitionProblems({ name: 'lab', tools: [{ ...tool, name: 'bash' }] }).join()).toMatch(/reserved/);
    expect(definitionProblems({ name: 'lab', tools: [{ ...tool, name: 'read' }] }).join()).toMatch(/reserved/);
    expect(definitionProblems({ name: 'lab', tools: [{ ...tool, name: 'q', fieldLevels: { name: 'L3' } }] }).join()).toMatch(/above/);
    expect(() => createConnector({ name: 'lab', verifier: c.signer, tools: [{ ...tool, name: 'Bad-Name' }] })).toThrow();
  });
  it('REQ-TEN-005 refuses undeclared identifying parameters (spec 017 AC4 heuristic, shared word list)', () => {
    expect(IDENTIFYING_PARAM_WORDS).toEqual(['patient', 'mrn', 'name', '姓名', 'bed', '床', 'visit', 'encounter', 'admission', '就诊', 'card', 'idcard', 'identity', 'phone', 'mobile', '身份证', '手机', '病历', '住院号']);
    const tool = { name: 'q', title: 't', description: 'd', kind: 'read' as const, level: 'L1' as const, handler: () => '' };
    // Declarable names: declaring them in handleParams is enough.
    for (const param of ['patient_id', 'PatientID', 'wardName', 'id_card', 'visitNo', 'mobile', 'mrn', 'bedNo', 'encounter']) {
      expect(definitionProblems({ name: 'lab', tools: [{ ...tool, inputSchema: { [param]: z.string() } }] }).join(), param).toMatch(/looks identifying/);
      expect(definitionProblems({ name: 'lab', tools: [{ ...tool, level: 'L2' as const, handleParams: { [param]: 'patient' }, inputSchema: { [param]: z.string() } }] }), param).toEqual([]);
    }
    // Names that cannot be handle parameters (non-ASCII, separators) must be renamed.
    for (const param of ['bed-no', '就诊号', '手机号码', '身份证', 'admission.date']) {
      expect(definitionProblems({ name: 'lab', tools: [{ ...tool, inputSchema: { [param]: z.string() } }] }).join(), param).toMatch(/looks identifying/);
    }
    for (const param of ['ward', 'query', 'item', 'drug', 'dose', 'frequency', 'note', 'code', 'sessionId']) {
      expect(definitionProblems({ name: 'lab', tools: [{ ...tool, inputSchema: { [param]: z.string() } }] }), param).toEqual([]);
    }
    expect(normaliseParamName('Id_Card-No. x')).toBe('idcardnox');
  });
});

describe('REQ-DP-002 令牌 level、错误码与结果元数据（规格 027 AC6 / AC10）', () => {
  it('REQ-DP-002 连接器令牌缺少 level 即拒绝', async () => {
    const { level: _l, ...noLevel } = context;
    for (const claims of [noLevel, { ...noLevel, level: 'L4' }, { ...noLevel, level: 2 }]) {
      const token = c.signer.sign({ sub: 'data-plane', aud: 'lab', typ: 'connector', tool: 'lab_query', ...claims }, 60);
      expect((await rpc(c.url, token, 'tools/call', { name: 'query', arguments: { code: 'K' } })).status).toBe(401);
    }
    // A directory token carries no level and still lists the tools.
    expect((await rpc(c.url, catalogToken(c.signer, 'lab'), 'tools/list')).status).toBe(200);
  });

  it('a ToolFailure code goes back as _meta.guling.errorCode; a malformed code is dropped', async () => {
    const coded = await rpc(c.url, callToken(c.signer, 'lab', 'coded', context), 'tools/call', { name: 'coded', arguments: {} });
    expect(coded.body.result).toMatchObject({ isError: true, content: [{ text: '数据湖暂不可用' }], _meta: { guling: { errorCode: 'lake-unavailable' } } });
    const bad = await rpc(c.url, callToken(c.signer, 'lab', 'badcode', context), 'tools/call', { name: 'badcode', arguments: {} });
    expect(bad.body.result.isError).toBe(true);
    expect(bad.body.result._meta).toBeUndefined();
  });

  it('withResultMeta reports the source role; the revision is published in _meta.guling', async () => {
    const r = await rpc(c.url, callToken(c.signer, 'lab', 'role', context), 'tools/call', { name: 'role', arguments: {} });
    expect(r.body.result).toMatchObject({ structuredContent: { rows: [] }, _meta: { guling: { sourceRole: 'L1' } } });
    const list = await rpc(c.url, catalogToken(c.signer, 'lab'), 'tools/list');
    expect(list.body.result.tools.find((t: { name: string }) => t.name === 'role')._meta.guling).toMatchObject({ revision: 'syn-1' });
  });

  it('definitionProblems checks aggregate and revision declarations', () => {
    const base = { title: 't', description: 'd', kind: 'read' as const, level: 'L1' as const, handler: () => ({}) };
    const aggregate = { cells: 'cells', count: 'n', grid: [{ key: 'month', months: ['from', 'to'] as [string, string] }], minCell: 10, base: 5 };
    expect(definitionProblems({ name: 'lake', tools: [{ ...base, name: 'stats', aggregate, inputSchema: { from: z.string(), to: z.string() } }] })).toEqual([]);
    expect(definitionProblems({ name: 'lake', tools: [{ ...base, name: 'stats', aggregate, inputSchema: { from: z.string() } }] })[0]).toMatch(/parameter/);
    expect(definitionProblems({ name: 'lake', tools: [{ ...base, name: 'stats', aggregate: { ...aggregate, minCell: 12 }, inputSchema: { from: z.string(), to: z.string() } }] })[0]).toMatch(/multiple/);
    expect(definitionProblems({ name: 'lake', tools: [{ ...base, name: 'stats', revision: 'bad revision', inputSchema: {} }] })[0]).toMatch(/revision/);
  });
});
