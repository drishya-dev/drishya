import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect, test, type Locator } from '@playwright/test';
import { App } from '../../apps/daemon/src/app.ts';
import { startServer, type RunningServer } from './browser-server.ts';
import { createAntigravityAdapter } from '../../packages/adapter-antigravity/src/index.ts';

// #588: one number column per row. Harness-printed numbers (Antigravity "N: ", a command's `nl -ba`) are not a second gutter,
// and a newly created file has no empty "old" column beside its numbers.
let root: string, app: App, server: RunningServer, agId: string, ccId: string;
const step = (n: number, type: string, content: string, calls: unknown[] = []) => ({ step_index: n, source: 'MODEL', type, status: 'DONE', created_at: '2026-11-13T10:00:00Z', content, tool_calls: calls, thinking: '' });

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'line-columns-')); app = new App(join(root, 'store'));
  const logs = join(root, 'brain', 'synthetic', '.system_generated', 'logs'); mkdirSync(logs, { recursive: true });
  const rows = [
    { ...step(0, 'USER_INPUT', '<USER_REQUEST>Read and create files</USER_REQUEST>'), source: 'USER_EXPLICIT' },
    step(1, 'PLANNER_RESPONSE', '', [{ name: 'view_file', args: { AbsolutePath: '"/repo/src/guard.ts"', StartLine: '2', EndLine: '4' } }]),
    step(2, 'VIEW_FILE', 'Showing lines 2-4 of 9\n2: const guard = 1;\n3:   const indented = 2;\n4: // 7: not a number column'),
    step(3, 'PLANNER_RESPONSE', '', [{ name: 'write_to_file', args: { TargetFile: '"/repo/src/created.ts"', CodeContent: '"export const created = 1;\\nexport const second = 2;"' } }]),
    step(4, 'CODE_ACTION', 'Created file /repo/src/created.ts'),
  ];
  const path = join(logs, 'transcript.jsonl'); writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  app.ingest.adapters.splice(app.ingest.adapters.findIndex(a => a.descriptor.id === 'antigravity'), 1, createAntigravityAdapter([root]));
  agId = (await app.ingest.importSource('antigravity', path)).recordingId;

  const base = { sessionId: 'line-columns-cc', timestamp: '2026-11-13T10:00:00Z', cwd: root };
  const nl = '    10\tconst a = 1;\n    11\t\n    12\t  const b = 2;\n';
  const ccRows = [
    { ...base, type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'Bash', input: { command: 'nl -ba src/numbered.ts' } }] } },
    { ...base, type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: nl }] }, toolUseResult: { stdout: '    10\tconst a = 1;\n    11\t\n    12\t  const b = 2;\n', stderr: '' } },
    { ...base, type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: join(root, 'fresh.ts'), content: 'export const fresh = 1;\nexport const more = 2;\n' } }] } },
    { ...base, type: 'user', uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'ok' }] }, toolUseResult: { type: 'create', filePath: join(root, 'fresh.ts'), content: 'export const fresh = 1;\nexport const more = 2;\n', structuredPatch: [], originalFile: null } },
  ];
  const ccPath = join(root, 'cc.jsonl'); writeFileSync(ccPath, ccRows.map(row => JSON.stringify(row)).join('\n') + '\n');
  ccId = (await app.ingest.importSource('claude-code', ccPath)).recordingId;
  server = await startServer({ app, port: 0, token: 'synthetic-line-columns' });
});
test.afterAll(async () => { await server?.close(); await app?.close(); if (root) { if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw Error('Unsafe scratch cleanup'); rmSync(root, { recursive: true, force: true }); } });

const rowsOf = async (code: Locator) => code.locator('.ln').evaluateAll(rows => rows.map(row => ({ numbers: [...row.querySelectorAll('.ln-no')].map(n => n.textContent ?? ''), text: row.querySelector('.ln-tx')?.textContent ?? '' })));

for (const width of [600, 1440]) {
  test(`Antigravity read and create show one number column at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 }); await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('**/v1/sources', route => route.fulfill({ json: { sources: [], errors: [] } }));
    await page.goto(server.launchUrl); await expect(page.locator(".home")).toBeVisible(); await page.goto(`${server.url}/?motion=0#/r/${agId}`); await expect(page.locator('.history')).toBeVisible();
    const op = app.projection(agId).operations;
    const read = page.locator(`[data-op-id="${op.find(o => o.detail.kind === 'read')!.id}"]`);
    await read.scrollIntoViewIfNeeded();
    const code = read.locator('.code').first(); await expect(code).toBeVisible();
    expect(await rowsOf(code)).toEqual([
      { numbers: ['2'], text: 'const guard = 1;' },
      { numbers: ['3'], text: '  const indented = 2;' },
      { numbers: ['4'], text: '// 7: not a number column' },
    ]);
    const create = page.locator(`[data-op-id="${op.find(o => o.detail.kind === 'edit')!.id}"]`);
    await create.scrollIntoViewIfNeeded();
    const diff = create.locator('.code.diff').first(); await expect(diff).toBeVisible();
    expect((await rowsOf(diff)).map(r => r.numbers)).toEqual([['1'], ['2']]);
  });

  test(`Claude Code numbered shell read and created file show one number column at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 }); await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('**/v1/sources', route => route.fulfill({ json: { sources: [], errors: [] } }));
    await page.goto(server.launchUrl); await expect(page.locator(".home")).toBeVisible(); await page.goto(`${server.url}/?motion=0#/r/${ccId}`); await expect(page.locator('.history')).toBeVisible();
    const op = app.projection(ccId).operations;
    const read = page.locator(`[data-op-id="${op.find(o => o.detail.kind === 'read')!.id}"]`);
    await read.focus(); await page.keyboard.press('Enter');
    const code = read.locator('.code').filter({ hasText: 'const a = 1;' }).last(); await expect(code).toBeVisible();
    expect(await rowsOf(code)).toEqual([
      { numbers: ['10'], text: 'const a = 1;' },
      { numbers: ['11'], text: '' },
      { numbers: ['12'], text: '  const b = 2;' },
    ]);
    const create = page.locator(`[data-op-id="${op.find(o => o.detail.kind === 'edit')!.id}"]`);
    await create.focus(); await page.keyboard.press('Enter');
    const diff = create.locator('.code.diff').first(); await expect(diff).toBeVisible();
    expect((await rowsOf(diff)).every(r => r.numbers.length === 1)).toBe(true);
  });
}
