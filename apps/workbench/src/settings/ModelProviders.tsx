// Spec 054: 设置 › 模型 as in DSH — one row per provider with a status dot (green: last test succeeded; red: failed or
// never tested), 编辑 / 删除, and a dashed "+ 添加模型提供商". Tenant admins manage the tenant's providers here and on the
// console's model catalogue page (same component, same API); members see what their space may use, pick their default
// model, and read "由管理员配置". The API key field is write-only: never shown again, empty on edit means unchanged.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Collapse, Empty, Form, Input, Modal, Popconfirm, Select, Space, Tag, Tooltip, message } from 'antd';
import { useState } from 'react';
import { ApiError } from '../api/client.ts';
import { DEFAULT_BASE, KIND_LABEL, providersApi, resultText, type ModelProvider, type ProviderKind, type ProviderStatus } from '../api/model-providers.ts';

const QK = ['model-providers'];
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));

function Dot({ status }: { status: ProviderStatus }) {
  const ok = status.state === 'ok';
  const title = status.state === 'untested' ? '尚未测试连接' : `${ok ? '连接正常' : `连接失败：${resultText(status.code)}`}${status.testedAt ? `（${new Date(status.testedAt).toLocaleString('zh-CN', { hour12: false })}）` : ''}`;
  return (
    <Tooltip title={title}>
      <span data-testid="provider-dot" data-state={status.state} aria-label={title} style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 4, background: ok ? '#22a55b' : '#e5484d', marginLeft: 8, verticalAlign: 'middle' }} />
    </Tooltip>
  );
}

/** Security review M3: new models are usable in every space — the server names them and asks once. */
/** Security review M3: new models are usable in every space — the server names them and asks once. */
function confirmed<T>(send: (confirmEgress: boolean) => Promise<T>): Promise<T> {
  return send(false).catch((e: unknown) => {
    if (!(e instanceof ApiError) || e.code !== 'egress-confirmation-required') throw e;
    return new Promise<T>((resolve, reject) => {
      Modal.confirm({
        title: '确认这些模型可被各空间选用？',
        content: (
          <div>
            <p>{e.message}</p>
            <ul data-testid="affected-spaces">
              {e.details.map((d) => (
                <li key={d}>{d}</li>
              ))}
            </ul>
          </div>
        ),
        okText: '确认保存',
        cancelText: '取消',
        onOk: () => send(true).then(resolve, reject),
        onCancel: () => reject(new ApiError(0, 'cancelled', '已取消，未保存模型')),
      });
    });
  });
}

interface FormValues {
  kind: ProviderKind;
  displayName: string;
  baseUrl: string;
  apiKey?: string;
  models?: string[];
}

/**
 * The inline editor under a provider row (DSH 2026-11 reference): the API key field ("留空使用已保存凭据"), a collapsed
 * "自定义设置" (type, name, base URL, models, discovery) and 取消 / 保存. A new provider opens with 自定义设置 expanded.
 */
