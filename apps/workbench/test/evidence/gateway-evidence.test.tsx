// Spec 044 AC15 (workbench): the data evidence comes only from the data gateway's evidence endpoint, minted in
// evidence/source.ts: labels, the association and its note, bidi / zero-width characters removed and values bounded, and
// "数据证据暂不可用" when the endpoint fails.
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { EvidencePanel } from '../../src/components/EvidencePanel.tsx';
import { gatewayEvidence, isDataEvidence } from '../../src/evidence/source.ts';
import { renderWith } from '../helpers.tsx';

const tool = { toolCallId: 'c1', name: 'mcp__synth__list_ward_patients', status: 'completed' as const, input: {}, output: '{}', startedAt: '2026-11-20T00:00:00Z', updatedAt: '2026-11-20T00:00:01Z', reportedBy: 'instance' as const };
const record = { at: '2026-11-20T00:00:00.500Z', entryTitle: '合成数据插件样例‮伪装', archiveSha256Prefix: 'abcdef012345', server: 'synth', tool: 'list_ward_patients', callId: 'k1', decision: 'redact' as const, reason: 'redact', level: 'L2' as const, redacted: 2, handles: 3, undeclared: 1, resultBytes: 512, durationMs: 9, origin: 'personal-instance' as const };

describe('AC15 数据证据', () => {
  it('REQ-CH-008 数据证据只从数据网关审计渲染并标明对应方式', async () => {
    const calls: string[] = [];
    const source = gatewayEvidence(async (sessionId, toolCallId) => {
      calls.push(`${sessionId}:${toolCallId}`);
      return { association: 'tool-name-and-time', note: '实例报告的调用与网关记录按工具名与时间对应，对应关系不可验证​', records: [record] };
    });
    const out = await source.forToolCall('s1', 'c1');
    expect(calls).toEqual(['s1:c1']);
    expect(out).toHaveLength(1);
    expect(isDataEvidence(out[0])).toBe(true);
    const labels = Object.fromEntries(out[0]!.records.map((r) => [r.label, r.value]));
    expect(Object.keys(labels)).toEqual(['数据插件', '版本', '服务器与工具', '判定', '数据级别', '裁剪字段', '句柄化标识', '未登记标识', '结果大小', '耗时', '对应方式', '说明']);
    expect(labels['数据插件']).toBe('合成数据插件样例伪装');
    expect(labels['说明']).not.toMatch(/[​-‏‪-‮⁦-⁩﻿]/);
    expect(labels['服务器与工具']).toBe('synth / list_ward_patients');
    expect(labels['对应方式']).toBe('按工具名与时间对应');
    for (const v of Object.values(labels)) expect(v.length).toBeLessThanOrEqual(200);
    renderWith(<EvidencePanel tool={tool} personal sessionId="s1" source={source} />);
    expect(await screen.findByText('句柄化标识：3')).toBeTruthy();
  });

  it('REQ-CH-008 数据证据接口失败时显示"数据证据暂不可用"', async () => {
    const source = gatewayEvidence(async () => {
      throw new Error('503');
    });
    renderWith(<EvidencePanel tool={tool} personal sessionId="s1" source={source} />);
    expect(await screen.findByText('数据证据暂不可用')).toBeTruthy();
  });
});
