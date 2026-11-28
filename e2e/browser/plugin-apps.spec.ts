// Spec 051 (security review M4): a DSH plugin's browser module runs only in /plugin-frame/ (sandbox="allow-scripts"):
// from inside it, Guling's cookies, storage, DOM and API are out of reach, and there is no network or WebRTC channel.
// Plain Playwright test (not the CSP-counting fixture): the blocked request below is an expected CSP violation.
import { expect, test } from '@playwright/test';
import { login } from './fixtures.ts';
import { readFixture } from './paths.ts';

test('NFR-SEC-008 插件框架读不到古灵 Cookie、存储与页面，不能直接请求 /api，也没有 WebRTC', async ({ page }) => {
  const f = readFixture();
  await login(page, f, f.doctor);
  await page.evaluate(() => {
    const el = document.createElement('iframe');
    el.setAttribute('sandbox', 'allow-scripts');
    el.src = '/plugin-frame/index.html';
    el.id = 'probe-frame';
    document.body.appendChild(el);
  });
  const frame = await (await page.waitForSelector('#probe-frame')).contentFrame();
  expect(frame).not.toBeNull();
  await frame!.waitForFunction(() => typeof (window as unknown as { __ModuleLoader__?: unknown }).__ModuleLoader__ === 'object');
  const r = await frame!.evaluate(async () => {
    const out: Record<string, unknown> = { origin: window.origin };
    try {
      out.cookie = document.cookie;
    } catch (e) {
      out.cookie = `throws:${(e as Error).name}`;
    }
    try {
      out.parentDom = String(window.parent.document.title);
    } catch (e) {
      out.parentDom = `throws:${(e as Error).name}`;
    }
    out.storageKeys = window.localStorage.length;
    out.rtc = typeof (window as unknown as { RTCPeerConnection?: unknown }).RTCPeerConnection;
    out.xhr = await new Promise((resolve) => {
      const x = new XMLHttpRequest();
      x.open('GET', '/api/auth/me');
      // oxlint-disable-next-line unicorn/prefer-add-event-listener -- probes the page-level XHR handlers a plugin would use
      x.onload = () => resolve(`loaded:${x.status}`);
      // oxlint-disable-next-line unicorn/prefer-add-event-listener -- probes the page-level XHR handlers a plugin would use
      x.onerror = () => resolve('blocked');
      try {
        x.send();
      } catch {
        resolve('blocked');
      }
    });
    return out;
  });
  expect(r.origin).toBe('null');
  expect(r.cookie).toMatch(/^throws:|^$/);
  expect(r.parentDom).toMatch(/^throws:/);
  expect(r.storageKeys).toBe(0);
  expect(r.rtc).toBe('undefined');
  expect(r.xhr).toBe('blocked');
  // The frame document itself is only framable by Guling and carries the sandbox CSP.
  const res = await page.request.get('/plugin-frame/index.html');
  expect(res.headers()['content-security-policy']).toMatch(/^sandbox allow-scripts;.*connect-src 'none'/);
  expect(res.headers()['x-frame-options']).toBe('SAMEORIGIN');
});
