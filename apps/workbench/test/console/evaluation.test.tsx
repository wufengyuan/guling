// Spec 056 package D: 控制台 › 评测与反馈 (sets, runs with pass rate and the "new failure" mark against the previous run,
// the 点评 list) and 产物中心 (review queue, restricted Markdown content, approve), plus the workbench's reply actions
// (feedback through the API, "沉淀为产物" sending no content). Synthetic data only.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactsPage } from '../../src/console/artifacts/ArtifactsPage.tsx';
import { EvaluationPage } from '../../src/console/evaluation/EvaluationPage.tsx';
import { TurnView } from '../../src/components/Timeline.tsx';
import { reduceEvents } from '../../src/timeline/model.ts';
import { mockApi, renderWith, SPACE } from '../helpers.tsx';

afterEach(() => vi.unstubAllGlobals());

const SET = '11111111-aaaa-4aaa-8aaa-000000000001';
const CASE1 = '11111111-aaaa-4aaa-8aaa-0000000000c1';
const CASE2 = '11111111-aaaa-4aaa-8aaa-0000000000c2';
const RUN1 = '11111111-aaaa-4aaa-8aaa-0000000000f1';
const RUN2 = '11111111-aaaa-4aaa-8aaa-0000000000f2';
const ME = '11111111-aaaa-4aaa-8aaa-0000000000aa';
const SESSION = '22222222-bbbb-4bbb-8bbb-000000000001';
const T0 = '2026-11-28T08:00:00Z';

const setRec = { id: SET, spaceId: SPACE, name: '合成随访评测', createdBy: ME, createdAt: T0, updatedAt: T0, caseCount: 2 };
const cases = [
  { id: CASE1, position: 0, prompt: '合成病例甲：随访电话怎么称呼？', mustInclude: ['随访专线'], mustNotInclude: [], regex: null },
  { id: CASE2, position: 1, prompt: '合成病例乙：复诊间隔', mustInclude: [], mustNotInclude: [], regex: '\\d+天' },
];
const run = (id: string, over: Record<string, unknown> = {}) => ({ id, setId: SET, spaceId: SPACE, startedBy: ME, targetPreset: null, purpose: 'clinical', model: 'local-qwen', status: 'completed', total: 2, done: 2, passed: 1, failureCode: null, startedAt: T0, finishedAt: T0, ...over });
const base = {
  'GET /api/admin/spaces': { body: [{ id: SPACE, name: '演示内科', status: 'active' }] },
  [`GET /api/admin/spaces/${SPACE}/eval-sets`]: { body: { sets: [setRec] } },
  [`GET /api/admin/eval-sets/${SET}`]: { body: { set: setRec, cases } },
  [`GET /api/admin/eval-sets/${SET}/runs`]: { body: { runs: [run(RUN2), run(RUN1, { passed: 1 })] } },
  [`GET /api/spaces/${SPACE}/presets`]: { body: [] },
  [`GET /api/admin/eval-runs/${RUN2}`]: {
    body: {
      run: run(RUN2),
      results: [
        { caseId: CASE1, position: 0, prompt: cases[0]!.prompt, passed: false, reasons: ['must-include:0'], replyExcerpt: '请拨打电话（合成）', sessionId: SESSION, durationMs: 900, change: 'new-fail' },
        { caseId: CASE2, position: 1, prompt: cases[1]!.prompt, passed: true, reasons: [], replyExcerpt: '14天后复诊', sessionId: SESSION, durationMs: 800, change: 'new-pass' },
      ],
      previousRunId: RUN1,
      newFailures: 1,
      newPasses: 1,
    },
  },
};

