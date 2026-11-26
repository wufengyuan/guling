// Spec 042 2026-11-23 (DSH reference screenshots): the right panel — tabs with "+", a wide view and close. "+" opens the
// "开始" page: 工作区文件, one tile per installed plugin (a plugin with an app opens its live panel, spec 051; any other
// plugin opens a compact tab: description and skills), and 更多工具 (the plugin market). Guling's own tabs
// (待办, 证据, 技能, 文件, 草稿) live here too.
import { Button, Empty, Tag } from 'antd';
import type { ReactNode } from 'react';
import type { MyPlugin } from '../api/market.ts';
import { tileIcon, type AppTile } from '../plugin-apps/usePluginApps.tsx';
import { IconApps, IconClose, IconCompass, IconExpand, IconFolder, IconPlugin, IconPlus } from '../components/icons.tsx';
import { zh } from '../i18n/zh.ts';

/** Spec 053: a plugin on its way (an authoring trial being packed, scanned or loaded), or the reason it failed. */
export interface PendingTile {
  key: string;
  title: string;
  status: string;
  failed: boolean;
}

export interface PanelTab {
  key: string;
  label: ReactNode;
  closable?: boolean;
  content: ReactNode;
}

export function RightPanel(props: { tabs: PanelTab[]; active: string; onActive(key: string): void; onCloseTab(key: string): void; onAdd(): void; wide: boolean; onWide(): void; onClose(): void; width?: number; maxWidth?: string; actions?: ReactNode }) {
  const current = props.tabs.find((t) => t.key === props.active) ?? props.tabs[0];
  return (
    <aside
      className={`gl-right${props.wide ? ' is-wide' : ''}`}
      data-testid="right-panel"
      aria-label={zh.shell.rightPanel}
      // 2026-11-26: the splitter's width (the wide view overrides it), never so wide the conversation disappears.
      style={{ ...(props.width !== undefined && !props.wide ? { width: props.width } : {}), ...(props.maxWidth === undefined ? {} : { maxWidth: props.maxWidth }) }}
    >
      <div className="gl-right-tabs" role="tablist">
        {props.tabs.map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={t.key === current?.key} className={`gl-right-tab${t.key === current?.key ? ' is-active' : ''}`} onClick={() => props.onActive(t.key)}>
            {t.label}
            {t.closable ? (
              <span
                className="gl-tab-close"
                role="button"
                tabIndex={-1}
                aria-label={`关闭 ${typeof t.label === 'string' ? t.label : ''}`}
                onClick={(e) => (e.stopPropagation(), props.onCloseTab(t.key))}
              >
                <IconClose size={12} />
              </span>
            ) : null}
          </button>
        ))}
        <button type="button" className="gl-icon-btn" aria-label={zh.shell.openTab} title={zh.shell.openTab} onClick={props.onAdd} data-testid="right-add">
          <IconPlus size={16} />
        </button>
        <span style={{ flex: 1 }} />
        {props.actions}
        <button type="button" className="gl-icon-btn" aria-label={props.wide ? zh.shell.narrow : zh.shell.wide} title={props.wide ? zh.shell.narrow : zh.shell.wide} onClick={props.onWide}>
          <IconExpand size={15} />
        </button>
        <button type="button" className="gl-icon-btn" aria-label={zh.shell.closePanel} title={zh.shell.closePanel} onClick={props.onClose}>
          <IconClose size={15} />
        </button>
      </div>
      <div className="gl-right-body" role="tabpanel">
        {current?.content}
      </div>
    </aside>
  );
}

