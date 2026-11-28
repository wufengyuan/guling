// Spec 051 revision: the plugin frame hosts DSH's settings page contract (`settings.section`, declared by
// @deepseek-ai/dsh-client-ui-settings) as dsh-medical-anonymizer uses it: the section is reported to the workbench (a
// settings tile), not flagged as unsupported, and rendered with the `close` affordance when the settings view is opened.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseFrameMessage } from '../src/plugin-frame/protocol.ts';

// A DSH client module in the shape dsh-medical-anonymizer ships (window.__ModuleLoader__.load + inject ['slots', 'locale']).
const MODULE = `window.__ModuleLoader__.load({ id: 'demo-settings', factory(require) {
  const React = require('react');
  function Settings(props) { return React.createElement('div', { id: 'section' }, '设置页 close=' + typeof props.close); }
  function Page() { return React.createElement('div', { id: 'page' }, '主页面'); }
  function Icon() { return React.createElement('svg', { viewBox: '0 0 24 24' }); }
  return { inject: ['slots', 'locale'], apply(ctx) {
    ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'demo-settings', order: 30, label: () => '演示设置' }, Settings));
    ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'demo-panel' }, Page));
    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'demo-panel', order: 30, label: () => '演示' }, Icon));
  } };
} });`;

let posted: unknown[] = [];
beforeEach(async () => {
  posted = [];
  vi.resetModules();
  document.body.innerHTML = '<div id="root"></div>';
  vi.spyOn(window, 'postMessage').mockImplementation(((m: unknown) => void posted.push(m)) as typeof window.postMessage);
  await import('../src/plugin-frame/frame.ts');
});
afterEach(() => vi.restoreAllMocks());

const init = (view: unknown) => window.dispatchEvent(new MessageEvent('message', { data: { t: 'init', appId: 'demo-settings', source: MODULE, view }, source: window }));
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('REQ-PLG-001 插件框架：DSH 设置页槽位 settings.section（规格 051 修订）', () => {
  it('探测时上报设置页条目（id、标题、顺序），不再标为暂不支持的接口；工作台严格解析', async () => {
    init(null);
    await settle();
    const registered = posted.find((m) => (m as { t: string }).t === 'registered');
    expect(registered).toMatchObject({ panels: [{ id: 'demo-panel', label: '演示', order: 30 }], settings: [{ id: 'demo-settings', label: '演示设置', order: 30 }] });
    expect(posted.filter((m) => (m as { t: string }).t === 'unsupported')).toEqual([]);
    expect(parseFrameMessage(registered)).toMatchObject({ settings: [{ id: 'demo-settings', label: '演示设置', order: 30 }] });
    // malformed settings entries are dropped
    expect(parseFrameMessage({ t: 'registered', guide: [], panels: [], settings: [{ id: 'bad id', label: 'x' }, { id: 'ok', label: '' }, 'x'] })).toEqual({ t: 'registered', guide: [], panels: [] });
    // one entry per id (the first)
    expect(parseFrameMessage({ t: 'registered', guide: [], panels: [], settings: [{ id: 's', label: 'A' }, { id: 's', label: 'B' }] })).toMatchObject({ settings: [{ id: 's', label: 'A' }] });
  });

  it('locale.getLocale() 报告当前语言为中文（插件按 getLocale().active 选词典，缺了就显示英文）', async () => {
    const source = MODULE.replace("label: () => '演示' }", "label: () => (ctx.locale.getLocale?.().active === 'zh' ? '医疗数据匿名化' : 'Medical Anonymization') }");
    window.dispatchEvent(new MessageEvent('message', { data: { t: 'init', appId: 'demo-settings', source, view: null }, source: window }));
    await settle();
    expect(posted.find((m) => (m as { t: string }).t === 'registered')).toMatchObject({ panels: [{ id: 'demo-panel', label: '医疗数据匿名化' }] });
  });

  it('打开设置视图即渲染该设置页组件，并带上 close', async () => {
    init({ slot: 'settings', id: 'demo-settings' });
    await settle();
    expect(document.getElementById('section')?.textContent).toBe('设置页 close=function');
  });
});
