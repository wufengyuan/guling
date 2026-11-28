// Spec 056 package D (module 8): 控制台 › 评测与反馈. Two tabs: 评测集 (sets per space, rule cases, runs against the space
// default or a published preset, pass rate and the comparison with the previous run) and 点评 (members' likes / dislikes
// and comments). Display only: the server decides every request (tenant admin: every space; space owner: their own).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Empty, Input, Popconfirm, Select, Space, Table, Tabs, Tag, Typography } from 'antd';
import { useState } from 'react';
import { admin } from '../../api/admin.ts';
import { api } from '../../api/client.ts';
import { evaluationApi, reasonText, type EvalCase, type EvalCaseInput, type EvalRun, type EvalRunDetail, type Purpose, type Rating } from '../../api/evaluation.ts';
import { displayText } from '../../text/invisible.ts';
import { attempt, attemptOk } from '../shared.tsx';

type SpaceRef = { id: string; name: string };
const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '—');
const pct = (passed: number, total: number) => (total === 0 ? '—' : `${Math.round((passed / total) * 100)}%`);
const PURPOSE_TEXT: Record<Purpose, string> = { clinical: '临床', qc_audit: '质控', research: '科研' };
const STATUS_TAG: Record<EvalRun['status'], { color: string; text: string }> = { running: { color: 'processing', text: '运行中' }, completed: { color: 'success', text: '已完成' }, failed: { color: 'error', text: '失败' } };
const CHANGE_TAG: Record<string, { color: string; text: string } | undefined> = { 'new-fail': { color: 'red', text: '新失败' }, 'new-pass': { color: 'green', text: '新通过' } };
const FAILURE_TEXT: Record<string, string> = { interrupted: '服务重启，运行中断', 'store-failed': '结果记录失败' };

function useSpaces(isAdmin: boolean, ownedSpaces: SpaceRef[]): SpaceRef[] {
  const all = useQuery({ queryKey: ['admin', 'spaces'], queryFn: admin.spaces, enabled: isAdmin });
  return isAdmin ? (all.data ?? []).filter((s) => s.status === 'active') : ownedSpaces;
}

const emptyCase = (): EvalCaseInput => ({ prompt: '', mustInclude: [], mustNotInclude: [], regex: null });
const toInput = (c: EvalCase): EvalCaseInput => ({ id: c.id, prompt: c.prompt, mustInclude: [...c.mustInclude], mustNotInclude: [...c.mustNotInclude], regex: c.regex });

/** The case editor: prompt plus rules (must contain / must not contain / regex). */
function CasesEditor({ cases, onChange }: { cases: EvalCaseInput[]; onChange: (next: EvalCaseInput[]) => void }) {
  const set = (i: number, patch: Partial<EvalCaseInput>) => onChange(cases.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      {cases.map((c, i) => (
        <div key={c.id ?? `new-${i}`} className="gl-card" style={{ border: '1px solid var(--gl-border, #e5e5e5)', borderRadius: 8, padding: 12 }} data-testid="eval-case-editor">
          <Space style={{ marginBottom: 6 }}>
            <Typography.Text strong>用例 {i + 1}</Typography.Text>
            <Button size="small" danger disabled={cases.length <= 1} onClick={() => onChange(cases.filter((_, j) => j !== i))}>
              删除
            </Button>
          </Space>
          <Input.TextArea aria-label={`用例 ${i + 1} 输入提示`} rows={2} maxLength={4000} value={c.prompt} placeholder="输入提示（只用合成病例）" onChange={(e) => set(i, { prompt: e.target.value })} />
          <Space wrap style={{ marginTop: 6, width: '100%' }}>
            <Select mode="tags" aria-label={`用例 ${i + 1} 必须包含`} style={{ minWidth: 220 }} placeholder="必须包含（回车添加）" value={c.mustInclude ?? []} onChange={(v: string[]) => set(i, { mustInclude: v })} open={false} />
            <Select mode="tags" aria-label={`用例 ${i + 1} 不得包含`} style={{ minWidth: 220 }} placeholder="不得包含（回车添加）" value={c.mustNotInclude ?? []} onChange={(v: string[]) => set(i, { mustNotInclude: v })} open={false} />
            <Input aria-label={`用例 ${i + 1} 正则`} style={{ width: 200 }} placeholder="正则（可选）" maxLength={200} value={c.regex ?? ''} onChange={(e) => set(i, { regex: e.target.value === '' ? null : e.target.value })} />
          </Space>
        </div>
      ))}
      <Button disabled={cases.length >= 50} onClick={() => onChange([...cases, emptyCase()])} data-testid="eval-add-case">
        添加用例（最多 50 条）
      </Button>
    </div>
  );
}

