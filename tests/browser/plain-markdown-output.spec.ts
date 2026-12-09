import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect, test } from '@playwright/test';
import { App } from '../../apps/daemon/src/app.ts';
import { startServer, type RunningServer } from './browser-server.ts';
import { createAntigravityAdapter } from '../../packages/adapter-antigravity/src/index.ts';

// #589: Markdown in a web or tool result is read as Markdown, the Antigravity runner's timestamp lines stay out of the
// reading (Original keeps them), and a lowercase `query` argument still titles the search.
let root: string, app: App, server: RunningServer, agId: string, ccId: string;
const step = (n: number, type: string, content: string, calls: unknown[] = []) => ({ step_index: n, source: 'MODEL', type, status: 'DONE', created_at: '2026-11-13T10:00:00Z', content, tool_calls: calls, thinking: '' });
const header = 'Created At: 2026-11-13T10:00:00Z\nCompleted At: 2026-11-13T10:00:02Z\n';
const markdown = '## Findings\n\n- **Bold** point with `code`\n- [A link](https://example.com/docs)\n\n```json\n{"ok": true}\n```';

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'plain-markdown-')); app = new App(join(root, 'store'));
  const logs = join(root, 'brain', 'synthetic', '.system_generated', 'logs'); mkdirSync(logs, { recursive: true });
  const rows = [
    { ...step(0, 'USER_INPUT', '<USER_REQUEST>Search and fetch</USER_REQUEST>'), source: 'USER_EXPLICIT' },
    step(1, 'PLANNER_RESPONSE', '', [{ name: 'search_web', args: { query: '"lowercase needle"' } }]),
    step(2, 'SEARCH_WEB', `${header}${header}${markdown}`),
    step(3, 'PLANNER_RESPONSE', '', [{ name: 'read_url_content', args: { Url: '"https://example.com/docs"' } }]),
    step(4, 'READ_URL_CONTENT', `${header}\n${markdown}`),
  ];
  const path = join(logs, 'transcript.jsonl'); writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  app.ingest.adapters.splice(app.ingest.adapters.findIndex(a => a.descriptor.id === 'antigravity'), 1, createAntigravityAdapter([root]));
  agId = (await app.ingest.importSource('antigravity', path)).recordingId;

  const base = { sessionId: 'plain-markdown-cc', timestamp: '2026-11-13T10:00:00Z', cwd: root };
  const ccRows = [
    { ...base, type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'm1', name: 'mcp__docs__fetch', input: { topic: 'x' } }] } },
    { ...base, type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'm1', content: markdown }] } },
    { ...base, type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: [{ type: 'tool_use', id: 's1', name: 'Bash', input: { command: 'echo done' } }] } },
    { ...base, type: 'user', uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 's1', content: markdown }] }, toolUseResult: { stdout: markdown, stderr: '' } },
  ];
  const ccPath = join(root, 'cc.jsonl'); writeFileSync(ccPath, ccRows.map(row => JSON.stringify(row)).join('\n') + '\n');
  ccId = (await app.ingest.importSource('claude-code', ccPath)).recordingId;
  server = await startServer({ app, port: 0, token: 'synthetic-plain-markdown' });
});
test.afterAll(async () => { await server?.close(); await app?.close(); if (root) { if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw Error('Unsafe scratch cleanup'); rmSync(root, { recursive: true, force: true }); } });

for (const width of [600, 1440]) {
  test(`Antigravity search and fetch read as Markdown without runner headers at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 }); await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('**/v1/sources', route => route.fulfill({ json: { sources: [], errors: [] } }));
    await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
    await page.goto(`${server.url}/?motion=0#/r/${agId}`); await expect(page.locator('.history')).toBeVisible();
    const ops = app.projection(agId).operations.filter(o => o.detail.kind === 'web');
    expect(ops).toHaveLength(2);
    const search = page.locator(`[data-op-id="${ops[0]!.id}"]`);
    await expect(search).toContainText('Web search “lowercase needle”');
    for (const op of ops) {
      const card = page.locator(`[data-op-id="${op.id}"]`);
      await card.focus(); await page.keyboard.press('Enter');
      const markdownBody = card.locator('.tool-markdown').first();
      await expect(markdownBody).toBeVisible();
      await expect(markdownBody.locator('h2')).toHaveText('Findings');
      await expect(markdownBody.locator('strong')).toHaveText('Bold');
      await expect(markdownBody).toContainText('"ok": true'); await expect(markdownBody).not.toContainText('```');
      await expect(card).not.toContainText('Created At');
      await expect(card).not.toContainText('Completed At');
      expect(await markdownBody.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      // One Original switch on the card, the existing one in the result header, and it drives this reading.
      await expect(card.getByRole('button', { name: 'Original', exact: true })).toHaveCount(1);
      await card.locator('.web-reading-meta .original-toggle').click();
      await expect(card.locator('.web-original-text')).toContainText('Created At: 2026-11-13T10:00:00Z');
      await expect(card.locator('.web-original-text')).toContainText('## Findings');
      await expect(card.locator('.tool-markdown')).toHaveCount(0);
      await card.locator('.web-reading-meta .original-toggle').click();
      await expect(card.locator('.tool-markdown h2')).toHaveText('Findings');
      await page.keyboard.press('Escape');
    }
  });

  test(`MCP Markdown is read as Markdown and shell output is not at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 }); await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('**/v1/sources', route => route.fulfill({ json: { sources: [], errors: [] } }));
    await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
    await page.goto(`${server.url}/?motion=0#/r/${ccId}`); await expect(page.locator('.history')).toBeVisible();
    const ops = app.projection(ccId).operations;
    const mcp = page.locator(`[data-op-id="${ops.find(o => o.detail.kind === 'mcp')!.id}"]`);
    await mcp.focus(); await page.keyboard.press('Enter');
    await expect(mcp.locator('.tool-markdown h2')).toHaveText('Findings');
    // The result has one Original switch (the input panel above it has its own).
    await expect(mcp.locator('.stored-tool-result').getByRole('button', { name: 'Original', exact: true })).toHaveCount(1);
    const shell = page.locator(`[data-op-id="${ops.find(o => o.detail.kind === 'shell')!.id}"]`);
    await shell.focus(); await page.keyboard.press('Enter');
    await expect(shell).toContainText('## Findings');
    await expect(shell.locator('.tool-markdown')).toHaveCount(0);
  });
}
