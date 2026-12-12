import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { App } from '../../apps/daemon/src/app.ts';
import { logDir } from '../../apps/daemon/src/diagnostics.ts';
import { openedFolders, startServer, type RunningServer } from './browser-server.ts';

// #603: a session whose read fails shows the failure with Retry and every other session keeps working; Settings opens the
// diagnostics folder (a recorder stands in for the file manager). By default this runs on the synthetic fixtures. With
// DRISHYA_REAL_603=1 it runs on the real Claude Code and Codex journals nearest 20 MB, copied into the scratch home, and
// writes screenshots to .local/603/ (never committed). The browser harness points the harness homes at synthetic ones, so the
// real ones are read from the person's home directly, read-only. Only sizes and id prefixes are printed, never journal content.
const real = process.env.DRISHYA_REAL_603 === '1';
const MB = 1024 * 1024;
let dir: string, app: App, server: RunningServer;
test.beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'drishya-603-ui-')); openedFolders.length = 0; });
test.afterEach(async () => { await server?.close(); await app?.close(); rmSync(dir, { recursive: true, force: true }); });

function nearest(root: string, target: number): string | undefined {
  let best: { path: string; bytes: number } | undefined;
  const walk = (folder: string, depth: number) => {
    let entries: import('node:fs').Dirent[];
    try { entries = readdirSync(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(folder, entry.name);
      if (entry.isDirectory() && depth < 6) walk(path, depth + 1);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const bytes = statSync(path).size;
        if (!best || Math.abs(bytes - target) < Math.abs(best.bytes - target)) best = { path, bytes };
      }
    }
  };
  walk(root, 0);
  return best?.path;
}

const harnesses = [
  { adapter: 'claude-code' as const, fixture: 'fixtures/synthetic/claude/checkout-fix.jsonl', home: () => join(homedir(), '.claude', 'projects'), line: (n: number) => ({ type: 'user', uuid: `u603-${n}`, sessionId: 's603', message: { role: 'user', content: 'x' } }) },
  { adapter: 'codex' as const, fixture: 'fixtures/synthetic/codex/rollout-checkout-review.jsonl', home: () => join(homedir(), '.codex', 'sessions'), line: () => ({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'user_message', message: 'x' } }) },
];

async function shot(page: Page, name: string) {
  if (!real) return;
  mkdirSync(resolve('.local/603'), { recursive: true });
  await page.screenshot({ path: resolve(`.local/603/${name}.png`) });
}

for (const h of harnesses) for (const width of [600, 1440]) test(`${h.adapter}: a failed read shows Retry and recovers; Settings opens the log folder, at ${width} px`, async ({ page }) => {
  test.setTimeout(real ? 240_000 : 60_000);
  const source = real ? nearest(h.home(), 20 * MB) : resolve(h.fixture);
  test.skip(!source, `no real ${h.adapter} journal on this machine`);
  const journal = join(dir, `${basename(source!)}`);
  copyFileSync(source!, journal);
  app = new App(join(dir, 'data'), { ingestWorkers: 1 });
  const other = join(dir, 'other.jsonl');
  copyFileSync(resolve(harnesses[0]!.fixture), other);
  const imported = await app.ingest.importSource(h.adapter, journal);
  const healthy = await app.ingest.importSource('claude-code', other);
  if (real) console.log(`${h.adapter} ${basename(source!).slice(0, 8)}: ${(statSync(source!).size / MB).toFixed(1)} MB, ${app.store.countObservations(imported.recordingId)} observations, ${width} px`);
  server = await startServer({ app, port: 0, watchRoots: [] });
  await page.route('**/v1/sources', (route) => route.fulfill({ json: { sources: [], errors: [] } }));
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${server.url}/?experience=modern#token=${server.token}`);
  const browse = page.getByRole('button', { name: /^Browse \d+ sessions?/ });
  if (await browse.count()) await browse.click();
  await expect(page.getByRole('heading', { name: 'All sessions' })).toBeVisible();
  const retry = page.getByRole('button', { name: /^Retry reading this session/ });
  await expect(retry).toHaveCount(0);

  // The page is open when the next read of this session fails in its worker, as a throwing parser or a killed worker
  // would. (Opening a session reads it again, so the failure is made once the list is on screen.)
  appendFileSync(journal, `${JSON.stringify(h.line(1))}\n`);
  await app.ingestPool!.failNextRead(imported.recordingId, 'parser exploded');
  await expect(app.ingest.sync(imported.recordingId)).rejects.toThrow('parser exploded');
  expect(app.ingest.health(imported.recordingId).state).toBe('failed');
  expect(app.ingest.health(healthy.recordingId).state).not.toBe('failed');
  await page.getByRole('button', { name: 'Refresh sessions', exact: true }).click();
  await expect(retry).toHaveCount(1); // only the failed session, the other keeps its normal row
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await retry.scrollIntoViewIfNeeded();
  await shot(page, `ui-${h.adapter}-${width}-failed`);
  await retry.click();
  await expect(retry).toHaveCount(0);
  expect(app.ingest.health(imported.recordingId).state).not.toBe('failed');
  await shot(page, `ui-${h.adapter}-${width}-recovered`);

  await page.getByRole('button', { name: 'Workspace settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Privacy', exact: true }).click();
  const row = page.locator('.diagnostics-setting');
  await expect(row).toContainText(logDir(app.store.dataDir));
  await expect(row).toContainText('Nothing is sent anywhere');
  await shot(page, `ui-${h.adapter}-${width}-settings`);
  await row.getByRole('button', { name: 'Open log folder' }).click();
  await expect.poll(() => openedFolders.length).toBe(1);
  expect(openedFolders).toEqual([logDir(app.store.dataDir)]);
  void readFileSync; void writeFileSync;
});
