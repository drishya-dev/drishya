import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { App } from '../../apps/daemon/src/app.ts';
import { EmbedCodes } from '../../apps/daemon/src/embed-auth.ts';
import { startServer, type RunningServer } from '../../apps/daemon/src/server.ts';

// #598 (0.2.1): Settings → About has "Stop Drishya". It asks first; Cancel changes nothing; Stop asks the server to end itself
// and the page then says Drishya stopped and how to start it again. An agent pane never sees the button. The server here only
// counts the stop request (a real `serve` ends its process), so the page is checked, not a real shutdown.
let dir: string, app: App, server: RunningServer, claude: string, stops = 0;
const codes = new EmbedCodes();
test.beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-settings-stop-'));
  app = new App(join(dir, 'store'));
  claude = (await app.ingest.importSource('claude-code', resolve('fixtures/synthetic/claude/checkout-fix.jsonl'))).recordingId;
  server = await startServer({ app, port: 0, embedCodes: codes, onShutdownRequest: () => { stops++; } });
});
test.afterAll(async () => {
  await server?.close(); await app?.close();
  if (dir) { if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unsafe temporary path'); rmSync(dir, { recursive: true, force: true }); }
});

async function openAbout(page: Page, width: number) {
  await page.setViewportSize({ width, height: 800 });
  await page.goto(`${server.url}/?experience=modern&motion=0#token=${server.token}`);
  await page.getByRole('button', { name: 'Workspace settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Privacy', exact: true }).click();
  return page.locator('.stop-setting');
}

const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

for (const width of [600, 1440]) {
  test(`Settings stops Drishya after a confirmation, then says it stopped, at ${width} px`, async ({ page }) => {
    const before = stops;
    const row = await openAbout(page, width);
    await expect(row).toBeVisible();
    await expect(row).toContainText('drishya serve');

    // Cancel: nothing is asked of the server, and the page keeps working.
    await row.getByRole('button', { name: 'Stop Drishya', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Stop Drishya?' });
    await expect(dialog).toBeVisible();
    expect(await noSideScroll(page)).toBe(true);
    const box = await dialog.boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(stops).toBe(before);

    // Stop: one request, then the stopped page in place of the workspace, with how to start again.
    const request = page.waitForRequest((r) => r.url().endsWith('/v1/instance/stop') && r.method() === 'POST');
    await row.getByRole('button', { name: 'Stop Drishya', exact: true }).click();
    await page.getByRole('dialog', { name: 'Stop Drishya?' }).getByRole('button', { name: 'Stop Drishya', exact: true }).click();
    expect((await request).postDataJSON()).toEqual({ confirm: true });
    await expect(page.getByRole('heading', { name: 'Drishya stopped' })).toBeVisible();
    await expect(page.getByText(/Start Drishya again with drishya serve/)).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(stops).toBe(before + 1);
    expect(await noSideScroll(page)).toBe(true);
    // The stopped page stops asking: no change stream or reconnect knocks on the port afterwards.
    const after: string[] = [];
    page.on('request', (r) => { if (r.url().startsWith(server.url)) after.push(r.url()); });
    await page.waitForTimeout(2_500);
    expect(after).toEqual([]);
  });
}

test('a refused stop says so in the confirmation and keeps the page', async ({ page }) => {
  const before = stops;
  const row = await openAbout(page, 1000);
  await page.route('**/v1/instance/stop', (route) => route.fulfill({ status: 403, json: { error: 'only the full Drishya page can stop Drishya' } }));
  await row.getByRole('button', { name: 'Stop Drishya', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Stop Drishya?' });
  await dialog.getByRole('button', { name: 'Stop Drishya', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Drishya did not stop');
  await expect(page.getByRole('heading', { name: 'Drishya stopped' })).toHaveCount(0);
  expect(stops).toBe(before);
});

test('an agent pane has no Stop button', async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 800 });
  await page.goto(`${server.url}/?embed=1&recording=${claude}&motion=0#launch=${codes.mint(claude)}`);
  await expect(page.getByRole('region', { name: 'Session work' })).toBeVisible();
  const config = await page.evaluate(async () => (await (await fetch('/v1/config')).json()) as { stoppable?: boolean });
  expect(config.stoppable).toBe(false);
  const settings = page.getByRole('button', { name: 'Workspace settings', exact: true });
  if (await settings.count()) {
    await settings.click();
    const privacy = page.getByRole('tab', { name: 'Privacy', exact: true });
    if (await privacy.count()) await privacy.click();
    await expect(page.locator('.stop-setting')).toHaveCount(0);
  }
});
