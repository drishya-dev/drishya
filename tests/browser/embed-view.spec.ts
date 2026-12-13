import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { App } from '../../apps/daemon/src/app.ts';
import { EmbedCodes } from '../../apps/daemon/src/embed-auth.ts';
import { startServer, type RunningServer } from '../../apps/daemon/src/server.ts';

// EMBED refined: the agent (or `drishya embed`) opens one session in its app's side pane. The pane gets the ordinary session
// view for that one session, usable from the 360 px embed minimum up, and the one-use launch code never stays anywhere.
let dir: string, app: App, server: RunningServer, claude: string, codex: string, journal: string;
const codes = new EmbedCodes();
test.beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-embed-view-'));
  app = new App(join(dir, 'store'));
  journal = join(dir, 'embed-live.jsonl');
  copyFileSync(resolve('fixtures/synthetic/claude/checkout-fix.jsonl'), journal);
  claude = (await app.ingest.importSource('claude-code', journal)).recordingId;
  codex = (await app.ingest.importSource('codex', resolve('fixtures/synthetic/codex/rollout-checkout-review.jsonl'))).recordingId;
  server = await startServer({ app, port: 0, embedCodes: codes });
});
test.afterAll(async () => {
  await server?.close(); await app?.close();
  if (dir) { if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unsafe temporary path'); rmSync(dir, { recursive: true, force: true }); }
});

const launch = (id: string) => `${server.url}/?embed=1&recording=${id}&motion=0#launch=${codes.mint(id)}`;
async function openPane(page: Page, id: string, width: number) {
  await page.setViewportSize({ width, height: 800 });
  await page.goto(launch(id));
  await expect(page.getByRole('region', { name: 'Session work' })).toBeVisible();
}
/** Nothing the page can read still holds a launch code once the pane is open. */
async function codeGone(page: Page) {
  expect(page.url()).not.toContain('launch=');
  expect(page.url()).not.toContain('recording=');
  const kept = await page.evaluate(() => [location.href, document.documentElement.outerHTML, JSON.stringify(localStorage), JSON.stringify(sessionStorage), history.length > 0 ? String(history.state) : ''].join('\n'));
  expect(/launch=|[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/.test(kept.replace(/rec_[a-f0-9]+/g, ''))).toBe(false);
}

for (const width of [360, 600, 1440]) {
  test(`a pane opens one session on Conversation, without Home or page scroll, at ${width} px`, async ({ page }) => {
    for (const id of [claude, codex]) {
      await openPane(page, id, width);
      expect(page.url()).toBe(`${server.url}/?embed=1#/r/${id}`);
      await codeGone(page);
      expect(await page.evaluate(() => document.documentElement.dataset.embed)).toBe('1');
      const conversation = page.getByRole('group', { name: 'Read the session as' }).getByRole('button', { name: 'Conversation' });
      if (await conversation.isVisible()) await expect(conversation).toHaveAttribute('aria-pressed', 'true');
      // The brand is not a way to the session library here.
      await expect(page.getByRole('button', { name: 'Drishya' })).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      // The pane watches. Typing happens in the agent's own app, so there is no composer and no workspace-reading grant.
      await expect(page.getByRole('status').filter({ hasText: "Type in your agent's app to continue" })).toBeVisible();
      await expect(page.getByLabel('Prompt for selected harness session')).toHaveCount(0);
      await expect(page.getByPlaceholder(/Ask your agent/)).toHaveCount(0);
      await expect(page.getByText('Enable workspace reading')).toHaveCount(0);
      // Back, a stray route or a Home command all land on the same session.
      await page.evaluate(() => { location.hash = '#/'; });
      await expect(page).toHaveURL(`${server.url}/?embed=1#/r/${id}`);
      await expect(page.locator('.home')).toHaveCount(0);
      await expect(page.getByRole('region', { name: 'Session work' })).toBeVisible();
    }
  });
}

test('a used or replayed link explains itself instead of opening Home', async ({ browser, page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const url = launch(claude);
  await page.goto(url);
  await expect(page.getByRole('region', { name: 'Session work' })).toBeVisible();
  const fresh = await browser.newContext({ viewport: { width: 360, height: 800 } });
  const other = await fresh.newPage();
  await other.goto(url);
  await expect(other.getByRole('heading', { name: 'This link has been used' })).toBeVisible();
  expect(other.url()).not.toContain('launch=');
  await expect(other.locator('.home')).toHaveCount(0);
  await fresh.close();
});

test('a pane for a session that is not here says so', async ({ page }) => {
  await openPane(page, claude, 600);
  await page.goto(`${server.url}/?embed=1&motion=0#/r/rec_0000000000000000`);
  await expect(page.getByRole('heading', { name: 'This session is not here' })).toBeVisible();
});

test('live work reaches an open pane at 360 px', async ({ page }) => {
  app.ingest.startLive(claude);
  await openPane(page, claude, 360);
  const marker = 'Embedded pane live marker sentence.';
  await expect(page.getByText(marker)).toHaveCount(0);
  appendFileSync(journal, JSON.stringify({ cwd: dir, sessionId: 'embed-live', timestamp: '2026-11-18T09:00:00Z', type: 'assistant', uuid: 'embed-live-1', message: { id: 'm-embed-live-1', role: 'assistant', content: [{ type: 'text', text: marker }] } }) + '\n');
  await expect(page.getByText(marker)).toBeVisible({ timeout: 20_000 });
});

// A launcher on this computer (the hook of `/drishya`) asks the running Drishya to show another session in the pane that is
// already open: no model, no new link. The event names one recording of this data folder and carries no credential.
test('an open pane switches to another session when a launcher asks, and never to one outside this data folder', async ({ page }) => {
  const { createClaim } = await import('../../apps/daemon/src/embed-private.ts');
  const ask = async (sessionId: string) => {
    const claim = await createClaim(app.store.dataDir);
    try {
      const res = await fetch(`${server.url}/v1/embed/open`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ claim: claim.nonce, switch: true, sessionId }) });
      return (await res.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>).find((r) => r.result || r.error);
    } finally { await claim.release(); }
  };
  await openPane(page, claude, 600);
  expect((await ask(codex))?.result).toMatchObject({ switched: 1, recordingId: codex });
  await expect(page).toHaveURL(`${server.url}/?embed=1#/r/${codex}`);
  await expect(page.getByRole('region', { name: 'Session work' })).toBeVisible();
  await codeGone(page);
  // Back to the first one, then a session this data folder does not have: the pane stays where it is.
  expect((await ask(claude))?.result).toMatchObject({ switched: 1, recordingId: claude });
  await expect(page).toHaveURL(`${server.url}/?embed=1#/r/${claude}`);
  expect((await ask('rec_00000000deadbeef'))?.error).toMatchObject({ code: 'SESSION_NOT_FOUND' });
  await expect(page).toHaveURL(`${server.url}/?embed=1#/r/${claude}`);
  await page.close();
  // With no pane connected, nobody is told.
  await expect.poll(async () => (await ask(claude))?.result?.switched).toBe(0);
});

