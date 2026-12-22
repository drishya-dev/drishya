import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { App } from '../../apps/daemon/src/app.ts';
import { startServer, type RunningServer } from './browser-server.ts';
import { writeLongSession } from './conversation-fixture.ts';

// A middle-sized session (about 3,000 observations) loads a part at a time like a very large one: the newest work first,
// earlier parts when the reader gets there. Nothing about the reader's place may change while parts arrive or fail.
const TURNS = 200;
let dir: string, journal: string, app: App, server: RunningServer, id: string;

// Each test has its own store: Drishya remembers where a reader stopped in a session and opens it there again.
test.beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-parts-'));
  journal = writeLongSession(dir, 'parts-first', TURNS);
  app = new App(join(dir, 'store'));
  id = (await app.ingest.importSource('claude-code', journal)).recordingId;
  server = await startServer({ app, port: 0, token: 'synthetic-parts-first' });
});
test.afterEach(async () => {
  await server?.close(); await app?.close();
  if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unsafe scratch directory');
  rmSync(dir, { recursive: true, force: true });
});

async function open(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(() => {
    // Every passage that is ever mounted with its content, however briefly.
    const seen = ((window as unknown as { __mounted: Set<string> }).__mounted = new Set<string>());
    new MutationObserver(() => { for (const slot of document.querySelectorAll<HTMLElement>('.passage-slot:not([data-unloaded])')) if (slot.textContent) seen.add(slot.textContent.slice(0, 400)); })
      .observe(document, { childList: true, subtree: true });
  });
  await page.goto(server.launchUrl);
  await expect(page.locator('.home')).toBeVisible();
  const asked: { start?: number }[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    expect(path.endsWith('/projection'), 'the whole history is never downloaded').toBe(false);
    if (path.endsWith('/history')) asked.push(request.postDataJSON());
  });
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);
  await expect(page.locator('.history')).toContainText(`Message ${TURNS - 1}-b: finished part ${TURNS - 1}.`);
  return asked;
}
/** The first passage in view and its distance from the top: the reader's place. */
const place = (page: Page) => page.locator('.history').evaluate(el => {
  const top = el.getBoundingClientRect().top;
  const slot = [...el.querySelectorAll<HTMLElement>('.passage-slot')].find(node => node.getBoundingClientRect().bottom > top + 1)!;
  return { id: slot.dataset.passageId, offset: Math.round(slot.getBoundingClientRect().top - top) };
});
const settle = async (page: Page) => { let last = ''; await expect.poll(async () => { const now = JSON.stringify(await place(page)), same = now === last; last = now; return same; }, { intervals: [250] }).toBe(true); };
async function scrollBack(page: Page, notches: number) {
  await page.locator('.history').hover({ position: { x: 5, y: 300 } });
  for (let i = 0; i < notches; i++) { await page.mouse.wheel(0, -500); await page.waitForTimeout(30); }
}

for (const width of [1440, 600]) test(`opens on the newest work without drawing or asking for the oldest at ${width}px`, async ({ page }) => {
  const asked = await open(page, width);
  await settle(page);
  expect(asked.length).toBeGreaterThan(0);
  expect(asked.filter(query => query.start === 0)).toEqual([]);
  const mounted = await page.evaluate(() => [...(window as unknown as { __mounted: Set<string> }).__mounted].join('\n'));
  expect(mounted).not.toContain('Prompt 0:');
  expect(mounted).not.toContain('Message 0-a');
});

test('earlier parts join above the reader, and new work never moves them', async ({ page }) => {
  const asked = await open(page, 1440);
  const box = page.getByRole('textbox').first();
  await scrollBack(page, 60);
  await expect(page.locator('.history .passage-slot[data-unloaded]')).toHaveCount(0);
  expect(asked.some(query => query.start !== undefined)).toBe(true);
  await settle(page);
  const before = await place(page);
  if (await box.isVisible()) await box.fill('a draft being typed');
  // The agent goes on working while the reader is in the middle of the session.
  for (let n = 0; n < 4; n++) {
    appendFileSync(journal, JSON.stringify({ cwd: dir, sessionId: 'parts-first', timestamp: new Date(Date.UTC(2026, 10, 14, 9, 0, n)).toISOString(), type: 'assistant', uuid: `late${n}`, message: { id: `mlate${n}`, role: 'assistant', content: [{ type: 'text', text: `Late work ${n}.` }] } }) + '\n');
    const landed = page.waitForResponse(response => response.url().endsWith('/history'));
    await app.ingest.sync(id);
    await landed;
    await page.waitForTimeout(100);
    expect(await place(page)).toEqual(before);
  }
  if (await box.isVisible()) await expect(box).toHaveValue('a draft being typed');
  // Coming back opens that same place first, not the newest work and not the beginning.
  await page.waitForTimeout(600);
  asked.length = 0;
  await page.reload();
  await expect(page.locator(`.history .passage-slot[data-passage-id="${before.id}"]:not([data-unloaded])`)).toBeInViewport();
  await settle(page);
  expect((await place(page)).id).toBe(before.id);
  expect(asked[0]?.start).toBeGreaterThan(0);
});