describe('规格 056 控制台评测与反馈', () => {
  it('REQ-EVL-001 评测集、运行通过率与"新失败"标记；运行请求只带被测对象与用途', async () => {
    const calls = mockApi({ ...base, [`POST /api/admin/eval-sets/${SET}/runs`]: { status: 202, body: run(RUN2, { status: 'running', done: 0, passed: 0 }) } });
    renderWith(<EvaluationPage isAdmin ownedSpaces={[]} />);
    await userEvent.click(await screen.findByText('合成随访评测'));
    const detail = await screen.findByTestId('eval-run-detail');
    expect(within(detail).getByTestId('eval-pass-rate').textContent).toContain('50%');
    expect(within(detail).getByTestId('eval-change-new-fail').textContent).toBe('新失败');
    expect(within(detail).getByTestId('eval-change-new-pass').textContent).toBe('新通过');
    expect(within(detail).getByTestId('eval-compare').textContent).toContain('新失败 1');
    expect(detail.textContent).toContain('缺少"随访专线"');
    await userEvent.click(screen.getByTestId('eval-start'));
    await waitFor(() => expect(calls).toContainEqual({ key: `POST /api/admin/eval-sets/${SET}/runs`, body: { purpose: 'clinical' } }));
  });

  it('REQ-EVL-001 新建评测集：名称与用例规则交给接口', async () => {
    const calls = mockApi({ ...base, [`POST /api/admin/spaces/${SPACE}/eval-sets`]: { status: 201, body: { set: setRec, cases } } });
    renderWith(<EvaluationPage isAdmin ownedSpaces={[]} />);
    await userEvent.click(await screen.findByTestId('eval-new-set'));
    await userEvent.type(screen.getByLabelText('评测集名称'), '合成评测');
    await userEvent.type(screen.getByLabelText('用例 1 输入提示'), '合成提示');
    await userEvent.type(screen.getByLabelText('用例 1 正则'), '随访');
    await userEvent.click(screen.getByTestId('eval-create-save'));
    await waitFor(() => expect(calls).toContainEqual({ key: `POST /api/admin/spaces/${SPACE}/eval-sets`, body: { name: '合成评测', cases: [{ prompt: '合成提示', mustInclude: [], mustNotInclude: [], regex: '随访' }] } }));
  });

  it('REQ-EVL-002 点评列表：会话前 8 位、评分、意见、成员', async () => {
    mockApi({
      ...base,
      'GET /api/admin/feedback': { body: { feedback: [{ sessionPrefix: '22222222', seq: 3, spaceId: SPACE, memberId: ME, memberLogin: 'doctor', memberName: '演示医生', rating: 'down', comment: '合成意见：没说复诊时间', updatedAt: T0 }] } },
    });
    renderWith(<EvaluationPage isAdmin ownedSpaces={[]} />);
    await userEvent.click(await screen.findByRole('tab', { name: '点评' }));
    const rows = await screen.findByTestId('feedback-rows');
    await waitFor(() => expect(rows.textContent).toContain('合成意见：没说复诊时间'));
    expect(rows.textContent).toContain('22222222 · 第 3 条');
    expect(rows.textContent).toContain('演示医生（doctor）');
    expect(rows.textContent).toContain('点踩');
    expect(rows.textContent).not.toContain(SESSION);
  });
});

const ART = '33333333-cccc-4ccc-8ccc-000000000001';
const artifact = { id: ART, spaceId: SPACE, authorId: ME, authorLogin: 'doctor', authorName: '演示医生', title: '合成随访要点', scope: 'space', status: 'pending', sourceSessionId: SESSION, sourceSeq: 2, model: 'local-qwen', reviewNote: null, createdAt: T0, updatedAt: T0, submittedAt: T0, decidedAt: null, canReview: true };

describe('规格 056 控制台产物中心', () => {
  it('REQ-ART-001 待审核列表、内容按受限 Markdown 显示（不执行 HTML）、批准', async () => {
    const calls = mockApi({
      'GET /api/admin/spaces': { body: [{ id: SPACE, name: '演示内科', status: 'active' }] },
      'GET /api/admin/artifacts?status=pending': { body: { artifacts: [artifact] } },
      [`GET /api/artifacts/${ART}`]: { body: { ...artifact, content: '**每 14 天复诊**<img src=x onerror=alert(1)>' } },
      [`POST /api/artifacts/${ART}/approve`]: { body: { ...artifact, status: 'published', canReview: false, content: 'x' } },
    });
    renderWith(<ArtifactsPage isAdmin={false} ownedSpaces={[{ id: SPACE, name: '演示内科' }]} />);
    const rows = await screen.findByTestId('artifact-rows');
    await waitFor(() => expect(rows.textContent).toContain('合成随访要点'));
    expect(rows.textContent).toContain('待你审核');
    expect(rows.textContent).toContain('空间 · 演示内科');
    await userEvent.click(screen.getByText('合成随访要点'));
    const content = await screen.findByTestId('artifact-content');
    expect(content.querySelector('strong')!.textContent).toBe('每 14 天复诊');
    expect(content.querySelector('img')).toBeNull();
    expect(screen.getByTestId('artifact-detail').textContent).toContain('22222222 · 第 2 条');
    await userEvent.click(screen.getByTestId('artifact-approve'));
    await waitFor(() => expect(calls.some((c) => c.key === `POST /api/artifacts/${ART}/approve`)).toBe(true));
  });

  it('REQ-ART-001 非管理员且不负责任何空间：不显示列表', () => {
    mockApi({});
    renderWith(<ArtifactsPage isAdmin={false} ownedSpaces={[]} />);
    expect(screen.queryByTestId('artifacts-page')).toBeNull();
  });
});

