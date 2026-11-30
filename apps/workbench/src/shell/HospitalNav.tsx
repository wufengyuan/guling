// Spec 057 P0 part 2 (H-02): 「医院版导航」 — the sidebar items in the prototype's order: 新建任务, 我的患者, 重点关注, 定时任务,
// 资料库, 更多 (智能体空间 / AI-MDT / 移动驾驶舱, then the DSH-style items: 插件, Agent 工厂, 管理), the spaces section
// (the sidebar's own) and 任务历史. Only shown when the tenant turned it on (控制台 › 租户设置).
import { Dropdown } from 'antd';
import type { ReactNode } from 'react';
import { IconApps, IconClock, IconConsole, IconFactory, IconPlugin, IconPlusCircle } from '../components/icons.tsx';
import { zh } from '../i18n/zh.ts';
import type { HospitalPage } from '../nav/route.ts';
import { IconHistory, IconLibrary, IconPatients, IconStar } from './hospital-icons.tsx';

export type HospitalActive = HospitalPage | 'automation' | 'plugins' | 'factory' | 'console' | undefined;

function Item({ icon, label, active, onClick, testId }: { icon: ReactNode; label: string; active: boolean; onClick(): void; testId: string }) {
  return (
    <button type="button" className={`gl-nav${active ? ' is-active' : ''}`} onClick={onClick} data-testid={testId} aria-current={active ? 'page' : undefined}>
      {icon}
      <span>{label}</span>
    </button>
  );
}

export interface HospitalNavProps {
  active: HospitalActive;
  canFactory: boolean;
  canConsole: boolean;
  onNewSession(): void;
  onPage(page: HospitalPage): void;
  onAutomation(): void;
  onPlugins(): void;
  onFactory(): void;
  onConsole(): void;
  onRequestAccess(): void;
}

/** The nav items above the spaces section. */
export function HospitalNav(p: HospitalNavProps) {
  const more = [
    { key: 'agents', label: <span data-testid="more-agents">智能体空间</span>, onClick: () => p.onPage('agents') },
    { key: 'mdt', label: <span data-testid="more-mdt">AI-MDT 会诊</span>, onClick: () => p.onPage('mdt') },
    { key: 'cockpit', label: <span data-testid="more-cockpit">移动驾驶舱</span>, onClick: () => p.onPage('cockpit') },
    { type: 'divider' as const },
    { key: 'plugins', label: <span data-testid="more-plugins">插件</span>, icon: <IconPlugin />, onClick: p.onPlugins },
    ...(p.canFactory ? [{ key: 'factory', label: 'Agent 工厂', icon: <IconFactory />, onClick: p.onFactory }] : []),
    ...(p.canConsole ? [{ key: 'console', label: <span data-testid="more-console">管理</span>, icon: <IconConsole />, onClick: p.onConsole }] : []),
    { type: 'divider' as const },
    { key: 'grant', label: zh.grant.request, onClick: p.onRequestAccess },
  ];
  return (
    <div data-testid="hospital-nav">
      <button type="button" className="gl-new" onClick={p.onNewSession} data-testid="nav-new-session">
        <IconPlusCircle size={16} /> 新建任务
        <kbd>⌥N</kbd>
      </button>
      <Item icon={<IconPatients />} label="我的患者" active={p.active === 'patients'} onClick={() => p.onPage('patients')} testId="nav-patients" />
      <Item icon={<IconStar />} label="重点关注" active={p.active === 'bookmarks'} onClick={() => p.onPage('bookmarks')} testId="nav-bookmarks" />
      <Item icon={<IconClock />} label="定时任务" active={p.active === 'automation'} onClick={p.onAutomation} testId="nav-automation" />
      <Item icon={<IconLibrary />} label="资料库" active={p.active === 'library'} onClick={() => p.onPage('library')} testId="nav-library" />
      <Dropdown trigger={['click']} placement="bottomLeft" menu={{ items: more }}>
        <span>
          <Item icon={<IconApps />} label="更多" active={p.active === 'agents' || p.active === 'mdt' || p.active === 'cockpit' || p.active === 'plugins' || p.active === 'factory'} onClick={() => undefined} testId="nav-more" />
        </span>
      </Dropdown>
    </div>
  );
}

/** 任务历史, under the spaces section. */
export function HospitalHistoryItem({ active, onClick }: { active: boolean; onClick(): void }) {
  return <Item icon={<IconHistory />} label="任务历史" active={active} onClick={onClick} testId="nav-history" />;
}
