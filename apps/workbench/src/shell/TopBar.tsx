// Spec 057 P0 part 2 (H-01): the hospital top bar — campus (the tenant's name until campuses come from the org tree),
// the search entry (Ctrl K), the notification bell (the to-dos the workbench already has) and the doctor's identity
// (name · department · title; the profile fields are optional until the org structure adds them).
import { Badge, Dropdown, Tooltip } from 'antd';
import type { Me } from '../api/client.ts';
import { IconChevronDown, IconSearch } from '../components/icons.tsx';
import { IconBell, IconBuilding } from './hospital-icons.tsx';

/** The campuses the org tree offers, when the member profile carries them (spec 057 org structure); otherwise none. */
function campusesOf(me: Me): { id: string; name: string }[] {
  const raw = (me as { campuses?: unknown }).campuses;
  return Array.isArray(raw) ? raw.filter((c): c is { id: string; name: string } => typeof c?.id === 'string' && typeof c?.name === 'string') : [];
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

/**
 * The member's department and title (spec 057 D1: `me.orgUnit` and `member.title`, added by the org structure work);
 * absent fields are left out.
 */
export function memberIdentity(me: Pick<Me, 'member'>): { name: string; department?: string; title?: string } {
  const m = me.member as Me['member'] & { title?: unknown; department?: unknown };
  const unit = (me as { orgUnit?: { name?: unknown } | null }).orgUnit;
  const department = text(unit?.name) ?? text(m.department);
  const title = text(m.title);
  return { name: m.displayName, ...(department === undefined ? {} : { department }), ...(title === undefined ? {} : { title }) };
}

export function TopBar(p: { me: Me; notifications: number; onSearch(): void; onNotifications(): void }) {
  const tenantName = p.me.tenant?.name ?? '';
  const campuses = campusesOf(p.me);
  const id = memberIdentity(p.me);
  const campusLabel = campuses[0]?.name === undefined ? tenantName : `${tenantName} / ${campuses[0].name}`;
  return (
    <header className="gl-topbar" data-testid="top-bar">
      <Dropdown
        trigger={['click']}
        menu={{
          items: campuses.length > 0
            ? campuses.map((c) => ({ key: c.id, label: c.name }))
            : [{ key: 'none', disabled: true, label: <span data-testid="campus-pending">院区将来自组织架构（待管理员配置）</span> }],
        }}
      >
        <button type="button" className="gl-topbar-campus" data-testid="campus-switch" aria-label="切换院区">
          <IconBuilding />
          <span>{campusLabel}</span>
          <IconChevronDown size={14} />
        </button>
      </Dropdown>
      <button type="button" className="gl-topbar-search" onClick={p.onSearch} data-testid="top-search">
        <IconSearch size={15} />
        <span>搜索患者、任务、插件</span>
        <kbd>Ctrl K</kbd>
      </button>
      <span style={{ flex: 1 }} />
      <Tooltip title={p.notifications > 0 ? `${p.notifications} 项待办` : '没有待办'}>
        <Badge count={p.notifications} size="small" color="var(--cinnabar)" offset={[-4, 4]}>
          <button type="button" className="gl-icon-btn" aria-label="消息与待办" onClick={p.onNotifications} data-testid="top-bell">
            <IconBell size={18} />
          </button>
        </Badge>
      </Tooltip>
      <span className="gl-topbar-id" data-testid="top-identity">
        <span className="gl-avatar">{[...id.name][0] ?? '·'}</span>
        <span className="gl-topbar-name">{id.name}</span>
        {id.department === undefined ? null : <span className="gl-topbar-sub">{id.department}</span>}
        {id.title === undefined ? null : <span className="gl-topbar-sub">{id.title}</span>}
      </span>
    </header>
  );
}
