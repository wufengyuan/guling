// Spec 051: the workbench side of plugin frames — strict parsing of frame messages, the sandbox attributes of the
// iframe, and that messages from any other window are ignored.
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { parseFrameMessage, svgDataUrl } from '../src/plugin-frame/protocol.ts';
import { fromBase64, PluginAppFrame, toBase64 } from '../src/plugin-apps/PluginAppFrame.tsx';
import { defaultView } from '../src/plugin-apps/usePluginApps.tsx';

describe('REQ-PLG-001 插件框架消息（规格 051）', () => {
  it('只接受协议内的消息；路径、方法、类型越界的 fetch 一律丢弃', () => {
    expect(parseFrameMessage({ t: 'ready' })).toEqual({ t: 'ready' });
    expect(parseFrameMessage({ t: 'fetch', id: 1, method: 'POST', path: '/p/run?x=1', headers: { 'content-type': 'text/csv', 'X-Bad': 'v' }, body: new ArrayBuffer(3) })).toMatchObject({ method: 'POST', path: '/p/run?x=1', headers: { 'content-type': 'text/csv' } });
    for (const bad of [{ path: 'https://evil.example/x' }, { path: '//evil.example/x' }, { path: '/a b' }, { method: 'CONNECT' }, { id: 1.5 }, { body: 'text' }]) {
      expect(parseFrameMessage({ t: 'fetch', id: 1, method: 'GET', path: '/', headers: {}, body: null, ...bad })).toBeUndefined();
    }
    expect(parseFrameMessage({ t: 'navigate', url: 'https://evil.example' })).toBeUndefined();
    expect(parseFrameMessage('ready')).toBeUndefined();
  });

  it('规格 051 修订：不支持的接口、下载与打开文档消息按协议严格解析（文件名去路径、类型不可信时为八位字节流、上限 32 MiB）', () => {
    expect(parseFrameMessage({ t: 'unsupported', api: 'ctx.remote（Typert 远程服务 $mount）\u202e' })).toEqual({ t: 'unsupported', api: 'ctx.remote（Typert 远程服务 $mount）' });
    expect(parseFrameMessage({ t: 'unsupported', api: '' })).toBeUndefined();
    const body = new ArrayBuffer(4);
    expect(parseFrameMessage({ t: 'download', name: '../../etc/报告.xlsx', mime: 'application/vnd.ms-excel', body })).toEqual({ t: 'download', name: '_.._etc_报告.xlsx', mime: 'application/vnd.ms-excel', body });
    expect(parseFrameMessage({ t: 'open-document', name: 'r.html', mime: 'text/html; charset=utf-8', body })).toMatchObject({ mime: 'text/html' });
    expect(parseFrameMessage({ t: 'download', name: 'x', mime: '<script>', body })).toMatchObject({ mime: 'application/octet-stream', name: 'x' });
    expect(parseFrameMessage({ t: 'download', name: 'x', mime: 'text/plain', body: 'not-a-buffer' })).toBeUndefined();
    expect(parseFrameMessage({ t: 'download', name: 'x', mime: 'text/plain', body: new ArrayBuffer(32 * 1024 * 1024 + 1) })).toBeUndefined();
  });

  it('磁贴标题去掉控制字符并截断；图标只接受 SVG 文本，只以 data URL 显示', () => {
    const m = parseFrameMessage({ t: 'registered', guide: [{ defId: 'x', kind: 'k', entryId: 'e', order: 1, title: '流水线\u202e\u0007', iconSvg: '<img src=x onerror=alert(1)>' }, { defId: 'x', kind: 'bad kind', entryId: 'e', title: 't' }], panels: [] });
    expect(m).toEqual({ t: 'registered', guide: [{ defId: 'x', kind: 'k', entryId: 'e', order: 1, title: '流水线' }], panels: [] });
    expect(svgDataUrl('<svg/>')).toBe('data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E');
  });

  it('iframe 只有 allow-scripts（不透明源），不响应其他窗口的消息', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <PluginAppFrame sessionId="00000000-0000-4000-8000-000000000001" appId="@demo/p" title="演示" view={null} />
      </QueryClientProvider>,
    );
    const frame = container.querySelector('iframe')!;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('src')).toBe('/plugin-frame/index.html');
    window.dispatchEvent(new MessageEvent('message', { data: { t: 'ready' }, origin: 'null', source: window }));
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('打开插件即显示其界面：首个引导入口，其次首个左侧面板入口，都没有则无可打开界面', () => {
    expect(defaultView({ guide: [{ defId: 'a', kind: 'k2', entryId: 'e', order: 2, title: 'B' }, { defId: 'a', kind: 'k1', entryId: 'e', order: 1, title: 'A' }], panels: [{ id: 'p', label: 'P', order: 0 }] })).toEqual({ slot: 'tab', kind: 'k1' });
    expect(defaultView({ guide: [], panels: [{ id: 'p2', label: 'P2', order: 2 }, { id: 'p1', label: 'P1', order: 1 }] })).toEqual({ slot: 'main', id: 'p1' });
    expect(defaultView({ guide: [], panels: [] })).toBeUndefined();
  });

  it('请求体 base64 往返不变', () => {
    const b = new Uint8Array([0, 1, 254, 255, 10]).buffer;
    expect(new Uint8Array(fromBase64(toBase64(b)))).toEqual(new Uint8Array(b));
    expect(toBase64(null)).toBe('');
  });
});