const ev = (seq: number, type: string, extra: Record<string, unknown> = {}) => ({ seq, type, at: T0, ...extra });

const turn = () => reduceEvents([ev(1, 'session.started'), ev(2, 'user.message', { text: '合成问题' }), ev(3, 'message.delta', { text: '合成回复：每 14 天复诊' }), ev(4, 'turn.end', { stopReason: 'end_turn' })] as never).turns[0]!;

describe('规格 056 工作台回复操作', () => {

  it('REQ-EVL-002 点踩写入服务端并可附意见', async () => {
    const calls = mockApi({
      [`GET /api/sessions/${SESSION}/feedback`]: { body: { feedback: [] } },
      [`PUT /api/sessions/${SESSION}/feedback/2`]: (b) => ({ body: { seq: 2, rating: (b as { rating: string }).rating, comment: (b as { comment: string | null }).comment, updatedAt: T0 } }),
    });
    renderWith(<TurnView turn={turn()} selectedTool={undefined} onSelectTool={() => undefined} sessionId={SESSION} />);
    await userEvent.click(screen.getByTestId('feedback-down'));
    await waitFor(() => expect(calls).toContainEqual({ key: `PUT /api/sessions/${SESSION}/feedback/2`, body: { rating: 'down', comment: null } }));
    await userEvent.type(await screen.findByTestId('feedback-comment-input'), '合成意见');
    await userEvent.click(screen.getByRole('button', { name: /^提\s?交$/ }));
    await waitFor(() => expect(calls).toContainEqual({ key: `PUT /api/sessions/${SESSION}/feedback/2`, body: { rating: 'down', comment: '合成意见' } }));
  });

  it('REQ-ART-001 沉淀为产物：只发送会话、轮次、标题与范围（不发送内容），空间范围随即申请发布', async () => {
    const created = { ...artifact, status: 'draft', canReview: false, content: '合成回复：每 14 天复诊' };
    const calls = mockApi({
      [`GET /api/sessions/${SESSION}/feedback`]: { body: { feedback: [] } },
      'POST /api/artifacts': { status: 201, body: created },
      [`POST /api/artifacts/${ART}/submit`]: { body: { ...created, status: 'pending' } },
    });
    renderWith(<TurnView turn={turn()} selectedTool={undefined} onSelectTool={() => undefined} sessionId={SESSION} />);
    await userEvent.click(screen.getByTestId('deposit-artifact'));
    const title = await screen.findByLabelText('产物标题');
    expect((title as HTMLInputElement).value).toBe('合成回复：每 14 天复诊');
    await userEvent.clear(title);
    await userEvent.type(title, '合成随访要点');
    await userEvent.click(screen.getByRole('button', { name: /^沉\s?淀$/ }));
    await waitFor(() => expect(calls.some((c) => c.key === `POST /api/artifacts/${ART}/submit`)).toBe(true));
    const post = calls.find((c) => c.key === 'POST /api/artifacts')!;
    expect(post.body).toEqual({ sessionId: SESSION, seq: 2, title: '合成随访要点', scope: 'space' });
    expect(JSON.stringify(post.body)).not.toContain('每 14 天');
  });
});

describe('规格 056 P1 工作台产物面板', () => {
  it('REQ-ART-001 已发布与我的产物；我的草稿可申请发布', async () => {
    const { ArtifactsPanel } = await import('../../src/artifacts/ArtifactsPanel.tsx');
    const pub = { ...artifact, status: 'published', canReview: undefined, title: '合成全院要点', scope: 'tenant' };
    const draft = { ...artifact, status: 'draft', canReview: undefined, title: '我的合成草稿' };
    const calls = mockApi({
      'GET /api/artifacts?view=published': { body: { artifacts: [pub] } },
      'GET /api/artifacts?view=mine': { body: { artifacts: [draft] } },
      [`GET /api/artifacts/${ART}`]: { body: { ...draft, content: '合成内容 **要点**' } },
      [`POST /api/artifacts/${ART}/submit`]: { body: { ...draft, status: 'pending', content: 'x' } },
    });
    renderWith(<ArtifactsPanel open onClose={() => undefined} />);
    expect((await screen.findByTestId('wb-artifact-item')).textContent).toContain('合成全院要点');
    await userEvent.click(screen.getByText('我的'));
    await userEvent.click(await screen.findByText('我的合成草稿'));
    expect((await screen.findByTestId('wb-artifact-content')).querySelector('strong')!.textContent).toBe('要点');
    await userEvent.click(screen.getByRole('button', { name: '申请发布' }));
    await waitFor(() => expect(calls.some((c) => c.key === `POST /api/artifacts/${ART}/submit`)).toBe(true));
  });
});
