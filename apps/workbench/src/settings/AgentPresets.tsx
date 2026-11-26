// Spec 055: 设置 › Agent 预设 as in DSH — "选择 Agent 的工具和工作方式…", 内置 cards (标准 / PTC / 极简 / 创造: name, badge
// "新任务默认" or "内置", the id in mono, description, 模式说明 / 如何使用 and the configuration icon) and 自定义 (the space's
// published Guling presets and the member's own drafts, then the dashed "+ 让 Agent 帮我创建预设模式"). Clicking a card
// makes it the member's default for new tasks; 创造模式 opens an authoring session; an unsupported mode is greyed out
// with its reason. Kernel presets act through the personal composition (ACP has no per-session preset choice).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Empty, Modal, Tag, Tooltip, message } from 'antd';
import { useState, type ReactNode } from 'react';
import { agentSettingsApi, agentSettingsKey, type AgentMode, type AgentSettings } from '../api/agent-settings.ts';
import { ApiError, api } from '../api/client.ts';
import { IconFile, IconPlus } from '../components/icons.tsx';
import { useAuthoringEntry } from '../plugins/PluginsPage.tsx';

const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));

/** 模式说明 / 如何使用 per kernel mode, as Guling applies it. */
const GUIDE: Record<string, { explain: string; usage: string }> = {
  standard: {
    explain: 'Agent 直接调用工具来读写文件、检索资料和执行终端命令，包含技能、目标、子 Agent、工作流和上下文压缩。古灵中它就是你的个人实例的完整组合（空间关闭"本地工具"时没有命令与文件工具）。',
    usage: '新建任务时说明要完成什么、相关文件在哪里，以及怎样判断完成。例如：「阅读本空间的随访记录模板，整理出字段清单并标出待确认的字段。」',
  },
  ptc: {
    explain: 'PTC（Programmatic Tool Calling）让 Agent 用代码组织工具调用，先在程序中筛选、合并结果再交给模型。古灵个人实例尚未验证它的执行器，所以暂不可用。',
    usage: '需要批量处理时，在标准模式中说明输入、处理规则和输出格式，Agent 可以用工作流工具完成。',
  },
  minimal: {
    explain: '只保留终端、文件工具与上下文压缩，适合测试和对比模型的基础表现。古灵中它停用检索、技能、子 Agent、工作流、目标与待办等工具行；与 DSH 不同的是文件读写工具保留完整。',
    usage: '设为新任务默认后，个人实例在下次新建会话或立即重启时按极简组合启动；切回标准模式即恢复。',
  },
  cordis: {
    explain: '用对话定制 DSH：让 Agent 编写插件、添加新功能或界面。古灵中它是你的创作实例（单独的沙箱，插件草稿经试用、提交与审核后才进入市场）。',
    usage: '点"进入创造模式"开始一个创作会话，描述你想要的插件；Agent 写好后会请你试用。创造模式不能设为新任务默认。',
  },
};

function ModeCard(props: { title: string; id: string; badge: ReactNode; description: string; selected: boolean; disabled?: string; onClick?: () => void; footer: ReactNode; testId: string }) {
  const card = (
    <div
      className={`gl-preset-card${props.selected ? ' is-selected' : ''}${props.disabled ? ' is-disabled' : ''}`}
      data-testid={props.testId}
      data-mode={props.id}
      role={props.onClick ? 'button' : undefined}
      tabIndex={props.onClick && !props.disabled ? 0 : undefined}
      aria-disabled={props.disabled ? true : undefined}
      aria-pressed={props.onClick ? props.selected : undefined}
      onClick={props.disabled ? undefined : props.onClick}
      onKeyDown={(e) => {
        if (!props.disabled && props.onClick && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          props.onClick();
        }
      }}
    >
      <div className="gl-preset-head">
        <span className="gl-preset-title">{props.title}</span>
        {props.badge}
        <span className="gl-mono gl-preset-id">{props.id}</span>
      </div>
      <div className="gl-preset-desc">{props.description}</div>
      {props.disabled ? (
        <div className="gl-meta" style={{ padding: '0 18px 10px' }} data-testid="preset-unsupported">
          {props.disabled}
        </div>
      ) : null}
      <div className="gl-preset-foot" onClick={(e) => e.stopPropagation()}>
        {props.footer}
      </div>
    </div>
  );
  return card;
}

