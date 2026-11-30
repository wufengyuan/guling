// Spec 042 2026-11-23 (DSH reference screenshots): the left sidebar — logo and collapse toggle, "新会话", nav items with
// outline icons (插件, 自动化任务, 产物 (spec 056 P1), Agent 工厂 and 管理 for those with access, 更多), the "工作区" section where each space is a folder
// holding its sessions, and the member at the bottom (settings and the account menu).
import { Dropdown, Input, Tooltip } from 'antd';
import { useState, type ReactNode } from 'react';
import type { Me, Session } from '../api/client.ts';
import { ArtifactsPanel } from '../artifacts/ArtifactsPanel.tsx';
import { IconApps, IconClock, IconConsole, IconFactory, IconFile, IconLogo, IconPlugin, IconPlusCircle, IconSearch, IconSettings, IconSidebar } from '../components/icons.tsx';
import { zh } from '../i18n/zh.ts';
import { SpaceTree } from './SpaceTree.tsx';

const S = zh.shell;

export interface SidebarProps {
  me: Me;
  spaceId: string | undefined;
  sessions: Session[];
  selectedSessionId: string | undefined;
  active: 'chat' | 'plugins' | 'automation' | 'factory' | 'console' | 'settings';
  now: number;
  canFactory: boolean;
  canConsole: boolean;
  collapsed: boolean;
  onCollapse(): void;
  onNewSession(): void;
  onPlugins(): void;
  onAutomation(): void;
  onDiscover(): void;
  onCreatePlugin?: () => void;
  createPluginDisabledReason?: string;
  onFactory(): void;
  onConsole(): void;
  onSettings(): void;
  onRequestAccess(): void;
  onLogout(): void;
  onSpace(id: string): void;
  onSession(id: string): void;
  onCloseSession(id: string): void;
  /** Spec 057: the 「医院版导航」 items, shown instead of the DSH-style items above the spaces section. */
  hospitalNav?: ReactNode;
  /** Spec 057: an item under the spaces section (任务历史) and the section's label (空间). */
  afterSpaces?: ReactNode;
  spacesLabel?: string;
  /** Spec 057 P0-3: the space's collaboration view (passed to the space tree). */
  onSpaceHome?: (id: string) => void;
  spaceHomeId?: string;
}

function NavItem({ icon, label, active, onClick, testId, extra }: { icon: ReactNode; label: string; active?: boolean; onClick(): void; testId?: string; extra?: ReactNode }) {
  return (
    <button type="button" className={`gl-nav${active ? ' is-active' : ''}`} onClick={onClick} data-testid={testId} aria-current={active ? 'page' : undefined}>
      {icon}
      <span>{label}</span>
      {extra}
    </button>
  );
}

