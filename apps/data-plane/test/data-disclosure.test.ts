// Spec 023 AC15 (T013): data plugin results register disclosures through the same collector and statement as the
// connector path — only for handles minted from declared `identifiers` fields and handed over; a call that resolved an
// input handle registers none. In process (stand-ins from data-bus.ts). Synthetic data only.
import { describe, expect, it } from 'vitest';
import { dataPlugins } from '@guling/core';
import { dataBus, MOUNT, SESSION, INSTALL } from './data-bus.ts';

const text = (r: { text: string }) => r.text;
const rows = (ids: string[]) => ({ content: [{ type: 'text', text: 'copy' }], structuredContentText: JSON.stringify({ rows: ids.map((id) => ({ patient_id: id, ward: 'W1' })) }), isError: false }) as never;

describe('REQ-DP-004 数据插件结果的披露（规格 023 AC15）', () => {
  it('REQ-DP-004 数据插件结果只为新生成且交出的句柄登记披露', async () => {
    const s = await dataBus({ result: (tool, args) => (tool === 'get_observations' ? rows([`P9${String(args.patient).length}`]) : rows(['P0001', 'P0002'])) });
    const r = await s.call('list_ward_patients', { ward: 'W1' });
    expect(r.isError, text(r)).toBeFalsy();
    const handles = [...text(r).matchAll(/h_[a-z2-7]{20}/g)].map((m) => m[0]);
    expect(new Set(handles).size).toBe(2);
    expect(s.handleStore.written).toHaveLength(1);
    const d = s.handleStore.written[0]!;
    expect(d).toMatchObject({ sessionId: SESSION, connector: dataPlugins.dataHandleNamespace(INSTALL), tool: dataPlugins.dataToolInternalName(MOUNT, 'list_ward_patients'), scope: 'space', identifyingArgs: false });
    expect(new Set(d.handles)).toEqual(new Set(handles));

    // A call with a handle as input (get_observations declares no identifiers here, but the rule is about the input):
    // whatever it returns registers nothing.
    const before = s.handleStore.written.flatMap((x) => x.handles).length;
    await s.call('get_observations', { patient: handles[0] });
    expect(s.handleStore.written.flatMap((x) => x.handles).length).toBe(before);
  });

  it('REQ-DP-004 被拒的数据插件结果（过大）不写映射也不登记披露', async () => {
    let mode: 'plain' | 'huge' = 'plain';
    const s = await dataBus({
      result: (tool) => {
        if (tool === 'list_ward_patients' && mode === 'huge') return { content: [], structuredContentText: JSON.stringify({ rows: [{ patient_id: 'P0003', ward: 'x'.repeat(70_000) }] }), isError: false } as never;
        return rows(['P0001']);
      },
    });
    const first = text(await s.call('list_ward_patients', { ward: 'W1' }));
    expect(first).toMatch(/h_[a-z2-7]{20}/);
    const mappings = s.handleStore.rows.size;
    const registered = s.handleStore.written.length;
    mode = 'huge';
    expect((await s.call('list_ward_patients', { ward: 'W1' })).isError).toBe(true);
    expect(s.handleStore.rows.size).toBe(mappings);
    expect(s.handleStore.written.length).toBe(registered);
  });
});

describe('REQ-DP-004 数据网关的披露只在审计之后登记（规格 023 安全审查 L1）', () => {
  it('REQ-DP-004 审计写入失败或既有映射不可读时不登记披露（数据网关）', async () => {
    const d = await dataBus({ result: () => rows(['P0001']), failAudit: new Set(['data.called']) });
    expect((await d.call('list_ward_patients', { ward: 'W1' })).isError).toBe(true);
    expect(d.handleStore.written).toEqual([]);
  });
});
