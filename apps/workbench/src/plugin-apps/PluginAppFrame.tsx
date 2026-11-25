// Spec 051: the workbench side of a plugin frame. The plugin's browser module runs only inside this iframe
// (sandbox="allow-scripts": opaque origin, no Guling cookies or storage). The workbench answers exactly the protocol of
// ../plugin-frame/protocol.ts, only for messages from this iframe's own window; the app is bound to the element, not
// taken from messages. A frame that navigates away is torn down at once (its first load is the only one accepted).
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { pluginApps } from '../api/plugin-apps.ts';
import { FRAME_URL, parseFrameMessage, type FrameView, type GuideTile, type PanelEntry, type ParentToFrame } from '../plugin-frame/protocol.ts';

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

export const moduleQuery = (sessionId: string, appId: string) => ({ queryKey: ['plugin-app-module', sessionId, appId], queryFn: () => pluginApps.module(sessionId, appId), staleTime: Infinity, gcTime: 30 * 60_000, retry: false });

export function PluginAppFrame(props: {
  sessionId: string;
  appId: string;
  view: FrameView | null;
  title: string;
  hidden?: boolean;
  onRegistered?: (r: { guide: GuideTile[]; panels: PanelEntry[] }) => void;
  onOpenTab?: (kind: string, params?: unknown) => void;
  onFailed?: (message: string) => void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const loads = useRef(0);
  const [failed, setFailed] = useState<string>();
  const [navigated, setNavigated] = useState(false);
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
      } else if (m.t === 'registered') p.onRegistered?.({ guide: m.guide, panels: m.panels });
      else if (m.t === 'failed') {
        setFailed(m.message);
        p.onFailed?.(m.message);
      } else if (m.t === 'open-tab') p.onOpenTab?.(m.kind, m.params);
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

  if (navigated) return <div className="gl-placeholder" data-testid="plugin-app-navigated">插件界面试图离开古灵页面，已停止运行。</div>;
  return (
    <div className="gl-plugin-app" style={props.hidden ? { display: 'none' } : { height: '100%', display: 'flex', flexDirection: 'column' }} data-testid={props.hidden ? 'plugin-app-probe' : 'plugin-app'}>
      {failed !== undefined && !props.hidden ? <div className="gl-placeholder" data-testid="plugin-app-failed">插件界面加载失败：{failed}</div> : null}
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
