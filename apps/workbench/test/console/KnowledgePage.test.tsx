// Spec 056 package B: 控制台 › 知识库 — upload (paste or file, Markdown by extension), the version list with the version
// search uses, chunks with provenance, and search results showing their source. Synthetic documents only.
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KnowledgePage } from '../../src/console/knowledge/KnowledgePage.tsx';
import { SPACE, mockApi, renderWith } from '../helpers.tsx';

afterEach(() => vi.unstubAllGlobals());

const DOC = '00000000-0000-4000-8000-00000000d0c1';
const V1 = '00000000-0000-4000-8000-0000000000e1';
const V2 = '00000000-0000-4000-8000-0000000000e2';
const doc = (version: number) => ({ id: DOC, spaceId: SPACE, title: '门诊随访规范（合成）', level: 'L1', status: 'active', currentVersion: version, currentVersionId: version === 1 ? V1 : V2, bytes: 210, chunkCount: 2, createdBy: SPACE, createdAt: '2026-11-28T01:00:00Z', updatedAt: '2026-11-28T02:00:00Z' });
const ver = (version: number, current: boolean) => ({ id: version === 1 ? V1 : V2, documentId: DOC, version, format: 'markdown', bytes: 210, chunkCount: 2, createdBy: SPACE, createdAt: '2026-11-28T01:00:00Z', current });
const spaces = [{ id: SPACE, name: '演示内科', status: 'active' }];

describe('REQ-KB-002 控制台知识库页（规格 056 包 B）', () => {
  it('REQ-KB-002 选择 .md 文件后按 Markdown 入库，标题取文件名', async () => {
    const calls = mockApi({
      'GET /api/admin/spaces': { body: spaces },
      [`GET /api/admin/spaces/${SPACE}/kb/documents`]: { body: [] },
      [`POST /api/admin/spaces/${SPACE}/kb/documents`]: { status: 201, body: { document: doc(1), versions: [ver(1, true)] } },
    });
    renderWith(<KnowledgePage isAdmin ownedSpaces={[]} />);
    await userEvent.click(await screen.findByRole('button', { name: '上传文档' }));
    expect(screen.getByText(/知识库只能使用合成数据/)).toBeTruthy();
    const file = new File(['# 门诊随访规范（合成）\n\n高血压患者每月随访一次。'], '门诊随访规范（合成）.md', { type: 'text/markdown' });
    fireEvent.change(screen.getByLabelText('选择文件'), { target: { files: [file] } });
    await waitFor(() => expect((screen.getByLabelText('文档标题') as HTMLInputElement).value).toBe('门诊随访规范（合成）'));
    await userEvent.click(screen.getByRole('button', { name: '确认入库' }));
    await waitFor(() => expect(calls.some((c) => c.key.startsWith('POST'))).toBe(true));
    expect(calls.find((c) => c.key.startsWith('POST'))!.body).toEqual({ title: '门诊随访规范（合成）', level: 'L1', format: 'markdown', content: '# 门诊随访规范（合成）\n\n高血压患者每月随访一次。' });
  });

  it('REQ-KB-002 服务器拒绝时显示中文原因（敏感内容）', async () => {
    mockApi({
      'GET /api/admin/spaces': { body: spaces },
      [`GET /api/admin/spaces/${SPACE}/kb/documents`]: { body: [] },
      [`POST /api/admin/spaces/${SPACE}/kb/documents`]: { status: 400, body: { code: 'sensitive-content', message: '内容含疑似真实标识（手机号），已拒绝入库；知识库只能使用合成数据', details: ['手机号'], traceId: 't' } },
    });
    renderWith(<KnowledgePage isAdmin ownedSpaces={[]} />);
    await userEvent.click(await screen.findByRole('button', { name: '上传文档' }));
    await userEvent.type(screen.getByLabelText('文档标题'), '合成');
    fireEvent.change(screen.getByLabelText('文档内容'), { target: { value: '回访电话（合成）' } });
    await userEvent.click(screen.getByRole('button', { name: '确认入库' }));
    expect(await screen.findByText(/已拒绝入库/)).toBeTruthy();
  });

  it('REQ-KB-002 版本列表标出检索中的版本，旧版本可查看片段与出处', async () => {
    mockApi({
      [`GET /api/admin/spaces/${SPACE}/kb/documents`]: { body: [doc(2)] },
      [`GET /api/admin/kb/documents/${DOC}`]: { body: { document: doc(2), versions: [ver(2, true), ver(1, false)] } },
      [`GET /api/admin/kb/versions/${V1}/chunks`]: { body: { document: { id: DOC, spaceId: SPACE, title: '门诊随访规范（合成）', level: 'L1', status: 'active' }, version: ver(1, false), chunks: [{ seq: 1, text: '高血压患者每月随访一次。', start: 30, end: 42, heading: '门诊随访规范（合成） › 随访频率' }] } },
    });
    renderWith(<KnowledgePage isAdmin={false} ownedSpaces={[{ id: SPACE, name: '演示内科' }]} />);
    await userEvent.click(await screen.findByRole('button', { name: '查看' }));
    const detail = await screen.findByTestId('kb-detail');
    await waitFor(() => expect(within(detail).getByText('检索中')).toBeTruthy());
    expect(within(detail).getByText('已退出检索')).toBeTruthy();
    await userEvent.click(within(detail).getAllByRole('button', { name: '查看片段' })[1]!);
    const chunk = await screen.findByTestId('kb-chunk');
    expect(chunk.textContent).toContain('第 1 段 · 门诊随访规范（合成） › 随访频率 · 字符 30–42');
    expect(chunk.textContent).toContain('每月随访一次');
  });

  it('REQ-KB-003 检索试用显示命中片段与出处', async () => {
    const calls = mockApi({
      [`GET /api/admin/spaces/${SPACE}/kb/documents`]: { body: [] },
      [`POST /api/admin/spaces/${SPACE}/kb/search`]: { body: { terms: ['高血', '血压', '随访'], hits: [{ documentId: DOC, title: '门诊随访规范（合成）', level: 'L1', versionId: V2, version: 2, seq: 1, text: '高血压患者每两周随访一次。', start: 30, end: 43, heading: '门诊随访规范（合成） › 随访频率', score: 33 }] } },
    });
    renderWith(<KnowledgePage isAdmin={false} ownedSpaces={[{ id: SPACE, name: '演示内科' }]} />);
    await userEvent.click(await screen.findByRole('tab', { name: '检索试用' }));
    await userEvent.type(screen.getByLabelText('检索词'), '高血压 随访{enter}');
    const source = await screen.findByTestId('kb-hit-source');
    expect(source.textContent).toBe('出处：第 2 版 · 第 1 段 · 门诊随访规范（合成） › 随访频率 · 字符 30–43 · 得分 33');
    expect(screen.getByText('检索词：高血、血压、随访')).toBeTruthy();
    expect(calls.find((c) => c.key.startsWith('POST'))!.body).toEqual({ query: '高血压 随访' });
  });
});