test('a part that fails keeps the page and the place, and loads by itself when the daemon is back', async ({ page }) => {
  await open(page, 1440);
  await scrollBack(page, 8);
  await settle(page);
  let refused = 0;
  await page.route('**/history', route => { refused++; return route.abort('connectionrefused'); });
  await scrollBack(page, 60);
  await expect(page.getByRole('alert').filter({ hasText: 'History update failed' })).toBeVisible();
  expect(refused).toBeGreaterThan(0);
  await settle(page);
  expect(refused).toBeLessThan(80); // one try for each new part the reader reaches, never a loop
  const quiet = refused;
  await page.waitForTimeout(1000);
  expect(refused).toBe(quiet);
  const before = await place(page);
  await page.unroute('**/history');
  await page.evaluate(() => window.dispatchEvent(new Event('online'))); // the change stream connects again
  await expect(page.getByRole('alert').filter({ hasText: 'History update failed' })).toHaveCount(0);
  await expect(page.locator('.history .passage-slot[data-unloaded]')).toHaveCount(0);
  expect((await place(page)).id).toBe(before.id);
});

test('stepping a replay back never blanks the page or takes the focus from the timeline', async ({ page }) => {
  await open(page, 1440);
  await page.evaluate(() => localStorage.setItem('drishya-dev-tools', '1'));
  await page.getByLabel('More workspace options', { exact: true }).click();
  await page.getByRole('button', { name: 'Replay this session' }).click();
  const timeline = page.getByLabel('Timeline', { exact: true }), position = page.getByLabel('Replay position');
  await timeline.fill('900');
  await expect(position).toContainText('900 /');
  await page.evaluate(() => {
    const w = window as unknown as { __hidden: number };
    w.__hidden = 0;
    new MutationObserver(() => { if (document.querySelector<HTMLElement>('.viewer')?.style.visibility === 'hidden') w.__hidden++; }).observe(document.querySelector('.viewer')!, { attributes: true, attributeFilter: ['style'] });
  });
  await timeline.focus();
  // Slower than any page here needs, quicker than the wait message.
  await page.route('**/history', async route => { await new Promise(done => setTimeout(done, 120)); await route.continue(); });
  for (const step of [800, 700, 600]) { await timeline.fill(String(step)); await expect(position).toContainText(`${step} /`); }
  expect(await page.evaluate(() => (window as unknown as { __hidden: number }).__hidden)).toBe(0);
  await expect(timeline).toBeFocused();
  // A long wait still says so instead of showing later work.
  await page.unroute('**/history');
  await page.route('**/history', async route => { await new Promise(done => setTimeout(done, 1500)); await route.continue(); });
  await timeline.fill('300');
  await expect(page.getByText('Loading history…')).toBeVisible();
  await expect(position).toContainText('300 /');
});

for (const [where, side] of [['above', -1], ['below', 1]] as const) test(`material that grows ${where} the reader while they scroll moves them by the scroll only`, async ({ page }) => {
  await open(page, 1440);
  await scrollBack(page, 20);
  await settle(page);
  // A long reply arrives in two pieces. Its second piece can land in the frame of a scroll the page has not been told of yet.
  const moved = await page.locator('.history').evaluate(async (el, side) => {
    const frame = () => new Promise(requestAnimationFrame);
    const top = el.getBoundingClientRect().top;
    const slots = [...el.querySelectorAll<HTMLElement>('.passage-slot')];
    const reading = slots.findIndex(node => node.getBoundingClientRect().bottom > top + 150);
    const place = () => slots[reading]!.getBoundingClientRect().top;
    const before = place();
    await frame();
    el.scrollTop -= 100;
    slots[reading + side]!.style.paddingBottom = '700px';
    for (let i = 0; i < 20; i++) await frame();
    return Math.round(place() - before);
  }, side);
  expect(moved).toBe(100);
});

test('two page updates inside one scroll count that scroll once', async ({ page }) => {
  await open(page, 1440);
  await scrollBack(page, 20);
  await settle(page);
  const moved = await page.locator('.history').evaluate(async el => {
    const frame = () => new Promise(requestAnimationFrame);
    const cards = [...el.querySelectorAll<HTMLElement>('article.op[data-op-id]')].slice(0, 3);
    const top = el.getBoundingClientRect().top;
    const slot = [...el.querySelectorAll<HTMLElement>('.passage-slot')].find(node => node.getBoundingClientRect().bottom > top + 250)!;
    const before = slot.getBoundingClientRect().top;
    await frame();
    el.scrollTop -= 100;
    // Each focus is a page update of its own, before the scroll is reported.
    for (const card of cards) { card.focus({ preventScroll: true }); await Promise.resolve(); }
    for (let i = 0; i < 20; i++) await frame();
    return Math.round(slot.getBoundingClientRect().top - before);
  });
  expect(moved).toBe(100);
});