function ProviderEditor({ initial, onClose, onChanged }: { initial: ModelProvider | undefined; onClose(): void; onChanged(): void }) {
  const [form] = Form.useForm<FormValues>();
  const [key, setKey] = useState<string | undefined>(initial?.key);
  const [discovered, setDiscovered] = useState<string[]>([]);
  const [busy, setBusy] = useState<string>();
  const [note, setNote] = useState<{ type: 'success' | 'error' | 'info'; text: string }>();
  const [status, setStatus] = useState<ProviderStatus | undefined>(initial?.status);
  const [custom, setCustom] = useState<string[]>(initial === undefined ? ['custom'] : []);
  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    try {
      await fn();
    } catch (e) {
      setNote({ type: 'error', text: errText(e) });
    } finally {
      setBusy(undefined);
    }
  };
  const discover = async (k: string) => {
    const r = await providersApi.discover(k);
    setCustom(['custom']);
    if (r.ok) {
      setDiscovered(r.models);
      setNote({ type: 'info', text: r.models.length > 0 ? `已获取 ${r.models.length} 个模型，请在"模型"中选择要使用的模型后保存` : '提供商没有返回模型，请手工填写模型名' });
    } else setNote({ type: 'error', text: `无法自动获取模型（${resultText(r.code)}），请手工填写模型名` });
  };
  // Spec 054: a platform row (deployment backend, auth: tenant) — only this tenant's own key can be set.
  const platform = initial?.source === 'platform';
  const save = () =>
    run('save', async () => {
      if (platform) {
        const apiKey = (form.getFieldValue('apiKey') as string | undefined) ?? '';
        if (apiKey === '') {
          onClose();
          return;
        }
        await providersApi.update(key!, { apiKey });
        form.setFieldValue('apiKey', '');
        setStatus({ state: 'untested' });
        onChanged();
        setNote({ type: 'success', text: '已保存本单位的密钥，下一次请求即使用它；请测试连接' });
        return;
      }
      const v = await form.validateFields().catch(() => {
        setCustom(['custom']);
        throw new Error('请检查自定义设置中的必填项');
      });
      const models = v.models ?? [];
      if (key === undefined) {
        const created = await confirmed((c) => providersApi.create({ kind: v.kind, displayName: v.displayName, baseUrl: v.baseUrl, apiKey: v.apiKey ?? '', ...(models.length > 0 ? { models } : {}), ...(c ? { confirmEgress: true } : {}) }));
        setKey(created.key);
        form.setFieldValue('apiKey', '');
        onChanged();
        // A new provider stays open: pick the discovered models, then save again and test.
        if (models.length === 0) await discover(created.key);
        else setNote({ type: 'success', text: '已保存，可以测试连接' });
        return;
      }
      await confirmed((c) => providersApi.update(key, { displayName: v.displayName, baseUrl: v.baseUrl, models, ...(v.apiKey ? { apiKey: v.apiKey } : {}), ...(c ? { confirmEgress: true } : {}) }));
      form.setFieldValue('apiKey', '');
      onChanged();
      setNote({ type: 'success', text: '已保存' });
    });
  const test = () =>
    run('test', async () => {
      const s = await providersApi.test(key!);
      setStatus(s);
      onChanged();
      setNote(s.state === 'ok' ? { type: 'success', text: `连接成功（${s.model}）` } : { type: 'error', text: `连接失败：${resultText(s.code)}` });
    });
  const options = [...new Set([...discovered, ...(form.getFieldValue('models') ?? [])])].map((m) => ({ value: m, label: m }));
  return (
    <div data-testid="provider-editor" style={{ background: '#f5f6f8', borderRadius: 12, padding: '16px 20px', marginTop: 12 }}>
      <Form
        form={form}
        layout="vertical"
        requiredMark={false}
        initialValues={initial === undefined ? { kind: 'openai-compatible', models: [] } : { kind: initial.kind, displayName: initial.displayName, baseUrl: initial.baseUrl, models: initial.models.map((m) => m.backendModel) }}
        onValuesChange={(changed: Partial<FormValues>) => {
          if (changed.kind !== undefined && key === undefined) {
            const base = DEFAULT_BASE[changed.kind];
            if (base !== undefined) form.setFieldValue('baseUrl', base);
            if (!form.getFieldValue('displayName')) form.setFieldValue('displayName', KIND_LABEL[changed.kind].replace(' 兼容', ''));
          }
        }}
      >
        <div style={{ fontWeight: 600, marginBottom: 12 }}>{initial?.displayName ?? '添加模型提供商'}</div>
        <Form.Item
          label={
            <Space size={4}>
              API 密钥
              <Tooltip title="只写：保存后不再显示，存放在本单位的密钥服务中。修改 Base URL 的主机时须重新填写。">
                <span className="gl-meta" style={{ cursor: 'help' }}>
                  ?
                </span>
              </Tooltip>
            </Space>
          }
          name="apiKey"
          rules={key === undefined ? [{ required: true, min: 8, message: '请输入 API 密钥' }] : []}
        >
          <Input.Password data-testid="provider-key" autoComplete="new-password" placeholder={key === undefined ? '填入该提供商的 API 密钥' : '留空使用已保存凭据'} visibilityToggle={false} />
        </Form.Item>
        {platform ? (
          <div className="gl-meta" style={{ marginBottom: 12 }}>
            平台提供的模型：可填入本单位自己的 API 密钥（只写），地址与模型由平台配置。{initial?.keyOverridden ? '当前使用本单位的密钥。' : '当前使用平台配置的密钥。'}
          </div>
        ) : null}
        <Collapse
          style={platform ? { display: 'none' } : { borderTop: '1px solid var(--rule)', marginBottom: 12 }}
          ghost
          size="small"
          activeKey={custom}
          onChange={(k) => setCustom(Array.isArray(k) ? k : [k])}
          items={[
            {
              key: 'custom',
              label: '自定义设置',
              forceRender: true,
              children: (
                <>
                  <Form.Item label="类型" name="kind">
                    <Select disabled={key !== undefined} data-testid="provider-kind" options={(Object.keys(KIND_LABEL) as ProviderKind[]).map((k) => ({ value: k, label: KIND_LABEL[k] }))} />
                  </Form.Item>
                  <Form.Item label="显示名" name="displayName" rules={[{ required: true, max: 64, message: '请输入 1–64 个字的显示名' }]}>
                    <Input data-testid="provider-name" placeholder="例如 DeepSeek" />
                  </Form.Item>
                  <Form.Item label="Base URL" name="baseUrl" extra="OpenAI 兼容接口的地址（通常以 /v1 结尾），须以 https:// 开头" rules={[{ required: true, message: '请输入 Base URL' }]}>
                    <Input data-testid="provider-url" placeholder="https://api.example.com/v1" />
                  </Form.Item>
                  <Form.Item label="模型" name="models" extra={key === undefined ? '可先留空：保存后自动获取模型列表；获取失败时在此手工填写模型名' : '选择自动获取的模型，或输入模型名后回车'}>
                    <Select mode="tags" data-testid="provider-models" options={options} placeholder="例如 deepseek-chat" tokenSeparators={[',', ' ']} />
                  </Form.Item>
                  {key !== undefined ? (
                    <Button size="small" loading={busy === 'discover'} onClick={() => void run('discover', () => discover(key))} data-testid="provider-discover">
                      获取模型列表
                    </Button>
                  ) : null}
                  <div className="gl-meta" style={{ marginTop: 8 }}>
                    添加的提供商在域外：请求经出域网关逐次检查（含真实标识即拒绝），本单位未允许出域时改用本地模型。
                  </div>
                </>
              ),
            },
          ]}
        />
        {note !== undefined ? <Alert style={{ marginBottom: 12 }} type={note.type} showIcon title={note.text} data-testid="provider-note" /> : null}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <Space>
            {key !== undefined ? (
              <Button loading={busy === 'test'} onClick={() => void test()} data-testid="provider-test">
                测试连接
              </Button>
            ) : null}
            {status !== undefined && key !== undefined ? <Dot status={status} /> : null}
          </Space>
          <Space>
            <Button onClick={onClose} data-testid="provider-cancel" autoInsertSpace={false}>
              {key !== undefined && initial === undefined ? '完成' : '取消'}
            </Button>
            <Button type="primary" loading={busy === 'save'} onClick={() => void save()} data-testid="provider-save" autoInsertSpace={false} style={{ background: '#111', borderColor: '#111' }}>
              保存
            </Button>
          </Space>
        </div>
      </Form>
    </div>
  );
}

