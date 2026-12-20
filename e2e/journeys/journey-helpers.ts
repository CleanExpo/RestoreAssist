import { expect, Page, APIRequestContext } from '@playwright/test';

/** Persistence proof: data survives refresh, logout and login. */
export async function provePersistence(page: Page, opts: {
  visible: string;            // text that must still be on screen
  logout: (p: Page) => Promise<void>;
  login: (p: Page) => Promise<void>;
  returnTo: string;           // URL of the saved work
}) {
  await page.reload();
  await expect(page.getByText(opts.visible)).toBeVisible();
  await opts.logout(page);
  await opts.login(page);
  await page.goto(opts.returnTo);
  await expect(page.getByText(opts.visible)).toBeVisible();
}

/** Handoff proof: what the UI showed is really stored (read back through the API, not the UI). */
export async function proveHandoff(request: APIRequestContext, url: string, match: (body: any) => boolean) {
  const res = await request.get(url);
  expect(res.ok(), `readback ${url} -> ${res.status()}`).toBeTruthy();
  expect(match(await res.json()), `readback ${url} did not contain the saved data`).toBeTruthy();
}

/** Inputs every form gets besides the happy path. */
export const nastyInputs = ['', ' ', 'a'.repeat(5000), '<script>alert(1)</script>', "O'Brien – café 🚀", '-1', '9999999999'];

/** Double-submit guard: one click = one record. */
export async function proveNoDoubleSubmit(page: Page, submit: string, countRecords: () => Promise<number>) {
  const before = await countRecords();
  await Promise.all([page.getByRole('button', { name: submit }).click(), page.getByRole('button', { name: submit }).click().catch(() => {})]);
  await page.waitForLoadState('networkidle');
  expect(await countRecords()).toBe(before + 1);
}