/** One run: pass rate, model, comparison with the previous completed run, and each case's result. */
export function RunDetail({ detail, cases }: { detail: EvalRunDetail; cases: EvalCase[] }) {
  const { run } = detail;
  const byId = new Map(cases.map((c) => [c.id, c]));
  const status = STATUS_TAG[run.status];
  return (
    <div data-testid="eval-run-detail">
      <Space wrap style={{ marginBottom: 8 }}>
        <Tag color={status.color}>{status.text}</Tag>
        <span data-testid="eval-pass-rate">
          通过率 <b>{pct(run.passed, run.done || run.total)}</b>（{run.passed} / {run.done}
          {run.status === 'running' ? ` · 共 ${run.total} 条` : ''}）
        </span>
        <span>被测：{run.targetPreset === null ? '空间默认' : `preset ${run.targetPreset}`}</span>
        <span>模型：{run.model ?? '—'}</span>
        <span>开始：{when(run.startedAt)}</span>
        {run.failureCode ? <Tag color="error">{FAILURE_TEXT[run.failureCode] ?? run.failureCode}</Tag> : null}
      </Space>
      <div style={{ marginBottom: 8 }} data-testid="eval-compare">
        {detail.previousRunId === null ? (
          <Typography.Text type="secondary">这是该评测集第一次完成的运行，没有可比较的上次结果。</Typography.Text>
        ) : (
          <Space>
            <span>与上次运行相比：</span>
            <Tag color={detail.newFailures > 0 ? 'red' : 'default'}>新失败 {detail.newFailures}</Tag>
            <Tag color={detail.newPasses > 0 ? 'green' : 'default'}>新通过 {detail.newPasses}</Tag>
          </Space>
        )}
      </div>
      <Table
        size="small"
        rowKey="caseId"
        pagination={false}
        dataSource={detail.results}
        columns={[
          { title: '#', dataIndex: 'position', width: 48, render: (v: number) => v + 1 },
          { title: '输入提示', dataIndex: 'prompt', render: (v: string | undefined) => (v === undefined ? <Typography.Text type="secondary">（用例已删除）</Typography.Text> : displayText(v, 120)) },
          {
            title: '结果',
            width: 150,
            render: (_: unknown, r: EvalRunDetail['results'][number]) => (
              <Space size={4} wrap>
                <Tag color={r.passed ? 'success' : 'error'}>{r.passed ? '通过' : '失败'}</Tag>
                {CHANGE_TAG[r.change] ? (
                  <Tag color={CHANGE_TAG[r.change]!.color} data-testid={`eval-change-${r.change}`}>
                    {CHANGE_TAG[r.change]!.text}
                  </Tag>
                ) : null}
              </Space>
            ),
          },
          { title: '原因', dataIndex: 'reasons', render: (v: string[], r: EvalRunDetail['results'][number]) => v.map((code) => reasonText(code, byId.get(r.caseId))).join('；') || '—' },
          {
            title: '回复摘要',
            dataIndex: 'replyExcerpt',
            render: (v: string) => (v === '' ? '—' : <pre style={{ whiteSpace: 'pre-wrap', margin: 0, fontFamily: 'inherit', maxHeight: 120, overflow: 'auto' }}>{displayText(v, 2000)}</pre>),
          },
        ]}
      />
    </div>
  );
}

