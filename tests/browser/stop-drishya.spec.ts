import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { App } from '../../apps/daemon/src/app.ts';
import { startServer, type RunningServer } from './browser-server.ts';

// #598: Settings ends the server after a confirmation and the page then says so, calmly. The server here closes itself as
// `drishya serve` does. DRISHYA_SHOTS=1 writes screenshots to .local/598/ (never committed).
let dir: string, app: App, server: RunningServer, stops: number, closing: Promise<void> | undefined;
test.beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-598-ui-'));
  stops = 0; closing = undefined;
  app = new App(join(dir, 'data'));
  await app.ingest.importSource('claude-code', resolve('fixtures/synthetic/claude/checkout-fix.jsonl'));
  server = await startServer({ app, port: 0, watchRoots: [], onShutdownRequest: () => { stops++; closing = server.close(); } });
});
test.afterEach(async () => { await (closing ?? server.close()); await app.close(); rmSync(dir, { recursive: true, force: true }); });

async function shot(page: Page, name: string) {
  if (process.env.DRISHYA_SHOTS !== '1') return;
  mkdirSync(resolve('.local/598'), { recursive: true });
  await page.screenshot({ path: resolve(`.local/598/${name}.png`) });
}

for (const width of [600, 1440]) test(`Settings stops Drishya after a confirmation and shows it stopped, at ${width} px`, async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/v1/sources', (route) => route.fulfill({ json: { sources: [], errors: [] } }));
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${server.url}/?experience=modern#token=${server.token}`);
  const openSettings = async () => {
    await page.getByRole('button', { name: 'Workspace settings', exact: true }).click();
    await page.getByRole('tab', { name: 'Privacy', exact: true }).click();
  };
  await openSettings();
  const offer = page.getByRole('button', { name: 'Stop Drishya…', exact: true });
  await offer.scrollIntoViewIfNeeded();
  await shot(page, `${width}-settings`);
  await offer.click();

  // Cancel has the focus, so Enter or Escape never stops anything.
  const confirm = page.getByRole('dialog', { name: 'Stop Drishya?' });
  await expect(confirm.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await expect.poll(() => confirm.evaluate((el) => { const box = el.getBoundingClientRect(); return box.left >= 0 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1; })).toBe(true);
  await confirm.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished))); // the dialog's own entry
  await shot(page, `${width}-confirm`);
  await page.keyboard.press('Escape');
  await expect(confirm).toBeHidden();
  expect(stops).toBe(0);

  await offer.click();
  await confirm.getByRole('button', { name: 'Stop Drishya', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Drishya has stopped' })).toBeVisible();
  await expect.poll(() => stops).toBe(1);
  await closing;
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('complementary', { name: 'Local server connection' })).toHaveCount(0);
  await expect(page.getByText(/drishya serve/)).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await page.keyboard.press('Control+k'); // nothing is left that would reach for the server
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await shot(page, `${width}-stopped`);
  expect(errors).toEqual([]);
});

test('a replay bundle has no server to stop', async ({ page }) => {
  await page.goto(`${server.url}/?experience=modern&demo#token=${server.token}`);
  await page.getByRole('button', { name: 'Workspace settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Privacy', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Offline replay bundle');
  await expect(page.getByRole('button', { name: 'Stop Drishya…' })).toHaveCount(0);
});
