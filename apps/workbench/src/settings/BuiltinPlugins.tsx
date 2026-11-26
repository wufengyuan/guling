// Spec 055: 设置 › 内置插件 as in DSH — "查看内置部署的插件列表", a search box, the "会话插件 · 由 Agent 预设按会话组成" group with
// the preset selector on the right, then the other built-in rows in a collapsed "全局插件" group (search opens both). Each
// card: the kernel's own title and description, the row id in mono, a badge for anything but plain "enabled", and an
// expand chevron for details with the member's switch (member-toggleable rows the platform keeps on only; the reason
// otherwise). Changes reach the personal instance at its next start or "立即重启".
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Empty, Input, Select, Switch, Tag, message } from 'antd';
import { useMemo, useState, type ReactNode } from 'react';
import { agentSettingsApi, agentSettingsKey, type AgentMode, type AgentSettings, type BuiltinRow } from '../api/agent-settings.ts';
import { ApiError } from '../api/client.ts';
import { IconChevronDown, IconSearch } from '../components/icons.tsx';
import { RestartControl } from '../plugins/common.tsx';

type State = BuiltinRow['state'];
const BADGE: Partial<Record<State, { text: string; color?: string }>> = {
  'platform-disabled': { text: '平台已停用' },
  'member-disabled': { text: '已停用' },
  'preset-disabled': { text: '预设未包含' },
  conditional: { text: '条件启用', color: 'blue' },
};
const STATE_TEXT: Record<State, string> = {
  enabled: '已启用',
  conditional: '已启用（由内核按运行环境决定是否加载）',
  'platform-disabled': '平台已停用',
  'member-disabled': '已由你停用',
  'preset-disabled': '当前预设不包含此插件',
};
const LOCK_TEXT: Record<NonNullable<BuiltinRow['lockedReason']>, string> = {
  platform: '平台在个人实例中停用了这个插件（例如联网与外部服务），不能在这里开启。',
  'local-tools-off': '本空间关闭了"本地工具"，命令与文件工具由空间负责人统一停用，不能在这里开启。',
  fixed: '这是平台固定的组成部分（说明、模型、权限、审批、沙箱等），不能停用。',
};

/** The row state under a viewed mode: the member's own state, with the viewed mode's rows switched off instead of the default's. */
export function stateUnder(row: BuiltinRow, mode: AgentMode | undefined): State {
  const base: State = row.state === 'preset-disabled' ? 'enabled' : row.state;
  if (mode !== undefined && row.toggleable && (base === 'enabled' || base === 'conditional') && mode.disabledRows.includes(row.id)) return 'preset-disabled';
  return base;
}

const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));

function Card({ row, state, open, onToggleOpen, onSwitch, busy }: { row: BuiltinRow; state: State; open: boolean; onToggleOpen(): void; onSwitch(enabled: boolean): void; busy: boolean }) {
  const badge = BADGE[state];
  return (
    <div className={`gl-builtin-card${open ? ' is-open' : ''}`} data-testid="builtin-card" data-row={row.id} data-state={state}>
      <button type="button" className="gl-builtin-head" onClick={onToggleOpen} aria-expanded={open} aria-label={`${row.title}（${row.id}）`}>
        <span className="gl-builtin-title">{row.title}</span>
        {badge ? (
          <Tag className="gl-builtin-badge" color={badge.color} bordered={false} data-testid="builtin-badge">
            {badge.text}
          </Tag>
        ) : null}
        <IconChevronDown className="gl-builtin-chevron" />
      </button>
      {row.description ? <div className={`gl-builtin-desc${open ? '' : ' is-clamped'}`}>{row.description}</div> : null}
      {row.title !== row.id ? (
        <span className="gl-mono gl-builtin-id" title={row.id}>
          {row.id}
        </span>
      ) : null}
      {open ? (
        <div className="gl-builtin-detail" data-testid="builtin-detail">
          <div className="gl-meta">
            条目 id：<span className="gl-mono">{row.id}</span>
          </div>
          <div className="gl-meta">状态：{STATE_TEXT[state]}</div>
          {row.toggleable ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
              <Switch size="small" checked={row.state !== 'member-disabled'} loading={busy} onChange={onSwitch} aria-label={`启用 ${row.title}`} data-testid="builtin-switch" />
              <span className="gl-meta">{row.state === 'member-disabled' ? '已停用（重启后生效）' : '启用'}</span>
            </div>
          ) : (
            <div className="gl-meta" style={{ marginTop: 6 }} data-testid="builtin-locked">
              {LOCK_TEXT[row.lockedReason ?? 'fixed']}
            </div>
          )}
          {row.toggleable && state === 'preset-disabled' && row.state !== 'member-disabled' ? <div className="gl-meta">所选预设不包含它；切回标准模式即恢复。</div> : null}
        </div>
      ) : null}
    </div>
  );
}