function SetPanel({ setId, spaceId, onDeleted }: { setId: string; spaceId: string; onDeleted: () => void }) {
  const qc = useQueryClient();
  const detail = useQuery({ queryKey: ['eval-set', setId], queryFn: () => evaluationApi.set(setId), retry: false });
  const runs = useQuery({ queryKey: ['eval-runs', setId], queryFn: () => evaluationApi.runs(setId), retry: false, refetchInterval: (q) => (q.state.data?.some((r) => r.status === 'running') ? 3000 : false) });
  const presets = useQuery({ queryKey: ['space-presets', spaceId], queryFn: () => api.spacePresets(spaceId), retry: false });
  const [editing, setEditing] = useState<{ name: string; cases: EvalCaseInput[] } | undefined>();
  const [preset, setPreset] = useState<string>('');
  const [purpose, setPurpose] = useState<Purpose>('clinical');
  const [runId, setRunId] = useState<string>();
  const shownRun = runId ?? runs.data?.[0]?.id;
  const run = useQuery({
    queryKey: ['eval-run', shownRun],
    queryFn: () => evaluationApi.run(shownRun!),
    enabled: shownRun !== undefined,
    retry: false,
    refetchInterval: (q) => (q.state.data?.run.status === 'running' ? 2000 : false),
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['eval-set', setId] });
    void qc.invalidateQueries({ queryKey: ['eval-sets'] });
    void qc.invalidateQueries({ queryKey: ['eval-runs', setId] });
  };
  if (detail.isError) return <Alert type="error" showIcon title="评测集读取失败" />;
  const d = detail.data;
  if (d === undefined) return null;
  return (
    <div data-testid="eval-set-panel" style={{ marginTop: 16 }}>
      <Space style={{ marginBottom: 8 }}>
        <Typography.Title level={5} style={{ margin: 0 }}>
          {displayText(d.set.name, 100)}
        </Typography.Title>
        <span className="gl-meta">{d.cases.length} 条用例</span>
        {editing === undefined ? (
          <Button size="small" onClick={() => setEditing({ name: d.set.name, cases: d.cases.map(toInput) })}>
            编辑
          </Button>
        ) : null}
        <Popconfirm title="删除评测集及其全部运行记录？" okText="删除" cancelText="取消" onConfirm={async () => (await attemptOk(() => evaluationApi.deleteSet(setId))) && (refresh(), onDeleted())}>
          <Button size="small" danger>
            删除
          </Button>
        </Popconfirm>
      </Space>
      {editing !== undefined ? (
        <div style={{ marginBottom: 16 }}>
          <Input aria-label="评测集名称" value={editing.name} maxLength={100} onChange={(e) => setEditing({ ...editing, name: e.target.value })} style={{ marginBottom: 8, maxWidth: 360 }} />
          <CasesEditor cases={editing.cases} onChange={(cases) => setEditing({ ...editing, cases })} />
          <Space style={{ marginTop: 8 }}>
            <Button
              type="primary"
              onClick={async () => {
                if ((await attempt(() => evaluationApi.updateSet(setId, editing))) !== undefined) {
                  setEditing(undefined);
                  refresh();
                }
              }}
            >
              保存
            </Button>
            <Button onClick={() => setEditing(undefined)}>取消</Button>
          </Space>
        </div>
      ) : (
        <Table
          size="small"
          rowKey="id"
          pagination={false}
          style={{ marginBottom: 16 }}
          dataSource={d.cases}
          columns={[
            { title: '#', dataIndex: 'position', width: 48, render: (v: number) => v + 1 },
            { title: '输入提示', dataIndex: 'prompt', render: (v: string) => displayText(v, 160) },
            {
              title: '规则',
              render: (_: unknown, c: EvalCase) => (
                <Space size={4} wrap>
                  {c.mustInclude.map((t) => (
                    <Tag key={`i-${t}`} color="green">
                      含 {displayText(t, 40)}
                    </Tag>
                  ))}
                  {c.mustNotInclude.map((t) => (
                    <Tag key={`n-${t}`} color="red">
                      不含 {displayText(t, 40)}
                    </Tag>
                  ))}
                  {c.regex !== null ? <Tag color="blue">正则 {displayText(c.regex, 40)}</Tag> : null}
                </Space>
              ),
            },
          ]}
        />
      )}
      <Typography.Title level={5}>运行</Typography.Title>
      <Space wrap style={{ marginBottom: 8 }}>
        <span>被测对象</span>
        <Select
          aria-label="被测对象"
          style={{ width: 240 }}
          value={preset}
          onChange={setPreset}
          options={[{ value: '', label: '空间默认（空间的缺省模型）' }, ...(presets.data ?? []).filter((p) => p.name !== 'default' && p.available !== false).map((p) => ({ value: p.name, label: `preset ${p.title}（${p.name}）` }))]}
        />
        <Select aria-label="用途" style={{ width: 100 }} value={purpose} onChange={setPurpose} options={(['clinical', 'qc_audit', 'research'] as const).map((v) => ({ value: v, label: PURPOSE_TEXT[v] }))} />
        <Button
          type="primary"
          data-testid="eval-start"
          onClick={async () => {
            const started = await attempt(() => evaluationApi.startRun(setId, { ...(preset === '' ? {} : { preset }), purpose }));
            if (started !== undefined) {
              setRunId(started.id);
              refresh();
            }
          }}
        >
          运行评测
        </Button>
        <span className="gl-meta">以你的身份逐条新建会话（每条最多 120 秒），结束后自动关闭；同一时间本租户只运行一个评测。</span>
      </Space>
      <Table
        size="small"
        rowKey="id"
        pagination={false}
        dataSource={runs.data ?? []}
        locale={{ emptyText: '还没有运行' }}
        rowClassName={(r) => (r.id === shownRun ? 'ant-table-row-selected' : '')}
        onRow={(r) => ({ onClick: () => setRunId(r.id), style: { cursor: 'pointer' } })}
        columns={[
          { title: '开始时间', dataIndex: 'startedAt', render: when },
          { title: '状态', dataIndex: 'status', render: (v: EvalRun['status']) => <Tag color={STATUS_TAG[v].color}>{STATUS_TAG[v].text}</Tag> },
          { title: '通过率', render: (_: unknown, r: EvalRun) => `${pct(r.passed, r.done || r.total)}（${r.passed} / ${r.done}）` },
          { title: '被测', dataIndex: 'targetPreset', render: (v: string | null) => v ?? '空间默认' },
          { title: '模型', dataIndex: 'model', render: (v: string | null) => v ?? '—' },
        ]}
        data-testid="eval-runs"
      />
      {run.data !== undefined ? (
        <div style={{ marginTop: 12 }}>
          <RunDetail detail={run.data} cases={d.cases} />
        </div>
      ) : null}
    </div>
  );
}

