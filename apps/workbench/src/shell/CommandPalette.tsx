// Spec 057 P0 part 2 (H-01): the top bar's search entry (Ctrl K / ⌘K). For now it finds the member's sessions, the
// space's installed plugins and the member's spaces; patient search comes later through the patient plugin.
import { Input, Modal } from 'antd';
import { useMemo, useState, type KeyboardEvent } from 'react';
import type { MySpace, Session } from '../api/client.ts';
import type { MyPlugin } from '../api/market.ts';
import { IconFolder, IconPlugin, IconSearch } from '../components/icons.tsx';
import { displayTitle } from '../text/sessionTitle.ts';
import { IconHistory } from './hospital-icons.tsx';

type Item = { key: string; group: string; label: string; sub?: string; icon: 'session' | 'plugin' | 'space'; run(): void };

const MAX_PER_GROUP = 8;
const ICONS = { session: <IconHistory />, plugin: <IconPlugin />, space: <IconFolder /> };

export function CommandPalette(p: {
  open: boolean;
  onClose(): void;
  sessions: Session[];
  plugins: MyPlugin[] | undefined;
  spaces: MySpace[];
  onSession(id: string): void;
  onPlugin(plugin: MyPlugin): void;
  onSpace(id: string): void;
}) {
  const [q, setQ] = useState('');
  const [cursor, setCursor] = useState(0);
  const items = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const hit = (...texts: (string | null | undefined)[]) => needle === '' || texts.some((t) => t?.toLowerCase().includes(needle));
    const spaceName = new Map(p.spaces.map((s) => [s.id, s.name]));
    const sessions: Item[] = p.sessions
      .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
      .filter((s) => hit(displayTitle(s.title)))
      .slice(0, MAX_PER_GROUP)
      .map((s) => ({ key: `s:${s.id}`, group: '任务', label: displayTitle(s.title), ...(spaceName.has(s.spaceId) ? { sub: spaceName.get(s.spaceId)! } : {}), icon: 'session', run: () => p.onSession(s.id) }));
    const plugins: Item[] = (p.plugins ?? [])
      .filter((x) => hit(x.title, x.packageName))
      .slice(0, MAX_PER_GROUP)
      .map((x) => ({ key: `p:${x.installId}`, group: '插件', label: x.title ?? x.packageName, icon: 'plugin', run: () => p.onPlugin(x) }));
    const spaces: Item[] = p.spaces
      .filter((s) => hit(s.name))
      .slice(0, MAX_PER_GROUP)
      .map((s) => ({ key: `sp:${s.id}`, group: '空间', label: s.name, icon: 'space', run: () => p.onSpace(s.id) }));
    return [...sessions, ...plugins, ...spaces];
  }, [q, p]);
  const at = Math.min(cursor, Math.max(items.length - 1, 0));
  const pick = (it: Item | undefined) => {
    if (it === undefined) return;
    p.onClose();
    it.run();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCursor(Math.min(at + 1, items.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor(Math.max(at - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pick(items[at]);
    }
  };
  let lastGroup = '';
  return (
    <Modal open={p.open} onCancel={p.onClose} footer={null} closable={false} width={560} destroyOnHidden afterOpenChange={(o) => (o ? undefined : (setQ(''), setCursor(0)))} styles={{ body: { padding: 0 } }} title={null}>
      <div className="gl-palette" data-testid="command-palette">
        <Input
          autoFocus
          variant="borderless"
          size="large"
          prefix={<IconSearch size={18} />}
          placeholder="搜索任务、插件、空间"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setCursor(0);
          }}
          onKeyDown={onKey}
          aria-label="搜索任务、插件、空间"
          data-testid="palette-input"
        />
        <div className="gl-palette-note" data-testid="palette-patient-note">
          患者搜索需接入患者插件
        </div>
        <div className="gl-palette-list" role="listbox" aria-label="搜索结果">
          {items.length === 0 ? <div className="gl-meta" style={{ padding: '12px 16px' }}>没有匹配的结果</div> : null}
          {items.map((it, i) => {
            const head = it.group !== lastGroup ? it.group : undefined;
            lastGroup = it.group;
            return (
              <div key={it.key}>
                {head === undefined ? null : <div className="gl-palette-group">{head}</div>}
                <button type="button" role="option" aria-selected={i === at} className={`gl-palette-item${i === at ? ' is-active' : ''}`} onMouseEnter={() => setCursor(i)} onClick={() => pick(it)} data-testid="palette-item">
                  {ICONS[it.icon]}
                  <span className="gl-palette-label">{it.label}</span>
                  {it.sub === undefined ? null : <span className="gl-meta">{it.sub}</span>}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}
