// Spec 016 AC9: single sign-on through the demo Keycloak (profile sso), across sites as in production: the workbench
// is http://127.0.0.1:${EDGE_PORT}, the IdP http://localhost:${SSO_PORT}. The Lax state cookie must survive the
// cross-site return to the callback and the Strict session cookie must work once back on the workbench. Skipped when
// keycloak is not running (COMPOSE_PROFILES=sso pnpm stack:up). Synthetic users only (generated into the gitignored
// compose env file).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from '../../tools/stack/src/env.ts';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { ROOT, edgePort } from './paths.ts';

function keycloakRunning(): boolean {
  try {
    return execFileSync('docker', ['ps', '--filter', 'label=com.docker.compose.project=guling', '--filter', 'label=com.docker.compose.service=keycloak', '--filter', 'status=running', '--format', '{{.Names}}'], { encoding: 'utf8' }).trim() !== '';
  } catch {
    return false;
  }
}

const envFile = resolve(ROOT, 'deploy/compose/.env');
const env = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {};
const tenantCode = env.DEMO_TENANT_CODE ?? 'demo-hospital';
const idp = `http://localhost:${env.SSO_PORT ?? '18081'}`;
const workbench = `http://127.0.0.1:${edgePort()}`;

test.skip(!keycloakRunning(), 'keycloak 未运行（COMPOSE_PROFILES=sso pnpm stack:up 启用）');

async function signInAtIdp(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/');
  await page.getByLabel('租户代码').fill(tenantCode);
  await page.getByRole('button', { name: '单位账号登录' }).click();
  await page.waitForURL((url) => url.origin === idp);
  await page.locator('#username').fill(username);
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
  await page.waitForURL((url) => url.origin === workbench && !url.pathname.startsWith('/api/'));
}

test('REQ-TEN-003 AC9 单位账号登录：跨站经 Keycloak 登录已开通的合成用户，回到工作台即已登录', async ({ page }) => {
  await signInAtIdp(page, 'sso-doctor', env.SSO_DEMO_PASSWORD ?? '');
  expect(new URL(page.url()).search).toBe('');
  // Fetched by the page itself: the Strict session cookie must be sent on the workbench's own requests.
  const me = await page.evaluate(async () => {
    const r = await fetch('/api/me');
    return { status: r.status, body: (await r.json()) as { member?: { login?: string } } };
  });
  expect(me.status).toBe(200);
  expect(me.body.member?.login).toBe('sso-doctor');
  await expect(page.getByLabel('租户代码')).toHaveCount(0);
  // The session cookie is the workbench's alone: none of it was set for the IdP's host.
  const idpCookies = await page.context().cookies(idp);
  expect(idpCookies.map((c) => c.name).filter((n) => n.includes('guling'))).toEqual([]);
});

test('REQ-TEN-003 AC9 单位账号登录：IdP 中存在但古灵未开通的用户被拒，回到登录页并提示', async ({ page }) => {
  await signInAtIdp(page, 'sso-stranger', env.SSO_STRANGER_PASSWORD ?? '');
  await expect(page.getByText('单位账号登录未成功，请联系管理员确认是否已开通')).toBeVisible();
  const me = await page.evaluate(async () => (await fetch('/api/me')).status);
  expect(me).toBe(401);
});