function SetsTab({ spaces }: { spaces: SpaceRef[] }) {
  const qc = useQueryClient();
  const [picked, setPicked] = useState<string>();
  const spaceId = picked ?? spaces[0]?.id;
  const sets = useQuery({ queryKey: ['eval-sets', spaceId], queryFn: () => evaluationApi.sets(spaceId!), enabled: spaceId !== undefined, retry: false });
  const [setId, setSetId] = useState<string>();
  const [creating, setCreating] = useState<{ name: string; cases: EvalCaseInput[] } | undefined>();
  if (spaceId === undefined) return <Empty description="没有可管理的空间" />;
  return (
    <div data-testid="eval-sets-tab">
      <Space style={{ marginBottom: 12 }}>
        <span>空间</span>
        <Select style={{ width: 240 }} aria-label="空间" value={spaceId} onChange={(v) => (setPicked(v), setSetId(undefined), setCreating(undefined))} options={spaces.map((s) => ({ value: s.id, label: s.name }))} />
        <Button onClick={() => (setCreating({ name: '', cases: [emptyCase()] }), setSetId(undefined))} data-testid="eval-new-set">
          新建评测集
        </Button>
      </Space>
      {creating !== undefined ? (
        <div style={{ marginBottom: 16 }} data-testid="eval-create">
          <Alert type="info" showIcon style={{ marginBottom: 8 }} title="只用合成病例与合成数据；含疑似真实身份证号、手机号或病历号的内容会被拒绝。" />
          <Input aria-label="评测集名称" placeholder="评测集名称" value={creating.name} maxLength={100} onChange={(e) => setCreating({ ...creating, name: e.target.value })} style={{ marginBottom: 8, maxWidth: 360 }} />
          <CasesEditor cases={creating.cases} onChange={(cases) => setCreating({ ...creating, cases })} />
          <Space style={{ marginTop: 8 }}>
            <Button
              type="primary"
              data-testid="eval-create-save"
              onClick={async () => {
                const created = await attempt(() => evaluationApi.createSet(spaceId, creating));
                if (created !== undefined) {
                  setCreating(undefined);
                  setSetId(created.set.id);
                  void qc.invalidateQueries({ queryKey: ['eval-sets', spaceId] });
                }
              }}
            >
              保存
            </Button>
            <Button onClick={() => setCreating(undefined)}>取消</Button>
          </Space>
        </div>
      ) : null}
      <Table
        size="small"
        rowKey="id"
        pagination={false}
        dataSource={sets.data ?? []}
        locale={{ emptyText: sets.isError ? '读取失败' : '还没有评测集' }}
        onRow={(s) => ({ onClick: () => (setSetId(s.id), setCreating(undefined)), style: { cursor: 'pointer' } })}
        rowClassName={(s) => (s.id === setId ? 'ant-table-row-selected' : '')}
        columns={[
          { title: '名称', dataIndex: 'name', render: (v: string) => displayText(v, 100) },
          { title: '用例', dataIndex: 'caseCount', width: 80 },
          { title: '修改时间', dataIndex: 'updatedAt', render: when },
        ]}
        data-testid="eval-sets"
      />
      {setId !== undefined ? <SetPanel key={setId} setId={setId} spaceId={spaceId} onDeleted={() => setSetId(undefined)} /> : null}
    </div>
  );
}