export function Sidebar(p: SidebarProps) {
  const [search, setSearch] = useState<string>();
  // Spec 056 P1: the 产物 panel (published artifacts the member may read, and their own).
  const [artifacts, setArtifacts] = useState(false);
  if (p.collapsed) {
    return (
      <nav className="gl-side is-collapsed" data-testid="left-nav">
        <button type="button" className="gl-icon-btn" aria-label={S.expand} title={S.expand} onClick={p.onCollapse}>
          <IconSidebar size={18} />
        </button>
        <Tooltip title={S.newSession} placement="right">
          <button type="button" className="gl-icon-btn" aria-label={S.newSession} onClick={p.onNewSession} data-testid="nav-new-session" style={{ marginTop: 12 }}>
            <IconPlusCircle size={18} />
          </button>
        </Tooltip>
        <Tooltip title={zh.wb.nav.plugins} placement="right">
          <button type="button" className="gl-icon-btn" aria-label={zh.wb.nav.plugins} onClick={p.onPlugins} data-testid="nav-plugins" style={{ marginTop: 8 }}>
            <IconPlugin size={18} />
          </button>
        </Tooltip>
        <span style={{ flex: 1 }} />
        <button type="button" className="gl-icon-btn" aria-label={S.settings} onClick={p.onSettings} data-testid="nav-settings">
          <IconSettings size={18} />
        </button>
      </nav>
    );
  }
  const moreItems = [
    { key: 'discover', label: <span data-testid="more-discover">{S.browsePlugins}</span>, icon: <IconPlugin />, onClick: p.onDiscover },
    {
      key: 'create',
      label: (
        <Tooltip title={p.createPluginDisabledReason}>
          <span data-testid="more-create-plugin">+ {S.createPlugin}</span>
        </Tooltip>
      ),
      disabled: p.onCreatePlugin === undefined || p.createPluginDisabledReason !== undefined,
      onClick: () => p.onCreatePlugin?.(),
    },
    { type: 'divider' as const },
    { key: 'grant', label: zh.grant.request, onClick: p.onRequestAccess },
  ];
  return (
    <nav className="gl-side" data-testid="left-nav">
      <div className="gl-side-top">
        <span className="gl-brand">
          <IconLogo />
          {zh.product}
          <small>{zh.productSub}</small>
        </span>
        <button type="button" className="gl-icon-btn" aria-label={S.collapse} title={S.collapse} onClick={p.onCollapse}>
          <IconSidebar size={18} />
        </button>
      </div>
      {p.hospitalNav ?? (<>
      <button type="button" className="gl-new" onClick={p.onNewSession} data-testid="nav-new-session">
        <IconPlusCircle size={16} /> {S.newSession}
        <kbd>{S.newSessionKey}</kbd>
      </button>
      <NavItem icon={<IconPlugin />} label={zh.wb.nav.plugins} active={p.active === 'plugins'} onClick={p.onPlugins} testId="nav-plugins" />
      <NavItem icon={<IconClock />} label="自动化任务" active={p.active === 'automation'} onClick={p.onAutomation} testId="nav-automation" />
      <NavItem icon={<IconFile />} label="产物" active={artifacts} onClick={() => setArtifacts(true)} testId="nav-artifacts" />
      <ArtifactsPanel open={artifacts} onClose={() => setArtifacts(false)} />
      {p.canFactory ? <NavItem icon={<IconFactory />} label={S.factory} active={p.active === 'factory'} onClick={p.onFactory} testId="nav-factory" /> : null}
      {p.canConsole ? <NavItem icon={<IconConsole />} label={S.console} active={p.active === 'console'} onClick={p.onConsole} testId="nav-console" /> : null}
      <Dropdown trigger={['click']} placement="bottomLeft" menu={{ items: moreItems }}>
        <span>
          <NavItem icon={<IconApps />} label={S.more} onClick={() => undefined} testId="nav-more" />
        </span>
      </Dropdown>
      </>)}
      <div className="gl-side-section">
        <span>{p.spacesLabel ?? S.workspaces}</span>
        <button type="button" className={`gl-icon-btn${search !== undefined ? ' is-on' : ''}`} aria-label={S.searchSessions} title={S.searchSessions} onClick={() => setSearch((v) => (v === undefined ? '' : undefined))}>
          <IconSearch size={15} />
        </button>
      </div>
      {search !== undefined ? <Input size="small" autoFocus allowClear placeholder={S.searchSessions} value={search} onChange={(e) => setSearch(e.target.value)} style={{ margin: '0 4px 6px', width: 'calc(100% - 8px)' }} aria-label={S.searchSessions} /> : null}
      <div className="gl-side-scroll">
        {/* Spec 057: grouped by kind (机构 / 科室 / 团队), 「新建空间」 when the tenant allows team spaces. */}
        <SpaceTree me={p.me} spaceId={p.spaceId} sessions={p.sessions} selectedSessionId={p.selectedSessionId} now={p.now} filter={search} onSpace={p.onSpace} onSession={p.onSession} onCloseSession={p.onCloseSession} {...(p.onSpaceHome === undefined ? {} : { onSpaceHome: p.onSpaceHome })} {...(p.spaceHomeId === undefined ? {} : { spaceHomeId: p.spaceHomeId })} />
      </div>
      {p.afterSpaces}
      <div className="gl-side-bottom">
        <Dropdown
          trigger={['click']}
          placement="topLeft"
          menu={{
            items: [
              { key: 'settings', label: S.settings, onClick: p.onSettings },
              { key: 'grant', label: zh.grant.request, onClick: p.onRequestAccess },
              { type: 'divider' },
              { key: 'logout', label: <span data-testid="logout">{zh.logout}</span>, onClick: p.onLogout },
            ],
          }}
        >
          <button type="button" className="gl-user" aria-label={S.userMenu} data-testid="user-menu">
            <span className="gl-avatar">{[...p.me.member.displayName][0] ?? '·'}</span>
            <span>{p.me.member.displayName}</span>
          </button>
        </Dropdown>
        <button type="button" className="gl-icon-btn" aria-label={S.settings} title={S.settings} onClick={p.onSettings} data-testid="nav-settings">
          <IconSettings size={18} />
        </button>
      </div>
    </nav>
  );
}
