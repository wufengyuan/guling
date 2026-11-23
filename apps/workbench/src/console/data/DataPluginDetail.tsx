import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, AutoComplete, Button, Checkbox, Descriptions, Form, Modal, Radio, Input, Select, Space, Table, Tag, Typography, message } from 'antd';
import { CREDENTIAL_REFS_KEY, CredentialDialog } from './DataCredentials.tsx';
import { credentialsApi } from './credentials-api.ts';
import { dataAttempt, dataErrorText } from './errors.ts';
import { useState } from 'react';
import { consoleApi, type DataPluginSpace, type DataTool } from '../../api/admin-console.ts';
import { dataGateway } from '../../api/data-gateway.ts';
import { displayText, escapeInvisible } from '../../text/invisible.ts';
import { RUNTIME_DISABLED_TEXT, SANDBOX_TEXT, codeText } from '../codes.ts';
import { roleModeOf, roleSetOf, tighteningOptions, type DeclaredTool, type RoleMode } from './tightening.ts';

const PURPOSE_TEXT: Record<string, string> = { clinical: '临床', qc_audit: '质控', research: '科研' };

/** AC11: the confirmation form offers only tightening choices and carries the observed signature. */
export function ConfirmToolForm({ installId, tool, onDone }: { installId: string; tool: DataTool; onDone: () => void }) {
  const declared = tool.declared as unknown as DeclaredTool;
  const o = tighteningOptions(declared);
  const [level, setLevel] = useState(declared.level);
  const [purposes, setPurposes] = useState<string[]>([...declared.purposes]);
  const [scope, setScope] = useState<'none' | 'claims'>(declared.scopeSupport);
  const [claims, setClaims] = useState(false);
  const [fieldLevels, setFieldLevels] = useState<Record<string, string>>({ ...declared.fieldLevels });
  const submit = async () => {
    try {
      await consoleApi.confirmTool(installId, tool.server, tool.tool, {
        signatureSha256: tool.observedSignatureSha256!, level, purposes: purposes as never, scopeSupport: scope,
        ...(Object.keys(fieldLevels).length > 0 ? { fieldLevels: fieldLevels as never } : {}), ...(Object.keys(o.fixedIdentifiers).length > 0 ? { identifiers: o.fixedIdentifiers } : {}),
        ...(Object.keys(o.fixedHandleParams).length > 0 ? { handleParams: o.fixedHandleParams } : {}), claimsAccepted: scope === 'claims' && claims,
      });
      onDone();
    } catch (e) {
      void message.error(dataErrorText(e));
    }
  };
  return (
    <Space orientation="vertical" data-testid="confirm-form">
      <Space>级别 <Select aria-label="确认级别" value={level} onChange={setLevel} options={o.levels.map((l) => ({ value: l, label: l }))} style={{ width: 90 }} data-testid="confirm-level" /></Space>
      {Object.entries(o.fieldLevels).map(([path, levels]) => (
        <Space key={path}>字段 <span className="gl-mono">{escapeInvisible(path)}</span><Select aria-label={`字段级别 ${path}`} value={fieldLevels[path]} onChange={(v) => setFieldLevels({ ...fieldLevels, [path]: v })} options={levels.map((l) => ({ value: l, label: l }))} style={{ width: 90 }} /></Space>
      ))}
      <Checkbox.Group aria-label="用途" value={purposes} onChange={(v) => setPurposes(v as string[])} options={o.purposes.map((p) => ({ value: p, label: PURPOSE_TEXT[p] ?? p }))} data-testid="confirm-purposes" />
      <Radio.Group aria-label="数据范围支持" value={scope} onChange={(e) => setScope(e.target.value as 'none' | 'claims')} options={o.scopeSupport.map((s) => ({ value: s, label: s === 'none' ? '不支持（只在数据范围为空间时可用）' : '按身份声明' }))} data-testid="confirm-scope" />
      {scope === 'none' ? <Typography.Text type="secondary">只在数据范围为空间时可用；对数据源而言只是名义上的空间范围。</Typography.Text> : null}
      {scope === 'claims' && o.claimsAcceptable ? <Checkbox checked={claims} onChange={(e) => setClaims(e.target.checked)}>接受按身份声明的范围限制（数据插件自行执行，古灵不能核实，R106）</Checkbox> : null}
      <Button type="primary" size="small" disabled={purposes.length === 0 || tool.observedSignatureSha256 === undefined} onClick={() => void submit()} data-testid="confirm-submit">确认</Button>
    </Space>
  );
}

/** The expanded row of a tool: the confirmation form while pending with an observed signature, else its state. */
function toolRow(installId: string, t: DataTool, refresh: () => void) {
  if (t.state === 'pending' && t.observedSignatureSha256) return <ConfirmToolForm installId={installId} tool={t} onDone={refresh} />;
  return <Typography.Text type="secondary">{t.state === 'confirmed' ? '已确认' : t.state === 'blocked' ? '被拦截' : t.state === 'write-unsupported' ? '写工具暂不支持' : '等待观察到工具签名'}</Typography.Text>;
}