export function AgentPresets({ spaceId, onAuthoring, onFactory, factoryReason }: { spaceId: string; onAuthoring?: (sessionId: string) => void; onFactory?: () => void; factoryReason?: string }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: agentSettingsKey(spaceId), queryFn: () => agentSettingsApi.get(spaceId), retry: false });
  const published = useQuery({ queryKey: ['space-presets', spaceId], queryFn: () => api.spacePresets(spaceId), retry: false });
  const drafts = useQuery({ queryKey: ['preset-drafts', spaceId], queryFn: () => api.presetDrafts(spaceId), retry: false });
  const authoring = useAuthoringEntry(spaceId, onAuthoring);
  const [guide, setGuide] = useState<{ title: string; body: string }>();
  const [saving, setSaving] = useState(false);
  const data = q.data;
  const setDefault = async (preset: string, title: string) => {
    if (saving || data?.defaultPreset === preset) return;
    setSaving(true);
    try {
      qc.setQueryData<AgentSettings>(agentSettingsKey(spaceId), await agentSettingsApi.setDefaultPreset(spaceId, preset));
      void message.success(`新任务将默认使用「${title}」`);
    } catch (e) {
      void message.error(errText(e));
    } finally {
      setSaving(false);
    }
  };
  const footer = (m: AgentMode) => (
    <>
      <button type="button" className="gl-link-button" onClick={() => setGuide({ title: `${m.title} · 模式说明`, body: GUIDE[m.id]?.explain ?? m.description })}>
        模式说明
      </button>
      <button type="button" className="gl-link-button" onClick={() => setGuide({ title: `${m.title} · 如何使用`, body: GUIDE[m.id]?.usage ?? m.description })}>
        如何使用
      </button>
      {m.kind === 'authoring' ? (
        <Tooltip title={authoring.reason}>
          <button type="button" className="gl-link-button" disabled={!authoring.enabled || authoring.busy} onClick={() => void authoring.start()} data-testid="preset-enter-authoring">
            {authoring.busy ? '正在进入…' : '进入创造模式'}
          </button>
        </Tooltip>
      ) : null}
      <Tooltip title="查看配置">
        <button
          type="button"
          className="gl-link-button gl-preset-doc"
          aria-label={`${m.title} · 查看配置`}
          onClick={() =>
            setGuide({
              title: `${m.title} · 配置`,
              body: m.kind === 'authoring' ? '创作实例：个人组合 + 插件管理工具与 DSH 的创作技能；联网、DeepSeek 外部服务与插件市场始终停用。' : m.disabledRows.length === 0 ? '个人实例组合原样，不额外停用任何内置插件。' : `在个人实例组合上停用：${m.disabledRows.join('、')}`,
            })
          }
        >
          <IconFile />
        </button>
      </Tooltip>
    </>
  );
  const customs = (published.data ?? []).filter((p) => p.name !== 'default');
  const myDrafts = (drafts.data ?? []).filter((d) => d.status !== 'published');
  return (
    <div data-testid="settings-presets">
      <div className="gl-settings-title">Agent 预设</div>
      <div className="gl-meta" style={{ marginBottom: 12 }}>
        选择 Agent 的工具和工作方式。日常任务用「标准模式」，扩展 DSH 的能力用「创造模式」。
      </div>
      {q.isError ? <Alert type="error" showIcon title={errText(q.error)} /> : null}
      <div className="gl-preset-section">内置</div>
      {data !== undefined && data.modes.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="本空间的内核没有可选的内置预设" /> : null}
      <div className="gl-preset-grid">
        {(data?.modes ?? []).map((m) => {
          const isDefault = data?.defaultPreset === m.id;
          return (
            <ModeCard
              key={m.id}
              testId="preset-card"
              id={m.id}
              title={m.title}
              description={m.description}
              selected={isDefault}
              {...(m.kind === 'unsupported' ? { disabled: m.unsupportedReason ?? '古灵暂不支持' } : {})}
              {...(m.kind === 'composition' ? { onClick: () => void setDefault(m.id, m.title) } : m.kind === 'authoring' && authoring.enabled ? { onClick: () => void authoring.start() } : {})}
              badge={
                isDefault ? (
                  <span className="gl-preset-default" data-testid="preset-default-badge">
                    新任务默认
                  </span>
                ) : (
                  <Tag bordered className="gl-preset-tag">
                    {m.kind === 'unsupported' ? '暂不支持' : '内置'}
                  </Tag>
                )
              }
              footer={footer(m)}
            />
          );
        })}
      </div>
      <div className="gl-preset-section" style={{ marginTop: 20 }}>
        自定义
      </div>
      {customs.length > 0 || myDrafts.length > 0 ? (
        <div className="gl-preset-grid" style={{ marginBottom: 12 }}>
          {customs.map((p) => {
            const value = `preset:${p.name}`;
            const isDefault = data?.defaultPreset === value;
            return (
              <ModeCard
                key={p.name}
                testId="custom-preset-card"
                id={p.name}
                title={p.title}
                description={p.description || '暂无描述。'}
                selected={isDefault}
                {...(p.available ? { onClick: () => void setDefault(value, p.title) } : { disabled: '该预设当前不可用（模型或工具不在本空间开放的范围内）' })}
                badge={isDefault ? <span className="gl-preset-default">新任务默认</span> : <Tag bordered className="gl-preset-tag">{p.revision === null ? '已发布' : `已发布 v${p.revision}`}</Tag>}
                footer={<span className="gl-meta">本空间审核发布 · 新建会话时也可单独选择</span>}
              />
            );
          })}
          {myDrafts.map((d) => (
            <ModeCard
              key={d.id}
              testId="draft-preset-card"
              id={d.name ?? d.id.slice(0, 8)}
              title={d.content.title || '未命名草稿'}
              description={d.content.description || '暂无描述。'}
              selected={false}
              {...(onFactory ? { onClick: onFactory } : {})}
              badge={<Tag bordered className="gl-preset-tag">{d.status === 'submitted' ? '审核中' : '草稿'}</Tag>}
              footer={<span className="gl-meta">仅你可见 · 提交审核并发布后可设为默认</span>}
            />
          ))}
        </div>
      ) : null}
      <Tooltip title={onFactory ? undefined : factoryReason}>
        <button type="button" className="gl-preset-create" disabled={onFactory === undefined} onClick={onFactory} data-testid="preset-create">
          <IconPlus /> 让 Agent 帮我创建预设模式
        </button>
      </Tooltip>
      <Modal open={guide !== undefined} title={guide?.title} footer={null} onCancel={() => setGuide(undefined)} destroyOnHidden>
        <p style={{ whiteSpace: 'pre-wrap' }}>{guide?.body}</p>
      </Modal>
    </div>
  );
}