// A pane the person opened once is remembered (read-only): the same tab at the same address signs in again after Drishya
// restarted, with no new link, and a session a launcher left for it while it was away is the one it shows.
test('a remembered pane tab signs in silently after a restart and takes the session left for it; it can only read', async ({ browser }) => {
  const { createClaim } = await import('../../apps/daemon/src/embed-private.ts');
  const { PaneGrants, paneGrantsPath } = await import('../../apps/daemon/src/pane-grants.ts');
  const { existsSync, readFileSync } = await import('node:fs');
  const first = await startServer({ app, port: 0, embedCodes: new EmbedCodes() });
  const port = Number(new URL(first.url).port);
  const context = await browser.newContext({ viewport: { width: 600, height: 800 } });
  const page = await context.newPage();
  let second: RunningServer | undefined;
  try {
    // First open: the one-use link, as always. It also remembers this pane.
    const codes1 = new EmbedCodes();
    await first.close();
    const one = await startServer({ app, port, embedCodes: codes1 });
    await page.goto(`${one.url}/?embed=1&recording=${claude}&motion=0#launch=${codes1.mint(claude)}`);
    await expect(page.getByRole('region', { name: 'Session work' })).toBeVisible();
    const grants = new PaneGrants(app.store.dataDir);
    expect(grants.count()).toBeGreaterThan(0);
    // Only the hash is at rest: the cookie value is nowhere in the folder's files.
    const cookie = (await context.cookies()).find((c) => c.name === 'drishya_pane')!;
    expect(cookie.httpOnly).toBe(true); expect(cookie.sameSite).toBe('Strict'); expect(cookie.value).toMatch(/^[a-f0-9]{64}$/);
    expect(readFileSync(paneGrantsPath(app.store.dataDir), 'utf8')).not.toContain(cookie.value);
    await one.close();

    // Drishya restarts on the same port: every in-memory session is gone. The saved tab reloads and signs in with its grant.
    second = await startServer({ app, port, embedCodes: new EmbedCodes() });
    const denied: string[] = [];
    page.on('response', (r) => { if (r.status() === 403) denied.push(r.url()); });
    await page.reload();
    await expect(page.getByRole('region', { name: 'Session work' })).toBeVisible();
    await expect(page).toHaveURL(`${second.url}/?embed=1#/r/${claude}`);
    await page.waitForTimeout(1500);
    // Saving where the person was working is a write; a remembered pane never does it, and the viewer does not need it.
    expect(denied.filter((u) => !u.endsWith('/v1/working-locations')), 'the viewer needs nothing a remembered pane may not call').toEqual([]);
    // Read-only: with only the grant (the session cookie died with the old process), nothing that acts is allowed.
    const verdicts = await page.evaluate(async (id) => {
      const call = async (method: string, path: string) => (await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' })).status;
      return [
        await call('GET', '/v1/recordings'),
        await call('POST', `/v1/recordings/${id}/controller/prompt`),
        await call('POST', `/v1/recordings/${id}/controller/approval`),
        await call('POST', `/v1/recordings/${id}/workspace/approve`),
        await call('GET', `/v1/recordings/${id}/export`),
        await call('GET', '/v1/pane-grants'),
        await call('POST', '/v1/import'),
        await call('GET', '/v1/sources'),
        await call('DELETE', `/v1/recordings/${id}`),
      ];
    }, claude);
    expect(verdicts[0]).toBe(200);
    expect(verdicts.slice(1)).toEqual([403, 403, 403, 403, 403, 403, 403, 403]);
    denied.length = 0; // those were this test's own probes

    // A launcher leaves a session for it while no pane is connected: the pane that comes back lands on it.
    await page.close();
    await expect.poll(() => second!.activity().viewers).toBe(0); // no pane is connected
    const claim = await createClaim(app.store.dataDir);
    try {
      const res = await fetch(`${second.url}/v1/embed/open`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ claim: claim.nonce, switch: true, sessionId: codex }) });
      expect(JSON.parse((await res.text()).trim().split('\n').pop()!).result).toMatchObject({ switched: 0, recordingId: codex });
    } finally { await claim.release(); }
    const back = await context.newPage();
    back.on('response', (r) => { if (r.status() === 403) denied.push(r.url()); });
    await back.goto(`${second.url}/?embed=1&motion=0`);
    await expect(back).toHaveURL(`${second.url}/?embed=1#/r/${codex}`);
    await expect(back.getByRole('region', { name: 'Session work' })).toBeVisible();
    await back.waitForTimeout(1500);
    expect(denied.filter((u) => !u.endsWith('/v1/working-locations'))).toEqual([]);
    // It was handed over once: the next tab does not get it again.
    await back.goto(`${second.url}/?embed=1&motion=0#/r/${claude}`);
    await expect(back).toHaveURL(`${second.url}/?embed=1#/r/${claude}`);

    // Revoking it (from Settings, with a full session) ends it: the same cookie now signs nothing in.
    const stranger = await browser.newContext();
    const sp = await stranger.newPage();
    const codes3 = new EmbedCodes(); await second.close();
    second = await startServer({ app, port, embedCodes: codes3 });
    await sp.goto(`${second.url}/?embed=1&recording=${claude}&motion=0#launch=${codes3.mint(claude)}`);
    await expect(sp.getByRole('region', { name: 'Session work' })).toBeVisible();
    const id = grants.list().at(-1)!.id;
    await sp.evaluate(async (grant) => { await fetch(`/v1/pane-grants/${grant}`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}' }); }, id);
    expect(grants.list().some((g) => g.id === id)).toBe(false);
    await stranger.close();
    // A browser with no grant and no link says how to open it, calmly.
    const fresh = await browser.newContext();
    const fp = await fresh.newPage();
    await fp.goto(`${second.url}/?embed=1&motion=0`);
    await expect(fp.getByRole('heading', { name: 'This link has been used' })).toBeVisible();
    await expect(fp.getByText('drishya setup --pane-link')).toBeVisible();
    await fresh.close();
    expect(existsSync(paneGrantsPath(app.store.dataDir))).toBe(true);
  } finally {
    await second?.close().catch(() => undefined);
    await context.close();
  }
});