/** `spaceId`: the member's space (what they may use and their default model); absent on the console page (admins only). */
export function ModelProviders({ spaceId }: { spaceId?: string }) {
  const qc = useQueryClient();
  const view = useQuery({ queryKey: [...QK, spaceId ?? ''], queryFn: () => providersApi.view(spaceId), retry: false });
  const [editing, setEditing] = useState<ModelProvider | 'new'>();
  const [testing, setTesting] = useState<string>();
  const refresh = () => void qc.invalidateQueries({ queryKey: QK });
  const v = view.data;
  const remove = async (p: ModelProvider) => {
    try {
      await providersApi.remove(p.key);
      refresh();
    } catch (e) {
      void message.error(errText(e));
    }
  };
  const test = async (p: ModelProvider) => {
    setTesting(p.key);
    try {
      const s = await providersApi.test(p.key);
      if (s.state === 'ok') void message.success(`${p.displayName}：连接成功`);
      else void message.error(`${p.displayName}：${resultText(s.code)}`);
      refresh();
    } catch (e) {
      void message.error(errText(e));
    } finally {
      setTesting(undefined);
    }
  };
  const setDefault = async (model: string | null) => {
    if (spaceId === undefined) return;
    try {
      await providersApi.setDefault(spaceId, model);
      refresh();
      void message.success(model === null ? '已改为使用空间缺省模型' : `新会话将使用 ${model}`);
    } catch (e) {
      void message.error(errText(e));
    }
  };
  return (
    <div data-testid="model-providers">
      <div className="gl-serif" style={{ fontSize: 16, fontWeight: 600 }}>
        模型
      </div>
      <div className="gl-meta" style={{ margin: '4px 0 12px' }} data-testid="providers-hint">
        {v?.canManage === false ? '由管理员配置。你可以选择自己新会话使用的默认模型。' : '填入各提供商的 API 密钥即可使用其模型。'}
      </div>
      {view.isError ? <Alert type="warning" showIcon title={errText(view.error)} /> : null}
      {spaceId !== undefined && v !== undefined ? (
        <div className="gl-meta" style={{ marginBottom: 8 }} data-testid="default-model">
          默认模型：{v.defaultModel ?? `${v.spaceDefault ?? '空间缺省'}（空间缺省）`}
          {v.defaultModel !== null ? (
            <Button size="small" type="link" onClick={() => void setDefault(null)}>
              改用空间缺省
            </Button>
          ) : null}
        </div>
      ) : null}
      {v !== undefined && v.providers.length === 0 && !v.canManage ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="管理员尚未配置模型提供商" /> : null}
      {(v?.providers ?? []).map((p) => (
        <div key={p.key} className="gl-card" data-testid="provider-row" data-key={p.key}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ minWidth: 0 }}>
              <span style={{ fontWeight: 600 }}>{p.displayName}</span>
              <Dot status={p.status} />
              {p.source === 'platform' ? <Tag style={{ marginLeft: 8 }}>平台提供</Tag> : null}
              {p.baseUrl !== undefined ? <div className="gl-meta gl-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.baseUrl}</div> : null}
            </div>
            {v?.canManage ? (
              <Space size={4} style={{ flex: 'none' }}>
                <Button size="small" loading={testing === p.key} onClick={() => void test(p)} data-testid="row-test" autoInsertSpace={false}>
                  测试
                </Button>
                {p.source === 'platform' && p.keyEditable === true ? (
                  <Button size="small" onClick={() => setEditing(editing !== 'new' && editing?.key === p.key ? undefined : p)} data-testid="row-edit" autoInsertSpace={false}>
                    编辑
                  </Button>
                ) : null}
                {p.source === 'tenant' ? (
                  <>
                    <Button size="small" onClick={() => setEditing(editing !== 'new' && editing?.key === p.key ? undefined : p)} data-testid="row-edit" autoInsertSpace={false}>
                      编辑
                    </Button>
                    <Popconfirm title={`删除 ${p.displayName}？其模型将不能再使用`} okText="删除" cancelText="取消" onConfirm={() => void remove(p)}>
                      <Button size="small" type="text" danger data-testid="row-delete" autoInsertSpace={false}>
                        删除
                      </Button>
                    </Popconfirm>
                  </>
                ) : null}
              </Space>
            ) : null}
          </div>
          {editing !== 'new' && editing?.key === p.key ? <ProviderEditor key={p.key} initial={p} onClose={() => setEditing(undefined)} onChanged={refresh} /> : null}
          {p.models.length > 0 ? (
            <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {p.models.map((m) => {
                const isDefault = v?.defaultModel === m.name;
                return (
                  <span key={m.name} data-testid="provider-model" data-model={m.name} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, border: '1px solid var(--rule)', borderRadius: 8, padding: '2px 8px' }}>
                    <span className="gl-mono">{m.backendModel}</span>
                    {m.egress ? <Tag color="orange" style={{ margin: 0 }}>可能出域</Tag> : <Tag color="green" style={{ margin: 0 }}>域内</Tag>}
                    {spaceId !== undefined ? (
                      isDefault ? (
                        <Tag color="blue" style={{ margin: 0 }}>默认</Tag>
                      ) : (
                        <Button size="small" type="link" style={{ padding: 0, height: 'auto' }} onClick={() => void setDefault(m.name)} data-testid="set-default">
                          设为默认
                        </Button>
                      )
                    ) : null}
                  </span>
                );
              })}
            </div>
          ) : (
            <div className="gl-meta" style={{ marginTop: 6 }}>
              尚未添加模型
            </div>
          )}
        </div>
      ))}
      {editing === 'new' ? (
        <div className="gl-card" data-testid="provider-row-new">
          <ProviderEditor initial={undefined} onClose={() => setEditing(undefined)} onChanged={refresh} />
        </div>
      ) : null}
      {v?.canManage && editing !== 'new' ? (
        <Button block type="dashed" style={{ height: 48 }} onClick={() => setEditing('new')} data-testid="add-provider">
          + 添加模型提供商
        </Button>
      ) : null}
    </div>
  );
}
