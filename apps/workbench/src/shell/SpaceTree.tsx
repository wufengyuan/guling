// Spec 057 P0: the sidebar's spaces, grouped by kind (机构 › 科室 › 团队, then the unclassified ones) with each space's
// parent shown when it is one of the member's spaces, and 「新建空间」 for members when the tenant allows team spaces.
// A tenant without classified spaces keeps the flat DSH-style list. Display only: the server decides who may enter or
// create what.
import { useQueryClient } from '@tanstack/react-query';
import { Alert, Form, Input, Modal, Select, Tooltip } from 'antd';
import { useState } from 'react';
import { ApiError, type Me, type Session } from '../api/client.ts';
import { organization, SPACE_KIND_TEXT, type SpaceKind } from '../api/organization.ts';
import { SessionList } from '../components/SessionList.tsx';
import { IconFolder, IconPlus } from '../components/icons.tsx';
import { formatUntil } from '../components/time.ts';
import { zh } from '../i18n/zh.ts';

type MySpace = Me['spaces'][number];
const ORDER: SpaceKind[] = ['institution', 'department', 'team', 'general'];
const kindOf = (s: MySpace): SpaceKind => (s.kind ?? 'general') as SpaceKind;

export interface SpaceTreeProps {
  me: Me;
  spaceId: string | undefined;
  sessions: Session[];
  selectedSessionId: string | undefined;
  now: number;
  filter: string | undefined;
  onSpace(id: string): void;
  onSession(id: string): void;
  onCloseSession(id: string): void;
  /** Spec 057 P0-3: opens the space's collaboration view (activities and group chat); the item shows when given. */
  onSpaceHome?: (id: string) => void;
  /** The space whose collaboration view is open (highlighted). */
  spaceHomeId?: string;
}

/** Groups in display order; empty groups are left out. Pure (tested). */
export function groupSpaces(spaces: readonly MySpace[]): { kind: SpaceKind; spaces: MySpace[] }[] {
  return ORDER.map((kind) => ({ kind, spaces: spaces.filter((s) => kindOf(s) === kind) })).filter((g) => g.spaces.length > 0);
}

function NewTeamSpace({ me, open, onClose, onCreated }: { me: Me; open: boolean; onClose(): void; onCreated(id: string): void }) {
  const qc = useQueryClient();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  // Parents: the member's own institution and department spaces (regular membership is checked by the server).
  const parents = me.spaces.filter((s) => (kindOf(s) === 'institution' || kindOf(s) === 'department') && s.grantExpiresAt === null);
  const submit = async (v: { name: string; parentId?: string }) => {
    setBusy(true);
    setError(undefined);
    try {
      const created = await organization.createTeamSpace({ name: v.name.trim(), parentId: v.parentId ?? null });
      await qc.invalidateQueries({ queryKey: ['me'] });
      onCreated(created.id);
      onClose();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} title="新建团队空间" okText="创建" cancelText="取消" onCancel={onClose} okButtonProps={{ htmlType: 'submit', form: 'new-team-space', loading: busy }} destroyOnHidden>
      <p className="gl-meta">您将成为该空间的负责人，可邀请同事加入。团队空间的数据范围固定为「本人负责」，不能接入数据插件或连接器工具。名称请勿填写患者信息。</p>
      {error ? <Alert type="error" showIcon title={error} style={{ marginBottom: 12 }} data-testid="new-team-space-error" /> : null}
      <Form id="new-team-space" layout="vertical" onFinish={(v) => void submit(v as { name: string; parentId?: string })}>
        <Form.Item label="名称" name="name" rules={[{ required: true, whitespace: true, message: '请输入空间名称' }, { max: 100, message: '至多 100 个字符' }]}>
          <Input placeholder="如：心衰随访小组" aria-label="团队空间名称" />
        </Form.Item>
        <Form.Item label="上级空间（可选）" name="parentId">
          <Select allowClear placeholder="不设上级" aria-label="上级空间" options={parents.map((s) => ({ value: s.id, label: `${s.name}（${SPACE_KIND_TEXT[kindOf(s)]}）` }))} />
        </Form.Item>
      </Form>
    </Modal>
  );
}

export function SpaceTree(p: SpaceTreeProps) {
  const [creating, setCreating] = useState(false);
  const names = new Map(p.me.spaces.map((s) => [s.id, s.name]));
  const groups = groupSpaces(p.me.spaces);
  // Only general spaces (a tenant that has not classified any): the flat list as before.
  const flat = groups.length === 1 && groups[0]!.kind === 'general';
  const folder = (sp: MySpace) => {
    const open = sp.id === p.spaceId;
    const parent = sp.parentId ? names.get(sp.parentId) : undefined;
    return (
      <div key={sp.id} data-testid="space-folder" data-space-kind={kindOf(sp)}>
        <button type="button" className="gl-folder" onClick={() => !open && p.onSpace(sp.id)} aria-expanded={open} title={parent ? `${sp.name}（上级：${parent}）` : undefined}>
          <IconFolder />
          <span className="gl-folder-name">
            {sp.name}
            {parent ? <span className="gl-folder-parent"> · {parent}</span> : null}
          </span>
          {sp.grantExpiresAt ? (
            <Tooltip title={zh.grant.temporary(formatUntil(sp.grantExpiresAt, p.now))}>
              <span className="gl-chip" style={{ color: '#ad6800', background: '#fff7e6' }}>
                {zh.shell.temporary}
              </span>
            </Tooltip>
          ) : null}
        </button>
        {open && p.onSpaceHome !== undefined ? (
          <button type="button" className={`gl-nav gl-space-home${p.spaceHomeId === sp.id ? ' is-active' : ''}`} onClick={() => p.onSpaceHome!(sp.id)} data-testid="space-home" aria-current={p.spaceHomeId === sp.id ? 'page' : undefined}>
            <span>活动与群聊</span>
          </button>
        ) : null}
        {open ? <SessionList sessions={p.sessions} spaceId={sp.id} selectedId={p.selectedSessionId} onSelect={p.onSession} onClose={p.onCloseSession} defaultPurpose={sp.defaultPurpose} {...(p.filter === undefined ? {} : { filter: p.filter })} /> : null}
      </div>
    );
  };
  return (
    <>
      {flat
        ? groups[0]!.spaces.map(folder)
        : groups.map((g) => (
            <div key={g.kind} data-testid={`space-group-${g.kind}`}>
              <div className="gl-space-group">{SPACE_KIND_TEXT[g.kind]}</div>
              {g.spaces.map(folder)}
            </div>
          ))}
      {p.me.teamSpacesAllowed === true ? (
        <button type="button" className="gl-folder gl-folder-new" onClick={() => setCreating(true)} data-testid="new-team-space">
          <IconPlus />
          <span className="gl-folder-name">新建空间</span>
        </button>
      ) : null}
      <NewTeamSpace me={p.me} open={creating} onClose={() => setCreating(false)} onCreated={p.onSpace} />
    </>
  );
}