test('Settings lists the remembered panes and revokes one', async ({ page }) => {
  const { PaneGrants } = await import('../../apps/daemon/src/pane-grants.ts');
  const grants = new PaneGrants(app.store.dataDir);
  grants.revokeAll();
  const res = await fetch(`${server.url}/v1/embed/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: codes.mint(claude), recordingId: claude }) });
  expect(res.status).toBe(200);
  expect(grants.count()).toBe(1);
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.route('**/v1/sources', (route) => route.fulfill({ json: { sources: [], errors: [] } }));
  await page.goto(`${server.url}/?experience=modern#token=${server.token}`);
  await page.getByRole('button', { name: 'Workspace settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Privacy', exact: true }).click();
  const list = page.locator('.pane-grants-settings');
  await expect(list.getByRole('heading', { name: 'Remembered panes' })).toBeVisible();
  await expect(list.getByText(/Last used/)).toBeVisible();
  await list.getByRole('button', { name: 'Revoke remembered pane 1' }).click();
  await expect(list).toHaveCount(0); // nothing left to manage: the section is gone
  expect(grants.count()).toBe(0);
});

test('a pane opened at the bare address shows the newest session, or a calm line when there is none, never an error', async ({ page, browser }) => {
  // A signed-in pane (it redeemed a link once), then the same tab at /?embed=1 with no session in the address.
  await openPane(page, claude, 600);
  const newest = app.store.listRecordings().reduce((a, b) => (Date.parse(b.lastSourceTime ?? b.updatedAt) > Date.parse(a.lastSourceTime ?? a.updatedAt) ? b : a));
  await page.goto(`${server.url}/?embed=1&motion=0`);
  await expect(page).toHaveURL(`${server.url}/?embed=1#/r/${newest.id}`);
  await expect(page.getByRole('region', { name: 'Session work' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'This session is not here' })).toHaveCount(0);
  // A session that is named and not here is still said to be missing.
  await page.goto(`${server.url}/?embed=1&motion=0#/r/rec_00000000deadbeef`);
  await expect(page.getByRole('heading', { name: 'This session is not here' })).toBeVisible();

  // A Drishya with no sessions at all: one calm line, with the way to get one.
  const emptyDir = mkdtempSync(join(tmpdir(), 'drishya-embed-empty-'));
  const emptyApp = new App(join(emptyDir, 'store'));
  const emptyCodes = new EmbedCodes();
  const empty = await startServer({ app: emptyApp, port: 0, embedCodes: emptyCodes });
  const context = await browser.newContext({ viewport: { width: 600, height: 800 } });
  try {
    const p = await context.newPage();
    // Sign in the way a remembered pane would: a session cookie from a real exchange needs a recording, so use the server token.
    await p.goto(`${empty.url}/?embed=1&motion=0#token=${empty.token}`);
    await expect(p.getByRole('heading', { name: 'No sessions yet' })).toBeVisible();
    await expect(p.getByText('/drishya').first()).toBeVisible();
    await expect(p.getByRole('heading', { name: 'This session is not here' })).toHaveCount(0);
  } finally {
    await context.close(); await empty.close(); await emptyApp.close();
    if (!resolve(emptyDir).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unsafe temporary path');
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

// FILES (#602) meets the pane: the tree lists the folder on disk in the ordinary view. A pane reads captured sessions only
// (a returning tab is refused the listing), so it says what the session touched even when reading access is remembered.
test('a pane lists what the session touched, never the folder on disk, even with workspace reading enabled', async ({ page }) => {
  const root = join(dir, 'repo');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, 'untouched.ts'), 'export const b = 2;\n');
  const rows = [
    { type: 'assistant', uuid: 'a1', sessionId: 'embed-files', cwd: root, message: { content: [{ type: 'tool_use', id: 'read1', name: 'Read', input: { file_path: join(root, 'src', 'a.ts') } }] } },
    { type: 'user', uuid: 'r1', sessionId: 'embed-files', cwd: root, message: { content: [{ type: 'tool_result', tool_use_id: 'read1', content: '     1\t// captured' }] } },
  ];
  const source = join(dir, 'embed-files.jsonl');
  writeFileSync(source, rows.map((row, i) => JSON.stringify({ ...row, timestamp: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString() })).join('\n') + '\n');
  const id = (await app.ingest.importSource('claude-code', source)).recordingId;
  await page.goto(server.launchUrl);
  await expect(page.locator('.home')).toBeVisible();
  expect((await page.request.post(`${server.url}/v1/recordings/${id}/workspace/approve`, { data: { remember: false } })).ok()).toBe(true);
  await openPane(page, id, 1440);
  const asked: string[] = [];
  page.on('request', (r) => { if (/\/workspace\/(folder|find|present)/.test(r.url())) asked.push(r.url()); });
  const toggle = page.getByRole('button', { name: 'Show files', exact: true });
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await expect(page.locator('.folder-explorer .files-caption')).toHaveText('Files this session touched');
  await expect(page.getByRole('tree', { name: 'Workspace files' }).getByRole('treeitem', { name: 'src', exact: true })).toBeVisible();
  await expect(page.getByRole('treeitem', { name: /untouched\.ts/ })).toHaveCount(0);
  expect(asked).toEqual([]);
});
