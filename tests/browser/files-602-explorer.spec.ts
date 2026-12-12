import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { App } from '../../apps/daemon/src/app.ts';
import { startServer, type RunningServer } from './browser-server.ts';

// FILES (#602): the Files tree is the folder on disk. A synthetic repository with the cases real ones have:
// ignored and generated folders, an empty folder, a lock file, an image, a 10,000-entry folder and a file the
// session read that has since been deleted.
// Each test revokes and grants access to one shared recording, so they must not overlap.
test.describe.configure({ mode: 'serial' });
let dir: string, root: string, id: string, app: App, server: RunningServer;
test.beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-files-602-'));
  root = join(dir, 'repo');
  for (const folder of ['src', 'empty', 'dist', 'node_modules/pkg', 'big', 'assets']) mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, '.gitignore'), 'dist/\n*.log\n');
  writeFileSync(join(root, 'src', 'a.ts'), 'export const currentSource = 1;\n');
  writeFileSync(join(root, 'src', 'old.ts'), 'export const old = 1;\n');
  writeFileSync(join(root, 'yarn.lock'), '# synthetic lock\n');
  writeFileSync(join(root, 'debug.log'), 'synthetic log\n');
  writeFileSync(join(root, 'dist', 'out.js'), 'export {};\n');
  writeFileSync(join(root, 'node_modules', 'pkg', 'package.json'), '{}');
  writeFileSync(join(root, 'assets', 'logo.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  for (let i = 0; i < 10_000; i++) writeFileSync(join(root, 'big', `f${i}.txt`), 'x');
  const rows = ['a.ts', 'old.ts'].flatMap((name, i) => [
    { type: 'assistant', uuid: `a${i}`, sessionId: 'files-602', cwd: root, message: { content: [{ type: 'tool_use', id: `read${i}`, name: 'Read', input: { file_path: join(root, 'src', name) } }] } },
    { type: 'user', uuid: `r${i}`, sessionId: 'files-602', cwd: root, message: { content: [{ type: 'tool_result', tool_use_id: `read${i}`, content: `     1\t// captured ${name}` }] } },
  ]);
  const journal = join(dir, 'session.jsonl');
  writeFileSync(journal, rows.map((row, i) => JSON.stringify({ ...row, timestamp: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString() })).join('\n') + '\n');
  app = new App(join(dir, 'home'));
  id = (await app.ingest.importSource('claude-code', journal)).recordingId;
  rmSync(join(root, 'src', 'old.ts'));
  server = await startServer({ app, port: 0 });
});
test.afterAll(async () => {
  await server?.close(); await app?.close();
  if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw Error('Unsafe scratch path');
  rmSync(dir, { recursive: true, force: true });
});

async function openFiles(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.route('**/v1/working-locations', route => route.request().method() === 'GET' ? route.fulfill({ json: { version: 1, sessions: [] } }) : route.continue());
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  expect((await page.request.post(`${server.url}/v1/recordings/${id}/workspace/revoke`, { data: {} })).ok()).toBe(true);
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);
  const toggle = page.getByRole('button', { name: 'Show files', exact: true });
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  return page.getByRole('tree', { name: 'Workspace files' });
}
const level1 = (page: Page) => page.locator('.folder-tree [role=treeitem][aria-level="1"]').evaluateAll(rows => rows.map(row => `${row.classList.contains('is-dim') ? '~' : ''}${row.getAttribute('aria-label')}`));

