// Spec 051: the workbench side of a plugin frame. The plugin's browser module runs only inside this iframe
// (sandbox="allow-scripts": opaque origin, no Guling cookies or storage). The workbench answers exactly the protocol of
// ../plugin-frame/protocol.ts, only for messages from this iframe's own window; the app is bound to the element, not
// taken from messages. A frame that navigates away is torn down at once (its first load is the only one accepted).
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { pluginApps } from '../api/plugin-apps.ts';
import { FRAME_URL, parseFrameMessage, type DockEntry, type FrameView, type GuideTile, type PanelEntry, type ParentToFrame } from '../plugin-frame/protocol.ts';

export function toBase64(buf: ArrayBuffer | null): string {
  if (buf === null) return '';
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromBase64(b64: string): ArrayBuffer {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out.buffer;
}

/** Saves bytes a plugin handed over as a file: always as an opaque download, never rendered in Guling's origin. */
export function saveBytes(name: string, body: ArrayBuffer): void {
  const url = URL.createObjectURL(new Blob([body], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** File types never offered for saving (also as the last of several extensions). */
export const EXECUTABLE = /\.(exe|bat|cmd|com|lnk|hta|js|jse|vbs|vbe|wsf|ps1|msi|scr|pif|cpl|jar|app|dmg|pkg|sh|command)$/i;
/** Plugin documents load nothing from outside (also where the page has no CSP, e.g. the development server). */
const DOC_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`;

export const moduleQuery = (sessionId: string, appId: string) => ({ queryKey: ['plugin-app-module', sessionId, appId], queryFn: () => pluginApps.module(sessionId, appId), staleTime: Infinity, gcTime: 30 * 60_000, retry: false });

export function PluginAppFrame(props: {
  sessionId: string;
  appId: string;
  view: FrameView | null;
  title: string;
  hidden?: boolean;
  /** A composer decoration (`dock` view): sized by the frame's own `resize` reports, no failure banner. */
  compact?: boolean;
  onRegistered?: (r: { guide: GuideTile[]; panels: PanelEntry[]; docks?: DockEntry[]; settings?: PanelEntry[] }) => void;
  onOpenTab?: (kind: string, params?: unknown) => void;
  onFailed?: (message: string) => void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const loads = useRef(0);
  const [failed, setFailed] = useState<string>();
  const [navigated, setNavigated] = useState(false);
  const [unsupported, setUnsupported] = useState<string[]>([]);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [doc, setDoc] = useState<{ name: string; html: string; body: ArrayBuffer }>();
  // Security review M1: a file a plugin hands over is saved only after the member confirms it, one at a time, and only
  // from a frame the member sees (never from hidden probes or composer decorations).
  const [pendingSave, setPendingSave] = useState<{ name: string; body: ArrayBuffer }>();
  const qc = useQueryClient();
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const frame = ref.current;
      if (frame === null || ev.source !== frame.contentWindow || ev.origin !== 'null' || loads.current > 1) return;
      const m = parseFrameMessage(ev.data);
      if (m === undefined) return;
      const p = latest.current;
      const reply = (msg: ParentToFrame, transfer: Transferable[] = []) => frame.contentWindow?.postMessage(msg, '*', transfer);
      if (m.t === 'ready') {
        qc.fetchQuery(moduleQuery(p.sessionId, p.appId)).then(
          (mod) => reply({ t: 'init', appId: p.appId, source: mod.source, view: p.view }),
          (error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            setFailed(message);
            p.onFailed?.(message);
          },
        );
      } else if (m.t === 'registered') p.onRegistered?.({ guide: m.guide, panels: m.panels, ...(m.docks === undefined ? {} : { docks: m.docks }), ...(m.settings === undefined ? {} : { settings: m.settings }) });
      else if (m.t === 'resize') setSize({ w: m.w, h: m.h });
      else if (m.t === 'failed') {
        setFailed(m.message);
        p.onFailed?.(m.message);
      } else if (m.t === 'open-tab') p.onOpenTab?.(m.kind, m.params);
      else if (m.t === 'unsupported') setUnsupported((list) => (list.includes(m.api) || list.length >= 8 ? list : [...list, m.api]));
      else if ((m.t === 'download' || m.t === 'open-document') && !p.hidden && !p.compact) {
        // HTML / text is shown in a frame without scripts (sandbox=""), anything else is offered for saving.
        if (m.t === 'open-document' && (m.mime === 'text/html' || m.mime === 'text/plain')) {
          const decoded = new TextDecoder().decode(m.body);
          setDoc({ name: m.name, html: DOC_CSP + (m.mime === 'text/html' ? decoded : `<pre style="white-space:pre-wrap">${decoded.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!)}</pre>`), body: m.body });
        } else if (!EXECUTABLE.test(m.name)) setPendingSave((cur) => cur ?? { name: m.name, body: m.body });
      }
      else if (m.t === 'fetch') {
        pluginApps.fetch(p.sessionId, { app: p.appId, method: m.method, path: m.path, headers: m.headers, bodyBase64: toBase64(m.body) }).then(
          (r) => {
            const body = fromBase64(r.bodyBase64);
            reply({ t: 'fetch-result', id: m.id, ok: true, status: r.status, headers: r.headers, body }, [body]);
          },
          (error: unknown) => reply({ t: 'fetch-result', id: m.id, ok: false, error: error instanceof Error ? error.message : String(error) }),
        );
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [qc]);

  if (navigated) return props.compact ? null : <div className="gl-placeholder" data-testid="plugin-app-navigated">插件界面试图离开古灵页面，已停止运行。</div>;
  if (props.compact) {
    return (
      <iframe
        ref={ref}
        title={props.title}
        src={FRAME_URL}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        data-app={props.appId}
        data-testid="plugin-app-dock"
        style={{ border: 0, width: size.w, height: size.h, background: 'transparent', display: failed === undefined ? 'block' : 'none' }}
        onLoad={() => {
          loads.current += 1;
          if (loads.current > 1) setNavigated(true);
        }}
      />
    );
  }
  return (
    <div className="gl-plugin-app" style={props.hidden ? { display: 'none' } : { height: '100%', display: 'flex', flexDirection: 'column' }} data-testid={props.hidden ? 'plugin-app-probe' : 'plugin-app'}>
      {failed !== undefined && !props.hidden ? <div className="gl-placeholder" data-testid="plugin-app-failed">插件界面加载失败：{failed}</div> : null}
      {unsupported.length > 0 && !props.hidden ? (
        <div className="gl-placeholder" role="status" data-testid="plugin-app-unsupported">
          此插件使用了古灵暂不支持的 DSH 接口：{unsupported.join('、')}
        </div>
      ) : null}
      {pendingSave !== undefined && !props.hidden ? (
        <div className="gl-banner" role="alert" data-testid="plugin-app-save">
          <span>
            插件要保存文件 <b>{pendingSave.name}</b>（{Math.max(1, Math.round(pendingSave.body.byteLength / 1024))} KB）
          </span>
          <button type="button" className="gl-btn" data-testid="plugin-app-save-ok" onClick={() => (saveBytes(pendingSave.name, pendingSave.body), setPendingSave(undefined))}>
            保存
          </button>
          <button type="button" className="gl-btn" onClick={() => setPendingSave(undefined)}>
            忽略
          </button>
        </div>
      ) : null}
      {doc !== undefined && !props.hidden ? (
        <div className="gl-plugin-doc" data-testid="plugin-app-document" style={{ position: 'fixed', inset: '5%', zIndex: 1000, display: 'flex', flexDirection: 'column', background: 'var(--gl-bg, #fff)', boxShadow: '0 8px 32px rgba(0,0,0,.25)', borderRadius: 8 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 12px', borderBottom: '1px solid rgba(0,0,0,.1)' }}>
            <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>插件生成的文档 · {doc.name}</span>
            <button type="button" className="gl-btn" onClick={() => saveBytes(doc.name.endsWith('.html') ? doc.name : `${doc.name}.html`, doc.body)}>下载</button>
            <button type="button" className="gl-btn" onClick={() => setDoc(undefined)}>关闭</button>
          </div>
          <iframe title={doc.name} sandbox="" referrerPolicy="no-referrer" srcDoc={doc.html} style={{ border: 0, flex: 1, width: '100%', background: '#fff' }} />
        </div>
      ) : null}
      <iframe
        ref={ref}
        title={props.title}
        src={FRAME_URL}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        data-app={props.appId}
        style={{ border: 0, width: '100%', flex: 1, minHeight: props.hidden ? 0 : 480, background: 'transparent' }}
        onLoad={() => {
          loads.current += 1;
          if (loads.current > 1) setNavigated(true);
        }}
      />
    </div>
  );
}
