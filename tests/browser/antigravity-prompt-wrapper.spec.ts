import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect, test } from '@playwright/test';
import { App } from '../../apps/daemon/src/app.ts';
import { startServer, type RunningServer } from './browser-server.ts';
import { createAntigravityAdapter } from '../../packages/adapter-antigravity/src/index.ts';

// Real Antigravity records put the request in <USER_REQUEST> and follow it with <ADDITIONAL_METADATA> (and sometimes
// <USER_SETTINGS_CHANGE> / <SKILL>) blocks. The title, the prompt rail and the turn show only the request.
let dir: string, app: App, server: RunningServer, id: string;
const content = '<USER_REQUEST>\nWrapper stripped needle\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nOpen documents: none\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nmode changed\n</USER_SETTINGS_CHANGE>';
test.beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ag-wrapper-')); app = new App(join(dir, 'store'));
  const journal = join(dir, 'brain', 'synthetic', '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(join(journal, '..'), { recursive: true });
  writeFileSync(journal, JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: '2026-11-13T10:00:00Z', content, tool_calls: [] }) + '\n');
  app.ingest.adapters.splice(app.ingest.adapters.findIndex(a => a.descriptor.id === 'antigravity'), 1, createAntigravityAdapter([dir]));
  id = (await app.ingest.importSource('antigravity', journal)).recordingId;
  server = await startServer({ app, port: 0, token: 'synthetic-ag-wrapper' });
});
test.afterAll(async () => { await server?.close(); await app?.close(); if (dir) { if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw Error('Unsafe scratch cleanup'); rmSync(dir, { recursive: true, force: true }); } });

for (const width of [600, 1440]) {
  test(`Home title, prompt rail and turn show only the Antigravity request at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.route('**/v1/sources', route => route.fulfill({ json: { sources: [], errors: [] } }));
    await page.goto(server.launchUrl);
    await expect(page.locator('.mh-session strong')).toHaveText('Wrapper stripped needle');
    await page.locator('.mh-session-open').click();
    await expect(page.locator('.turn-text')).toHaveText('Wrapper stripped needle');
    await expect(page.getByRole('navigation', { name: 'Prompt positions in history' }).getByRole('button')).toHaveAttribute('aria-label', 'Go to prompt: Wrapper stripped needle');
    const body = await page.locator('body').innerText();
    expect(body).not.toContain('USER_REQUEST');
    expect(body).not.toContain('ADDITIONAL_METADATA');
    expect(body).not.toContain('USER_SETTINGS_CHANGE');
  });
}