for (const width of [600, 1440]) {
  test(`the tree is the folder on disk, with the session's marks at ${width}px`, async ({ page }) => {
    const tree = await openFiles(page, width);
    const explorer = page.locator('.folder-explorer');
    // Without access: honest, and only the files this session touched.
    await expect(explorer.locator('.files-caption')).toHaveText('Files this session touched');
    await expect(tree.getByRole('treeitem', { name: 'big', exact: true })).toHaveCount(0);
    await page.locator('.workspace-grant').click();
    await expect(explorer).toHaveAttribute('data-files-mode', 'disk');
    await expect(explorer.locator('.files-caption')).toHaveCount(0);
    // Folders first, then files; ignored and generated entries dimmed; .git never listed; the deleted file apart.
    await expect.poll(() => level1(page)).toEqual(['assets', 'big', '~dist', 'empty', '~node_modules', 'src', '.gitignore', '~debug.log', 'yarn.lock', 'Not on disk']);
    await expect(tree.getByRole('treeitem', { name: 'Not on disk', exact: true })).toContainText('1');
    const src = page.locator('[data-tree-path="src"]'); await src.click();
    await expect(page.locator('[data-tree-path="src/a.ts"]')).toHaveAttribute('aria-description', /read/i);
    await expect(page.locator('[data-tree-path="src/old.ts"]')).toHaveCount(0);
    const empty = page.locator('[data-tree-path="empty"]'); await empty.click();
    await expect(empty).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('[data-tree-path="assets"]')).toHaveAttribute('aria-expanded', 'false');
    await page.locator('[data-tree-path="assets"]').click();
    await expect(page.locator('[data-tree-path="assets/logo.png"]')).toHaveAttribute('aria-description', /8 B/);
    // The deleted file opens what the agent saw.
    await tree.getByRole('treeitem', { name: 'Not on disk', exact: true }).click();
    const gone = tree.locator('[data-file-location=missing]').filter({ hasText: 'src/old.ts' });
    await expect(gone).toHaveCount(1);
    await gone.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('captured old.ts');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  });

  test(`a 10,000-entry folder lists at once, stays virtual and keyboard-navigable at ${width}px`, async ({ page }) => {
    const tree = await openFiles(page, width);
    await page.locator('.workspace-grant').click();
    await expect(page.locator('.folder-explorer')).toHaveAttribute('data-files-mode', 'disk');
    // The deleted file is placed once the disk confirms it is gone.
    await expect(tree.getByRole('treeitem', { name: 'Not on disk', exact: true })).toBeVisible();
    const big = page.locator('[data-tree-path="big"]');
    const began = Date.now();
    await big.click();
    await expect(page.locator('[data-tree-path="big/f0.txt"]')).toBeVisible();
    await expect(page.locator('.folder-tree .tree-note')).toHaveCount(0);
    expect(Date.now() - began).toBeLessThan(3_000);
    expect(await tree.locator('[role=treeitem]').count()).toBeLessThan(80);
    // The folder arrives in pages; End means the end of the whole listing only once every page is in.
    await expect.poll(() => tree.evaluate(el => el.scrollHeight)).toBeGreaterThan(10_000 * 32);
    // Numeric order, as an editor shows it.
    await page.locator('[data-tree-path="big/f0.txt"]').focus();
    for (let i = 0; i < 3; i++) { await page.keyboard.press('ArrowDown'); await expect(page.locator(`[data-tree-path="big/f${i + 1}.txt"]`)).toBeFocused(); }
    await page.keyboard.press('End');
    await expect(tree.getByRole('treeitem', { name: 'Not on disk', exact: true })).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(page.locator('[data-tree-path="yarn.lock"]')).toBeFocused();
    await page.keyboard.press('Home');
    await expect(page.locator('[data-tree-path="assets"]')).toBeFocused();
    // Scrolling to the end of a 10,000-row tree mounts its last rows.
    await expect.poll(async () => {
      await page.locator('.folder-tree').evaluate(el => { el.scrollTop = el.scrollHeight; });
      return page.locator('[data-tree-path="big/f9999.txt"]').count();
    }).toBe(1);
    await expect(page.locator('[data-tree-path="big/f9999.txt"]')).toBeVisible();
    // Search goes to the disk, not to the rows already loaded.
    await page.getByRole('textbox', { name: 'Find repository files', exact: true }).fill('f9998');
    await expect(tree.locator('[data-tree-path="big/f9998.txt"]')).toBeVisible();
    await page.getByRole('textbox', { name: 'Find repository files', exact: true }).fill('');
    // A listed file the reader does not open says why.
    await page.locator('[data-tree-path="big"]').click();
    await page.locator('[data-tree-path="yarn.lock"]').click();
    await expect(page.getByRole('dialog')).toContainText('Drishya opens text files the map indexes');
    await expect(page.getByRole('dialog')).toContainText('The agent did not read or edit this file.');
  });
}