function RolesEditor({ installId, space, onDone }: { installId: string; space: DataPluginSpace; onDone: () => void }) {
  const [mode, setMode] = useState<RoleMode>(roleModeOf(space.ceilingRoles));
  const [roles, setRoles] = useState<string>((space.ceilingRoles ?? []).join(', '));
  const save = () => void dataAttempt(() => consoleApi.putSpaceRoles(space.spaceId, installId, { ceilingRoles: roleSetOf(mode, roles.split(/[,，]/).map((x) => x.trim()).filter(Boolean)) })).then((ok) => ok && onDone());
  return (
    <Space data-testid="roles-editor">
      <Radio.Group size="small" value={mode} onChange={(e) => setMode(e.target.value as RoleMode)} options={[{ value: 'any', label: '不限' }, { value: 'some', label: '指定角色' }, { value: 'none', label: '全部禁止' }]} />
      {mode === 'some' ? <Input size="small" aria-label="角色上限" value={roles} onChange={(e) => setRoles(e.target.value)} style={{ width: 160 }} placeholder="如 doctor, nurse" /> : null}
      <Button size="small" onClick={save}>保存上限</Button>
    </Space>
  );
}

/** Spec 045 AC11: declaration and confirmation, bindings, the spaces it covers with roles, runtime and recent calls. */
export function DataPluginDetail({ installId }: { installId: string }) {
  const qc = useQueryClient();
  const detail = useQuery({ queryKey: ['console', 'data-plugin', installId], queryFn: () => dataGateway.plugin(installId), retry: false });
  const spaces = useQuery({ queryKey: ['console', 'data-plugin-spaces', installId], queryFn: () => consoleApi.dataSpaces(installId), retry: false });
  const sources = useQuery({ queryKey: ['console', 'data-sources'], queryFn: dataGateway.sources, retry: false });
  const [binding, setBinding] = useState(false);
  const [bindError, setBindError] = useState<string | undefined>();
  const [writingRef, setWritingRef] = useState(false);
  const refs = useQuery({ queryKey: CREDENTIAL_REFS_KEY, queryFn: credentialsApi.refs, retry: false, enabled: binding });
  const [form] = Form.useForm<Record<string, { dataSourceId?: string; credentialRef?: string; ack?: boolean }>>();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['console'] });
  if (detail.isError) return <Alert type="error" showIcon title={dataErrorText(detail.error)} action={<Button size="small" onClick={() => void detail.refetch()}>重试</Button>} />;
  const d = detail.data;
  if (d === undefined) return null;
  const decl = d.declaration as { servers?: { serverName: string; sources: { name: string }[] }[] };
  const pairs = (decl.servers ?? []).flatMap((s) => s.sources.map((src) => ({ server: s.serverName, source: src.name, key: `${s.serverName}/${src.name}` })));
  const saveBindings = async () => {
    const v = await form.validateFields();
    const list = pairs.map((p) => ({ server: p.server, source: p.source, dataSourceId: v[p.key]!.dataSourceId!, credentialRef: v[p.key]!.credentialRef!.trim(), accountAck: v[p.key]!.ack === true }));
    Modal.confirm({
      title: '保存绑定', content: '绑定变化将重建数据沙箱，全部已确认的工具回到待确认。', okText: '保存',
      onOk: () => consoleApi.putBindings(installId, list).then(() => { setBindError(undefined); setBinding(false); refresh(); }, (e: unknown) => setBindError(dataErrorText(e))),
    });
  };
  const restart = () => void consoleApi.restartData(installId).then(refresh, (e: unknown) => void message.error(dataErrorText(e)));
  return (
    <div data-testid="data-plugin-detail">
      <Typography.Title level={4} className="gl-serif">{displayText(d.title, 60)}</Typography.Title>
      {!d.bindingsComplete ? <Alert type="warning" showIcon title="请完成绑定" style={{ marginBottom: 8 }} /> : null}
      {d.disabledReason ? <Alert type="error" showIcon title={`沙箱已停用：${codeText(RUNTIME_DISABLED_TEXT, d.disabledReason)}`} description="请重新启动" style={{ marginBottom: 8 }} /> : null}
      <Descriptions size="small" bordered column={2} items={[
        { key: 'scope', label: '范围', children: d.scope === 'tenant' ? '全租户' : '空间' },
        { key: 'sandbox', label: '沙箱', children: codeText(SANDBOX_TEXT, d.sandbox) },
        { key: 'calls', label: '最近 24 小时', children: <>调用 {d.calls24h} · 拒绝 {d.denials24h} <a href="#/console/audit">在审计中查看（类别"数据插件"）</a></> },
        { key: 'sha', label: '归档杂凑', children: <span className="gl-mono">{d.archiveSha256.slice(0, 12)}</span> },
      ]} />
      <Space style={{ margin: '12px 0' }}>
        <Button onClick={() => setBinding(true)} data-testid="bindings-open">绑定数据源</Button>
        <Button onClick={restart} data-testid="data-restart">重新启动</Button>
      </Space>
      <Typography.Title level={5}>声明与确认</Typography.Title>
      <Table<DataTool> rowKey={(t) => `${t.server}/${t.tool}`} size="small" pagination={false} dataSource={d.toolList} data-testid="data-tools"
        expandable={{ expandedRowRender: (t) => toolRow(installId, t, refresh) }}
        columns={[
          { title: '工具', render: (_: unknown, t: DataTool) => <span className="gl-mono">{`${t.server}/${t.tool}`}</span> },
          { title: '声明级别', render: (_: unknown, t: DataTool) => String((t.declared as { level?: string }).level ?? '') },
          { title: '状态', render: (_: unknown, t: DataTool) => <Tag>{t.state === 'pending' ? '待确认' : t.state === 'confirmed' ? '已确认' : t.state === 'blocked' ? '被拦截' : '写工具不支持'}</Tag> },
          { title: '确认值', render: (_: unknown, t: DataTool) => (t.confirmed ? `${t.confirmed.level} · ${t.confirmed.purposes.map((p) => PURPOSE_TEXT[p] ?? p).join('、')}` : '—') },
          { title: '观察到的说明', render: (_: unknown, t: DataTool) => displayText(t.observedDescription, 200) },
        ]} />
      <Typography.Title level={5}>启用的空间</Typography.Title>
      {spaces.isError ? <Alert type="error" showIcon title={dataErrorText(spaces.error)} action={<Button size="small" onClick={() => void spaces.refetch()}>重试</Button>} data-testid="data-spaces-error" /> : (
        <Table<DataPluginSpace> rowKey="spaceId" size="small" pagination={false} dataSource={spaces.data?.spaces ?? []} data-testid="data-spaces"
          columns={[
            { title: '空间', render: (_: unknown, s: DataPluginSpace) => <>{displayText(s.spaceName, 40)}{s.spaceStatus === 'disabled' ? <Tag style={{ marginLeft: 4 }}>空间已停用</Tag> : null}</> },
            { title: '禁用', render: (_: unknown, s: DataPluginSpace) => (s.disabled ? <Tag color="red">已禁用</Tag> : '—') },
            { title: '角色上限', render: (_: unknown, s: DataPluginSpace) => <RolesEditor installId={installId} space={s} onDone={refresh} /> },
            { title: '空间收窄', render: (_: unknown, s: DataPluginSpace) => (s.roles === null ? '不限' : s.roles.length === 0 ? '全部禁止' : s.roles.join('、')) },
            { title: '生效角色', render: (_: unknown, s: DataPluginSpace) => (s.effectiveRoles === null ? '不限' : s.effectiveRoles.length === 0 ? '全部禁止' : s.effectiveRoles.join('、')) },
          ]} />
      )}
      <Modal open={binding} title="绑定数据源" width={720} okText="保存" onCancel={() => { setBinding(false); setBindError(undefined); }} onOk={() => void saveBindings()}>
        <Typography.Paragraph type="secondary">
          这里只填写凭据引用（不是凭据值）。还没有凭据？<Button type="link" size="small" onClick={() => setWritingRef(true)} data-testid="bindings-write-credential">写入凭据</Button>（写入后不可查看）。
        </Typography.Paragraph>
        {bindError ? <Alert type="error" showIcon title={bindError} style={{ marginBottom: 12 }} data-testid="bindings-error" /> : null}
        {(sources.data ?? []).filter((s) => s.state === 'active').length === 0 ? <Alert type="warning" showIcon title='还没有可用的数据源。请先到"数据源"页登记数据源。' style={{ marginBottom: 12 }} /> : null}
        <Form form={form} layout="vertical">
          {pairs.map((p) => (
            <Space key={p.key} align="start" wrap>
              <Typography.Text className="gl-mono">{p.key}</Typography.Text>
              <Form.Item name={[p.key, 'dataSourceId']} rules={[{ required: true, message: '请选择数据源' }]}>
                <Select aria-label={`数据源 ${p.key}`} style={{ width: 200 }} options={(sources.data ?? []).filter((s) => s.state === 'active').map((s) => ({ value: s.sourceId, label: displayText(s.name, 40) }))} />
              </Form.Item>
              <Form.Item name={[p.key, 'credentialRef']} rules={[{ required: true, message: '请填写凭据引用' }]}><AutoComplete aria-label={`凭据引用 ${p.key}`} placeholder="凭据引用" style={{ width: 180 }} options={(refs.data ?? []).map((r) => ({ value: r }))} /></Form.Item>
              <Form.Item name={[p.key, 'ack']} valuePropName="checked" rules={[{ validator: (_r, v) => (v === true ? Promise.resolve() : Promise.reject(new Error('请确认'))) }]}>
                <Checkbox>已确认该账号为最小权限的只读账号</Checkbox>
              </Form.Item>
            </Space>
          ))}
        </Form>
      </Modal>
      <CredentialDialog open={writingRef} onClose={(written) => { setWritingRef(false); if (written !== undefined) void qc.invalidateQueries({ queryKey: CREDENTIAL_REFS_KEY }); }} />
    </div>
  );
}
