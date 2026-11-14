// Shared fixtures: login through the real form, and a CSP violation counter per browser context (AC5).
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import { readFixture, type Account, type Fixture } from './paths.ts';

/** Registered in every document before any page script runs; survives navigations. */
function listenForViolations(): void {
  document.addEventListener('securitypolicyviolation', (e) => {
    (window as unknown as { gulingCspViolation(text: string): void }).gulingCspViolation(`${e.violatedDirective} ${e.blockedURI}`);
  });
}

export async function watchCsp(context: BrowserContext): Promise<string[]> {
  const violations: string[] = [];
  await context.exposeBinding('gulingCspViolation', (_source, text: string) => void violations.push(text));
  await context.addInitScript(listenForViolations);
  context.on('console', (msg) => {
    const text = msg.text();
    if (text.includes('Content Security Policy') || text.includes('Refused to')) violations.push(text);
  });
  return violations;
}

export async function login(page: Page, f: Fixture, who: Account): Promise<void> {
  await page.goto('/');
  await page.getByLabel('租户代码').fill(f.tenantCode);
  await page.getByLabel('账号').fill(who.login);
  await page.getByLabel('密码').fill(who.password);
  await page.getByRole('button', { name: /^登\s*录$/ }).click();
  await expect(page.getByText(who.displayName)).toBeVisible();
}

/** antd puts a space between two CJK characters in buttons ("管 理"). */
export const cjk = (label: string) => new RegExp(`^\\s*${[...label].join('\\s*')}\\s*$`);

export const test = base.extend<{ fx: Fixture; csp: string[] }>({
  // Playwright reads fixture dependencies from the destructuring pattern: an empty one is required here.
  // oxlint-disable-next-line no-empty-pattern
  fx: async ({}, use) => use(readFixture()),
  csp: [
    async ({ context }, use) => {
      const violations = await watchCsp(context);
      await use(violations);
      expect(violations, 'CSP 违规').toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