export function FeedbackTab({ spaces }: { spaces: SpaceRef[] }) {
  const [spaceId, setSpaceId] = useState<string>('');
  const [rating, setRating] = useState<Rating | ''>('');
  const rows = useQuery({
    queryKey: ['feedback-review', spaceId, rating],
    queryFn: () => evaluationApi.review({ ...(spaceId === '' ? {} : { spaceId }), ...(rating === '' ? {} : { rating }) }),
    retry: false,
  });
  const names = new Map(spaces.map((s) => [s.id, s.name]));
  return (
    <div data-testid="feedback-tab">
      <Space style={{ marginBottom: 12 }}>
        <span>空间</span>
        <Select aria-label="点评空间" style={{ width: 220 }} value={spaceId} onChange={setSpaceId} options={[{ value: '', label: '全部（我可管理的）' }, ...spaces.map((s) => ({ value: s.id, label: s.name }))]} />
        <Select
          aria-label="评分"
          style={{ width: 120 }}
          value={rating}
          onChange={setRating}
          options={[
            { value: '', label: '全部评分' },
            { value: 'up', label: '点赞' },
            { value: 'down', label: '点踩' },
          ]}
        />
      </Space>
      <Table
        size="small"
        rowKey={(r) => `${r.sessionPrefix}-${r.seq}-${r.memberId}`}
        dataSource={rows.data ?? []}
        locale={{ emptyText: rows.isError ? '读取失败' : '还没有反馈' }}
        columns={[
          { title: '时间', dataIndex: 'updatedAt', render: when, width: 170 },
          { title: '空间', dataIndex: 'spaceId', render: (v: string) => names.get(v) ?? `${v.slice(0, 8)}…`, width: 140 },
          { title: '成员', render: (_: unknown, r) => `${displayText(r.memberName, 40)}（${r.memberLogin}）`, width: 160 },
          { title: '会话', dataIndex: 'sessionPrefix', render: (v: string, r) => <span className="gl-mono">{`${v} · 第 ${r.seq} 条`}</span>, width: 150 },
          { title: '评分', dataIndex: 'rating', render: (v: Rating) => (v === 'up' ? <Tag color="green">点赞</Tag> : <Tag color="red">点踩</Tag>), width: 80 },
          { title: '意见', dataIndex: 'comment', render: (v: string | null) => (v === null ? '—' : <span style={{ whiteSpace: 'pre-wrap' }}>{displayText(v, 500)}</span>) },
        ]}
        data-testid="feedback-rows"
      />
    </div>
  );
}

export function EvaluationPage({ isAdmin, ownedSpaces }: { isAdmin: boolean; ownedSpaces: SpaceRef[] }) {
  const spaces = useSpaces(isAdmin, ownedSpaces);
  return (
    <div data-testid="evaluation-page">
      <Tabs
        items={[
          { key: 'sets', label: '评测集', children: <SetsTab spaces={spaces} /> },
          { key: 'feedback', label: '点评', children: <FeedbackTab spaces={spaces} /> },
        ]}
      />
    </div>
  );
}
