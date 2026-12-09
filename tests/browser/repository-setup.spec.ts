import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { App } from '../../apps/daemon/src/app.ts';
import { HarnessController } from '../../apps/daemon/src/controller.ts';
import { startServer } from '../../apps/daemon/src/server.ts';

const firstTitle = 'Synthetic primary checkout';
const siblingTitle = 'Synthetic sibling checkout';

async function fixture() {
  const scratch = mkdtempSync(join(tmpdir(), 'drishya-repository-setup-'));
  const root = join(scratch, 'primary', 'repository');
  const sibling = join(scratch, 'worktrees', 'repository');
  mkdirSync(root, { recursive: true });
  mkdirSync(join(scratch, 'worktrees'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  git('init', '-b', 'main');
  writeFileSync(join(root, 'current-file.ts'), 'export const current = true;\n');
  git('add', 'current-file.ts');
  git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Synthetic base');
  git('worktree', 'add', '-b', 'sibling', sibling);
  let app = new App(join(scratch, 'store'));
  const record = async (title: string, cwd: string, ordinal: number) => {
    const journal = join(scratch, `session-${ordinal}.jsonl`);
    writeFileSync(journal, JSON.stringify({
      type: 'user', uuid: `synthetic-${ordinal}`, sessionId: `57900000-0000-4000-8000-00000000000${ordinal}`,
      timestamp: '2026-10-01T00:00:00Z', cwd, message: { role: 'user', content: title },
    }) + '\n');
    return (await app.ingest.importSource('claude-code', journal)).recordingId;
  };
  const firstId = await record(firstTitle, root, 1);
  const siblingId = await record(siblingTitle, sibling, 2);
  const launch = () => startServer({
    app, port: 0,
    controllerFactory: (owner, workspace) => new HarnessController(owner, workspace, { resolveExecutable: () => undefined }),
  });
  let server = await launch();
  return {
    firstId, siblingId, root, sibling,
    get server() { return server; },
    async restart() {
      await server.close();
      await app.close();
      app = new App(join(scratch, 'store'));
      server = await launch();
    },
    async close() {
      await server.close();
      await app.close();
      if (!resolve(scratch).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unsafe scratch cleanup');
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

const row = (page: Page, title: string) => page.locator('.mh-session-open').filter({ hasText: title });
const sheet = (page: Page) => page.getByRole('dialog', { name: 'Set up repository' });
const workspace = (page: Page, url: string, id: string) => page.request.get(`${url}/v1/recordings/${id}/workspace`);
const file = (page: Page, url: string, id: string) => page.request.get(`${url}/v1/recordings/${id}/workspace/file?path=current-file.ts`);

async function home(page: Page, url: string) {
  await page.goto(url);
  await expect(row(page, firstTitle)).toBeVisible();
  await expect(row(page, siblingTitle)).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.route('**/v1/sources', route => route.fulfill({ json: { sources: [], errors: [] } }));
});

for (const width of [600, 1440]) {
  test(`first approval, recorded-only sibling, and remembered restart at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const f = await fixture();
    const controllerWrites: string[] = [];
    page.on('request', request => {
      if (request.method() !== 'GET' && /\/controller\//.test(request.url())) controllerWrites.push(request.url());
    });
    try {
      await home(page, f.server.launchUrl);
      await row(page, firstTitle).focus();
      await page.keyboard.press('Enter');
      const dialog = sheet(page);
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText(f.root);
      await expect(dialog).toContainText('Claude Code CLI is not installed');
      await expect(dialog.getByRole('checkbox', { name: 'Remember for this checkout' })).toBeChecked();
      const recorded = dialog.getByRole('button', { name: 'Open without', exact: true });
      await expect(recorded).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(row(page, firstTitle)).toBeFocused();
      expect((await file(page, f.server.url, f.firstId)).status()).toBe(403);

      await page.keyboard.press('Enter');
      await dialog.getByRole('button', { name: 'Allow and open', exact: true }).click();
      await page.waitForURL(url => url.hash === `#/r/${f.firstId}`);
      expect(await (await workspace(page, f.server.url, f.firstId)).json()).toMatchObject({ approved: true, remembered: true });
      expect((await file(page, f.server.url, f.firstId)).status()).toBe(200);
      await home(page, f.server.url);

      await row(page, siblingTitle).click();
      await expect(dialog).toContainText(f.sibling);
      await expect(dialog).toContainText('another checkout');
      await expect(recorded).toBeFocused();
      await page.keyboard.press('Enter');
      await page.waitForURL(url => url.hash === `#/r/${f.siblingId}`);
      expect(await (await workspace(page, f.server.url, f.siblingId)).json()).toMatchObject({ approved: false });
      expect((await file(page, f.server.url, f.siblingId)).status()).toBe(403);
      expect((await file(page, f.server.url, f.firstId)).status()).toBe(200);

      await f.restart();
      await home(page, f.server.launchUrl);
      await row(page, firstTitle).click();
      await page.waitForURL(url => url.hash === `#/r/${f.firstId}`);
      await expect(dialog).toHaveCount(0);
      expect((await file(page, f.server.url, f.firstId)).status()).toBe(200);
      await home(page, f.server.url);
      await row(page, siblingTitle).click();
      await expect(dialog).toContainText(f.sibling);
      await dialog.getByRole('checkbox', { name: 'Remember for this checkout' }).uncheck();
      await dialog.getByRole('button', { name: 'Allow and open', exact: true }).click();
      await page.waitForURL(url => url.hash === `#/r/${f.siblingId}`);
      expect(await (await workspace(page, f.server.url, f.siblingId)).json()).toMatchObject({ approved: true, remembered: false });
      expect(controllerWrites).toEqual([]);
    } finally {
      await f.close();
    }
  });

  test(`previous selection and unknown CLI readiness at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const f = await fixture();
    let release!: () => void;
    let reached!: () => void;
    const held = new Promise<void>(done => { release = done; });
    const requested = new Promise<void>(done => { reached = done; });
    try {
      await home(page, f.server.launchUrl);
      await page.route(`**/v1/recordings/${f.firstId}/workspace`, async route => {
        const response = await route.fetch();
        reached();
        await held;
        await route.fulfill({ response });
      });
      await page.route(`**/v1/recordings/${f.siblingId}/workspace/setup`, route => route.abort());
      await row(page, firstTitle).click();
      await expect(row(page, firstTitle)).toBeFocused();
      await requested;
      await row(page, siblingTitle).click();
      const dialog = sheet(page);
      await expect(dialog).toContainText(f.sibling);
      await expect(dialog).toContainText('CLI readiness could not be checked');
      const oldResponse = page.waitForResponse(`**/v1/recordings/${f.firstId}/workspace`);
      release();
      await oldResponse;
      await expect(dialog).toContainText(f.sibling);
      await dialog.getByRole('button', { name: 'Open without', exact: true }).click();
      await page.waitForURL(url => url.hash === `#/r/${f.siblingId}`);
      expect((await file(page, f.server.url, f.siblingId)).status()).toBe(403);
    } finally {
      release();
      await f.close();
    }
  });

  test(`recorded-only opening while readiness is pending at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const f = await fixture();
    let release!: () => void;
    const held = new Promise<void>(done => { release = done; });
    try {
      await home(page, f.server.launchUrl);
      await page.route(`**/v1/recordings/${f.firstId}/workspace/setup`, async route => {
        const response = await route.fetch();
        await held;
        await route.fulfill({ response });
      });
      await row(page, firstTitle).click();
      const dialog = sheet(page);
      await expect(dialog.getByRole('status')).toHaveText('Checking native CLI readiness…');
      await expect(dialog.getByRole('button', { name: 'Allow and open' })).toBeDisabled();
      await dialog.getByRole('button', { name: 'Open without' }).click();
      await page.waitForURL(url => url.hash === `#/r/${f.firstId}`);
      const lateResponse = page.waitForResponse(`**/v1/recordings/${f.firstId}/workspace/setup`);
      release();
      await lateResponse;
      await expect(dialog).toHaveCount(0);
      expect((await file(page, f.server.url, f.firstId)).status()).toBe(403);
    } finally {
      release();
      await f.close();
    }
  });
}