/** The "开始" page: one tile per tool (DSH). */
export function StartPage(props: {
  plugins: readonly MyPlugin[];
  onFiles(): void;
  onPlugin(p: MyPlugin): void;
  onMore(): void;
  /** Spec 051: guide entries of the plugins' own browser modules (DSH plugin apps), and their hidden probe frames. */
  appTiles?: readonly AppTile[];
  onAppTile?(t: AppTile): void;
  appIds?: ReadonlySet<string>;
  appFailures?: readonly { appId: string; title: string; message: string }[];
  probes?: ReactNode;
  pendingTiles?: readonly PendingTile[];
}) {
  const appIds = props.appIds ?? new Set<string>();
  return (
    <div data-testid="start-page">
      <div style={{ display: 'grid', placeItems: 'center', margin: '8px 0 16px', color: '#c3c9d4' }}>
        <IconCompass size={44} />
      </div>
      <div className="gl-tiles">
        <button type="button" className="gl-tile" onClick={props.onFiles} data-testid="tile-files">
          <IconFolder size={20} /> {zh.shell.workspaceFiles}
        </button>
        {(props.appTiles ?? []).map((t) => (
          <button key={t.key} type="button" className="gl-tile" onClick={() => props.onAppTile?.(t)} data-testid="tile-plugin-app" data-app={t.appId} title={t.description}>
            {tileIcon(t.iconSvg) !== undefined ? <img src={tileIcon(t.iconSvg)} alt="" width={20} height={20} /> : <IconPlugin size={20} />} {t.title}
            <span className="gl-meta" style={{ marginLeft: 'auto', fontSize: 11 }}>插件</span>
          </button>
        ))}
        {(props.pendingTiles ?? []).map((t) => (
          <button key={`pending:${t.key}`} type="button" className={`gl-tile is-pending${t.failed ? ' is-failed' : ''}`} disabled data-testid="tile-plugin-pending" title={t.status}>
            <IconPlugin size={20} /> {t.title}
            <span className="gl-meta" style={{ marginLeft: 'auto', fontSize: 11, maxWidth: '60%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: t.failed ? 'var(--cinnabar)' : undefined }}>{t.status}</span>
          </button>
        ))}
        {props.plugins.filter((p) => !appIds.has(p.packageName)).map((p) => (
          <button key={p.installId} type="button" className="gl-tile" onClick={() => props.onPlugin(p)} data-testid="tile-plugin">
            <IconPlugin size={20} /> {p.title ?? p.packageName}
          </button>
        ))}
        <button type="button" className="gl-tile" onClick={props.onMore} data-testid="tile-more">
          <IconApps size={20} /> {zh.shell.moreTools}
        </button>
      </div>
      {(props.appFailures ?? []).map((f) => (
        <div key={f.appId} className="gl-meta" data-testid="plugin-app-failure" style={{ marginTop: 8 }}>
          {f.title}：界面未能加载（{f.message}）
        </div>
      ))}
      {props.probes}
    </div>
  );
}

/** A plugin without an app opened in a tab: what it brings (description and skills). */
export function PluginTab({ plugin, onOpenSkill, onDetail }: { plugin: MyPlugin; onOpenSkill?: (name: string) => void; onDetail(): void }) {
  const skills = plugin.skills ?? [];
  return (
    <div data-testid="plugin-tab">
      <div style={{ fontSize: 18, fontWeight: 600 }}>{plugin.title ?? plugin.packageName}</div>
      {plugin.description ? <div className="gl-meta" style={{ margin: '4px 0 8px' }}>{plugin.description}</div> : null}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
        <Tag>{plugin.version}</Tag>
        <Tag>{zh.wb.plugins.scope[plugin.scope]}</Tag>
        {(plugin.dataServers ?? []).length > 0 ? <Tag color="cyan">{zh.wb.plugins.dataPlugin}</Tag> : null}
        {plugin.status === 'pending-restart' ? <Tag color="gold">{zh.wb.plugins.status['pending-restart']}</Tag> : null}
      </div>
      <div style={{ fontWeight: 600, margin: '12px 0 6px' }}>{zh.shell.pluginSkills}</div>
      {skills.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={zh.shell.pluginNoSkills} />
      ) : (
        skills.map((s) => (
          <div key={s}>
            <button type="button" className="gl-link-button gl-mono" onClick={() => onOpenSkill?.(s)} disabled={onOpenSkill === undefined}>
              /{s}
            </button>
          </div>
        ))
      )}
      <Button style={{ marginTop: 12 }} onClick={onDetail}>
        {zh.shell.pluginDetail}
      </Button>
    </div>
  );
}