function Group({ title, hint, rows, view, extra, defaultOpen, forceOpen, onSwitch, busy }: { title: string; hint?: string; rows: BuiltinRow[]; view: AgentMode | undefined; extra?: ReactNode; defaultOpen: boolean; forceOpen: boolean; onSwitch(row: BuiltinRow, enabled: boolean): void; busy: string | undefined }) {
  const [open, setOpen] = useState(defaultOpen);
  const [expanded, setExpanded] = useState<string>();
  const shown = open || forceOpen;
  return (
    <section className="gl-builtin-group" data-testid={`builtin-group-${title}`}>
      <div className="gl-builtin-group-head">
        <button type="button" className="gl-link-button" onClick={() => setOpen(!open)} aria-expanded={shown}>
          <IconChevronDown style={{ transform: shown ? undefined : 'rotate(-90deg)', transition: 'transform .15s' }} /> <span style={{ fontWeight: 600 }}>{title}</span>
        </button>
        {extra}
      </div>
      {hint ? <div className="gl-meta" style={{ margin: '2px 0 10px 22px' }}>{hint}</div> : null}
      {shown ? (
        rows.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的插件" />
        ) : (
          <div className="gl-builtin-grid">
            {rows.map((r) => (
              <Card key={r.id} row={r} state={stateUnder(r, view)} open={expanded === r.id} onToggleOpen={() => setExpanded(expanded === r.id ? undefined : r.id)} onSwitch={(on) => onSwitch(r, on)} busy={busy === r.id} />
            ))}
          </div>
        )
      ) : null}
    </section>
  );
}

export function BuiltinPlugins({ spaceId }: { spaceId: string }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: agentSettingsKey(spaceId), queryFn: () => agentSettingsApi.get(spaceId), retry: false });
  const [search, setSearch] = useState('');
  const [viewMode, setViewMode] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [changed, setChanged] = useState(false);
  const data = q.data;
  const modes = (data?.modes ?? []).filter((m) => m.kind === 'composition');
  const viewed = modes.find((m) => m.id === (viewMode ?? data?.defaultPreset)) ?? modes.find((m) => m.id === 'standard');
  const needle = search.trim().toLowerCase();
  const match = useMemo(() => (r: BuiltinRow) => needle === '' || [r.title, r.description ?? '', r.id].some((t) => t.toLowerCase().includes(needle)), [needle]);
  const rows = data?.rows ?? [];
  const sessionRows = rows.filter((r) => r.session && match(r));
  const globalRows = rows.filter((r) => !r.session && match(r));
  const onSwitch = async (row: BuiltinRow, enabled: boolean) => {
    setBusy(row.id);
    try {
      const next = await agentSettingsApi.setRow(spaceId, row.id, enabled);
      qc.setQueryData<AgentSettings>(agentSettingsKey(spaceId), next);
      setChanged(true);
      void message.success(enabled ? `已启用「${row.title}」，重启后生效` : `已停用「${row.title}」，重启后生效`);
    } catch (e) {
      void message.error(errText(e));
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <div data-testid="settings-builtin">
      <div className="gl-settings-title">内置插件</div>
      <div className="gl-meta" style={{ marginBottom: 12 }}>
        查看内置部署的插件列表
      </div>
      <Input className="gl-builtin-search" prefix={<IconSearch />} placeholder="搜索插件" allowClear value={search} onChange={(e) => setSearch(e.target.value)} data-testid="builtin-search" />
      {q.isError ? <Alert type="error" showIcon style={{ marginTop: 12 }} title={errText(q.error)} /> : null}
      {data !== undefined && data.policy === null ? <Empty style={{ marginTop: 24 }} image={Empty.PRESENTED_IMAGE_SIMPLE} description="本空间的内核没有个人实例组合，没有可显示的内置插件" /> : null}
      {data !== undefined && data.policy !== null ? (
        <>
          {changed ? (
            <Alert
              style={{ marginTop: 12 }}
              type="info"
              showIcon
              data-testid="builtin-restart-hint"
              title="改动在下次新建会话或立即重启个人实例后生效"
              action={<RestartControl spaceId={spaceId} compact />}
            />
          ) : null}
          <Group
            title="会话插件"
            hint="由 Agent 预设按会话组成"
            rows={sessionRows}
            view={viewed}
            defaultOpen
            forceOpen={needle !== ''}
            onSwitch={(r, on) => void onSwitch(r, on)}
            busy={busy}
            extra={
              <Select
                size="middle"
                variant="filled"
                style={{ minWidth: 168 }}
                value={viewed?.id}
                onChange={setViewMode}
                aria-label="查看预设"
                data-testid="builtin-mode-select"
                options={modes.map((m) => ({ value: m.id, label: m.id === data.defaultPreset ? `${m.title}（默认）` : m.title }))}
              />
            }
          />
          <Group title="全局插件" hint="宿主与运行时插件，所有会话共用" rows={globalRows} view={undefined} defaultOpen={false} forceOpen={needle !== ''} onSwitch={(r, on) => void onSwitch(r, on)} busy={busy} />
        </>
      ) : null}
    </div>
  );
}
