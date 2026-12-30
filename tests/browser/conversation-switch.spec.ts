import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { App } from '../../apps/daemon/src/app.ts';
import { startServer, type RunningServer } from './browser-server.ts';
import { writeLongSession } from './conversation-fixture.ts';
import { pointAtHistory } from './history-gestures.ts';
import { attachBrowserDiagnostics, installBrowserDiagnostics, sampleBrowserState } from './ci-diagnostics.ts';

let dir: string, app: App, server: RunningServer, id: string;
test.beforeEach(async ({ page }) => { await installBrowserDiagnostics(page); });
test.afterEach(async ({ page }, info) => { await attachBrowserDiagnostics(page, info); });
test.beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-conversation-switch-')); app = new App(join(dir, 'store')); server = await startServer({ app, port: 0 });
  id = (await app.ingest.importSource('claude-code', writeLongSession(dir, 'long'))).recordingId;
});
test.afterAll(async () => { await server?.close(); await app?.close(); if (dir) { if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unsafe temporary path'); rmSync(dir, { recursive: true, force: true }); } });

// UI-41c: switching Work and Conversation keeps the reader's place. The thing at the top of the view (a prompt, a message, or a
// run's cards, which Conversation shows as the run's line) stays at the same distance from the top, in a long paged session.
const PART = '.passage-slot:not([data-folded=hidden]):not([data-unloaded=true]) :is(.turn, .prose, .ops-row, .run-line)';
const mode = (page: Page, name: 'Work' | 'Conversation') => page.getByRole('group', { name: 'Read the session as' }).getByRole('button', { name });

/** The first part of the history that reaches into the view: what it is, what it says, and how far from the top it starts. */
const topPart = (page: Page) => page.evaluate((selector) => {
  const history = document.querySelector('.history')!, box = history.getBoundingClientRect();
  const part = [...history.querySelectorAll<HTMLElement>(selector)].find((el) => el.getBoundingClientRect().bottom > box.top + 1);
  const slot = part?.closest<HTMLElement>('.passage-slot[data-passage-id]');
  const kind = part?.matches('.turn') ? 'turn' : part?.matches('.prose') ? 'prose' : part?.matches('.ops-row') ? 'cards' : part?.matches('.run-line') ? 'line' : 'none';
  return { passageId: slot?.dataset.passageId, kind, text: (part?.textContent ?? '').slice(0, 60), offset: part ? Math.round(part.getBoundingClientRect().top - box.top) : NaN };
}, PART);

/** The newest part of a session opens first, with its own much smaller scroll range: a fraction of that is not the place meant. */
const LONG_STEPS = 700 * (3 + 2 * 7);
async function wholeHistory(page: Page, steps = LONG_STEPS): Promise<void> {
  await expect(page.locator('.reading-status')).toHaveText(`${steps} recorded steps`, { timeout: 15000 });
  // The count changes first; the page grows to its full height in a later render.
  await expect.poll(() => page.locator('.history').evaluate((el) => el.scrollHeight), { timeout: 15000 }).toBeGreaterThan(35_000);
}

/** Work above the view keeps changing height while it loads, and one frame can show the place before it is corrected. A starting
 * position read in that frame is wrong, so read it once it has held still. */
async function settled(read: () => Promise<number>): Promise<number> {
  let value = await read(), same = 0;
  await expect.poll(async () => { const now = await read(); same = Math.abs(now - value) < 1 ? same + 1 : 0; value = now; return same; }, { timeout: 15000, intervals: [80] }).toBeGreaterThanOrEqual(6);
  return value;
}

/** The choice of view is remembered in the shared daemon, and a test that ends right after its last switch can close the page before
 *  that is saved. A test that starts in Work says so. */
async function startInWork(page: Page): Promise<void> {
  await mode(page, 'Work').click();
  await expect(mode(page, 'Work')).toHaveAttribute('aria-pressed', 'true');
}

async function placeNear(page: Page, fraction: number, kind: 'turn' | 'prose' | 'ops' = 'ops') {
  const history = page.locator('.history');
  await wholeHistory(page);
  await startInWork(page);
  await sampleBrowserState(page, 'before-place-near');
  await history.hover();
  await page.mouse.wheel(0, -200); // disable follow
  await sampleBrowserState(page, 'after-wheel');
  await history.evaluate((el, f) => { el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) * f); }, fraction);
  await sampleBrowserState(page, 'after-proportional-scroll');
  await page.waitForTimeout(1500);
  await settled(async () => (await topPart(page)).offset);
  await sampleBrowserState(page, 'before-part-alignment');
  const selector = kind === 'turn' ? '.turn' : kind === 'prose' ? '.prose' : '.ops-row, .run-line';
  await history.evaluate((el, sel) => {
    const box = el.getBoundingClientRect();
    const part = [...el.querySelectorAll<HTMLElement>(`.passage-slot:not([data-folded=hidden]):not([data-unloaded=true]) :is(${sel})`)].find((p) => p.getBoundingClientRect().top > box.top + 80);
    if (part) el.scrollTop += part.getBoundingClientRect().top - box.top + 8;
  }, selector);
  await page.waitForTimeout(1200);
  await settled(async () => (await topPart(page)).offset);
  await sampleBrowserState(page, 'after-part-alignment');
}

async function placeInMiddle(page: Page, kind: 'turn' | 'prose' | 'ops') {
  const history = page.locator('.history');
  await wholeHistory(page);
  await startInWork(page);
  await history.hover();
  await page.mouse.wheel(0, -200); // a reader's first scroll lets Follow go; a script setting scrollTop does not
  await history.evaluate((el) => { el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) * 0.5); });
  await page.waitForTimeout(1500);
  await settled(async () => (await topPart(page)).offset);
  // Put the chosen kind of part a few pixels above the top edge, so it is the one the reader is "at".
  const selector = kind === 'turn' ? '.turn' : kind === 'prose' ? '.prose' : '.ops-row, .run-line';
  await history.evaluate((el, sel) => {
    const box = el.getBoundingClientRect();
    const part = [...el.querySelectorAll<HTMLElement>(`.passage-slot:not([data-folded=hidden]):not([data-unloaded=true]) :is(${sel})`)].find((p) => p.getBoundingClientRect().top > box.top + 150);
    if (part) el.scrollTop += part.getBoundingClientRect().top - box.top + 8;
  }, selector);
  await page.waitForTimeout(1200);
  await settled(async () => (await topPart(page)).offset);
}

// The newest part of a session opens first and the whole history replaces it a moment later. The view holds still for that
// swap, and a switch during the hold used to leave a follower tens of thousands of pixels above the latest work.
for (const motion of [0, 1]) test(`switching the moment the whole history arrives keeps a follower at the latest (motion ${motion})`, async ({ page }) => {
  const own = mkdtempSync(join(tmpdir(), 'drishya-switch-swap-')), fresh = new App(join(own, 'store')), host = await startServer({ app: fresh, port: 0 });
  try {
    const session = (await fresh.ingest.importSource('claude-code', writeLongSession(own, 'long'))).recordingId;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(host.launchUrl); await expect(page.locator('.home')).toBeVisible();
    await page.goto(`${host.url}/?experience=modern&motion=${motion}#/r/${session}`);
    await page.evaluate(() => new Promise<void>((done) => {
      let part = 0;
      const look = () => {
        const height = document.querySelector('.history')?.scrollHeight ?? 0;
        const button = [...document.querySelectorAll<HTMLElement>('[aria-label="Read the session as"] button')].find((item) => item.textContent?.trim() === 'Conversation');
        if (part && button && height > part * 3) { button.click(); done(); return; }
        if (height > 5_000 && height < 50_000) part = height;
        requestAnimationFrame(look);
      };
      look();
    }));
    const gap = () => page.locator('.history').evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    await expect(mode(page, 'Conversation')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(gap, { timeout: 8000 }).toBeLessThan(40);
    await page.waitForTimeout(1000); expect(await gap()).toBeLessThan(40);
  } finally { await host.close(); await fresh.close(); rmSync(own, { recursive: true, force: true, maxRetries: 5 }); }
});

// First: a recording that has never been opened has no saved reading place for the daemon to restore, so Follow is on.
// The daemon says once that the whole history is ready. A page whose live connection opened after that kept showing only the
// newest part of the session until something new was recorded.
test('a live connection that opens late still gets the whole history', async ({ page }) => {
  const own = mkdtempSync(join(tmpdir(), 'drishya-switch-late-')), fresh = new App(join(own, 'store')), host = await startServer({ app: fresh, port: 0 });
  try {
    const session = (await fresh.ingest.importSource('claude-code', writeLongSession(own, 'long'))).recordingId;
    await page.goto(host.launchUrl); await expect(page.locator('.home')).toBeVisible();
    await page.route('**/v1/changes*', async (route) => { await new Promise((done) => setTimeout(done, 5000)); await route.continue(); });
    await page.goto(`${host.url}/?experience=modern&motion=0#/r/${session}`);
    await wholeHistory(page);
  } finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await host.close(); await fresh.close(); rmSync(own, { recursive: true, force: true, maxRetries: 5 }); }
});

test('a reader who is following the latest stays on the latest when switching', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);
  await expect(page.getByRole('region', { name: 'Session work' })).toBeVisible();
  await page.waitForTimeout(1500);
  for (const target of ['Conversation', 'Work'] as const) {
    await mode(page, target).click();
    await expect.poll(() => page.locator('.history').evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop), { timeout: 8000 }).toBeLessThan(40);
  }
});

for (const kind of ['turn', 'prose', 'ops'] as const) {
  test(`switching both ways keeps ${kind === 'ops' ? "a run's cards (or its line)" : kind === 'turn' ? 'a prompt' : 'an agent message'} where it was, in the middle of a long session`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
    await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);
    await expect(page.getByRole('region', { name: 'Session work' })).toBeVisible();
    await expect(page.locator('.history .passage-slot').first()).toBeVisible();
    await page.waitForTimeout(1000);
    await placeInMiddle(page, kind);
    const start = await topPart(page);
    expect(start.kind, 'the setup put the wanted part at the top').toBe(kind === 'ops' ? 'cards' : kind);
    const middle = await page.locator('.history').evaluate((el) => el.scrollTop / (el.scrollHeight - el.clientHeight));
    expect(middle, 'the reader is in the middle, not at either end').toBeGreaterThan(0.2);

    for (const [target, wantKind] of [['Conversation', kind === 'ops' ? 'line' : kind], ['Work', kind === 'ops' ? 'cards' : kind], ['Conversation', kind === 'ops' ? 'line' : kind], ['Work', kind === 'ops' ? 'cards' : kind]] as const) {
      
      await mode(page, target).click();
      // The same thing, at the same distance from the top (a run's cards become its line, and back).
      let seen = '';
      await expect.poll(async () => { const now = await topPart(page); seen = JSON.stringify(now); return now.kind === wantKind && (kind === 'ops' || now.text === start.text) && Math.abs(now.offset - start.offset) <= 3; }, { timeout: 15000 }).toBe(true).catch((error) => { throw new Error(`after switching to ${target}: wanted ${wantKind} like ${JSON.stringify(start)}, last saw ${seen}
${error.message}`); });
      // And it stays there once the reflow and any page loads have finished. While parts of the page are still loading, a slow
      // machine can show it a few lines off for a moment.
      await page.waitForTimeout(800);
      await expect(page.locator('.history [data-unloaded=true]')).toHaveCount(0, { timeout: 15000 });
      await settled(async () => (await topPart(page)).offset);
      const end = await topPart(page);
      expect(end.kind).toBe(wantKind);
      expect(Math.abs(end.offset - start.offset), `offset after ${target}`).toBeLessThanOrEqual(3);
    }
    const end = await page.locator('.history').evaluate((el) => el.scrollTop / (el.scrollHeight - el.clientHeight));
    expect(end, 'never thrown to the latest').toBeLessThan(0.8);
  });
}

// UI-41d: Switching Work to Conversation near the top, near the bottom, and at narrow 600 px window width.
test('switching Work to Conversation near the top keeps the reading place at 1440 and 600', async ({ page }) => {
  for (const width of [1440, 600]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
    await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);
    await expect(page.getByRole('region', { name: 'Session work' })).toBeVisible();
    await expect(page.locator('.history .passage-slot').first()).toBeVisible();
    await page.waitForTimeout(1000);
    await placeNear(page, 0.05, 'turn');
    const start = await topPart(page);
    expect(start.kind).toBe('turn');

    await mode(page, 'Conversation').click();
    await expect.poll(async () => {
      const now = await topPart(page);
      return now.kind === 'turn' && now.passageId === start.passageId && Math.abs(now.offset - start.offset) <= 6;
    }, { timeout: 15000 }).toBe(true);

    await mode(page, 'Work').click();
    await expect.poll(async () => {
      const now = await topPart(page);
      return now.kind === 'turn' && now.passageId === start.passageId && Math.abs(now.offset - start.offset) <= 6;
    }, { timeout: 15000 }).toBe(true);
  }
});

test('switching Work to Conversation near the bottom keeps the same passage and never falls back to the bottom', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);
  await expect(page.getByRole('region', { name: 'Session work' })).toBeVisible();
  await expect(page.locator('.history .passage-slot').first()).toBeVisible();
  await page.waitForTimeout(1000);
  await placeNear(page, 0.82, 'ops');
  const start = await topPart(page);
  expect(start.kind).toBe('cards');
  const middle = await page.locator('.history').evaluate((el) => el.scrollTop / (el.scrollHeight - el.clientHeight));
  expect(middle).toBeGreaterThan(0.7);

  await mode(page, 'Conversation').click();
  await expect.poll(async () => {
    const now = await topPart(page);
    return now.kind === 'line' && now.passageId === start.passageId && Math.abs(now.offset - start.offset) <= 6;
  }, { timeout: 15000 }).toBe(true);

  const convEnd = await page.locator('.history').evaluate((el) => el.scrollTop / (el.scrollHeight - el.clientHeight));
  expect(convEnd, 'never thrown to the bottom').toBeLessThan(0.95);

  await mode(page, 'Work').click();
  await expect.poll(async () => {
    const now = await topPart(page);
    return now.kind === 'cards' && now.passageId === start.passageId && Math.abs(now.offset - start.offset) <= 6;
  }, { timeout: 15000 }).toBe(true);

  const workEnd = await page.locator('.history').evaluate((el) => el.scrollTop / (el.scrollHeight - el.clientHeight));
  expect(workEnd, 'never thrown to the bottom').toBeLessThan(0.95);
});

test('switching both ways at 600 px keeps a run cards (or line) where it was', async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 900 });
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);
  await expect(page.getByRole('region', { name: 'Session work' })).toBeVisible();
  await expect(page.locator('.history .passage-slot').first()).toBeVisible();
  await page.waitForTimeout(1000);
  await placeInMiddle(page, 'ops');
  const start = await topPart(page);
  expect(start.kind).toBe('cards');

  for (const [target, wantKind] of [['Conversation', 'line'], ['Work', 'cards'], ['Conversation', 'line'], ['Work', 'cards']] as const) {
    await mode(page, target).click();
    await expect.poll(async () => {
      const now = await topPart(page);
      return now.kind === wantKind && Math.abs(now.offset - start.offset) <= 6;
    }, { timeout: 15000 }).toBe(true);
  }
});



// UI-41e: the real path. A reader scrolls with the wheel or the scrollbar to wherever the view happens to be (usually the middle
// of a tall run's cards, not at the top edge of anything), then clicks Conversation and Work. The place that comes back is the
// same turn, never the end of the page, however far into a tall card the view was. The first fixture's runs are short, so this
// one has long runs (30 reads each), which is what a real session looks like.
const TALL_TURNS = 170, READS_PER_TURN = 30;
const TALL_STEPS = TALL_TURNS * (3 + 2 * READS_PER_TURN);
let tallId: string;
test.describe('the place survives a reader at any scroll position', () => {
  test.beforeAll(async () => { tallId = (await app.ingest.importSource('claude-code', writeLongSession(dir, 'tall', TALL_TURNS, READS_PER_TURN))).recordingId; });

  test('a mode return retains its material anchor through late layout and yields to a new scroll',async({page})=>{
    await page.setViewportSize({width:1440,height:900});
    await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
    await page.goto(`${server.url}/?experience=modern&motion=0#/r/${tallId}`);
    const history=page.locator('.history');await expect(history).toBeVisible();
    // Earlier journeys can remember Conversation in the shared daemon. This
    // controlled reflow starts from an explicit Work choice.
    await mode(page,'Work').click();
    await wholeHistory(page,TALL_STEPS);
    await expect.poll(()=>history.evaluate(el=>el.scrollTop)).toBeGreaterThan(1000);
    await history.hover();await page.mouse.wheel(0,-200);
    await history.evaluate(el=>{el.scrollTop=(el.scrollHeight-el.clientHeight)*.25;});
    await page.waitForTimeout(1500);
    const passage=await history.evaluate(el=>{
      const top=el.getBoundingClientRect().top;
      const rows=[...el.querySelectorAll<HTMLElement>('.passage-slot:not([data-unloaded=true]) .ops-row')].find(row=>row.getBoundingClientRect().height>700&&row.getBoundingClientRect().bottom>top+900)!;
      if(!rows)throw Error('Tall recorded run missing');
      el.scrollTop+=rows.getBoundingClientRect().top-top+200;
      return rows.closest<HTMLElement>('[data-passage-id]')!.dataset.passageId!;
    });
    const rows=page.locator(`[data-passage-id="${passage}"] .ops-row`);
    await page.waitForTimeout(500);
    const offset=()=>rows.evaluate(node=>node.getBoundingClientRect().top-node.closest('.history')!.getBoundingClientRect().top);
    // Cards measured late move the run, and can leave its top below the top of the view. The place kept is then the message above
    // it, and the extra height below rightly pushes the run down. Start inside the run, as meant.
    await expect.poll(async()=>{
      const miss=await settled(offset)+200;
      if(Math.abs(miss)>8)await rows.evaluate((node,by)=>{node.closest('.history')!.scrollTop+=by;},miss);
      return Math.abs(miss);
    },{timeout:15000}).toBeLessThanOrEqual(8);
    const before=await settled(offset);
    await mode(page,'Conversation').click();await page.waitForTimeout(300);
    await mode(page,'Work').click();await expect(rows).toBeVisible();await page.waitForTimeout(300);
    // Model a late material allocation inside the same passage after the old
    // two-frame switch guard has ended. Captured text itself is not changed.
    await rows.evaluate(node=>{node.style.marginTop='40px';});
    await expect.poll(async()=>Math.abs(await offset()-before)).toBeLessThanOrEqual(8);
    const prior=await history.evaluate(el=>el.scrollTop);
    await history.hover();await page.mouse.wheel(0,160);
    await expect.poll(()=>history.evaluate(el=>el.scrollTop)).toBeGreaterThan(prior+100);
  });

  test('returning to unchanged tall material preserves a position with only three pixels visible',async({page})=>{
    await page.setViewportSize({width:1440,height:900});await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
    await page.goto(`${server.url}/?experience=modern&motion=0#/r/${tallId}`);
    const history=page.locator('.history');await expect.poll(()=>history.evaluate(el=>el.scrollTop)).toBeGreaterThan(1000);
    await mode(page,'Work').click();
    await wholeHistory(page,TALL_STEPS);
    await history.hover();await page.mouse.wheel(0,-200);await history.evaluate(el=>{el.scrollTop=(el.scrollHeight-el.clientHeight)*.25;});await page.waitForTimeout(1000);
    const passage=await history.evaluate(el=>{
      const top=el.getBoundingClientRect().top,row=[...el.querySelectorAll<HTMLElement>('.passage-slot:not([data-unloaded=true]) .ops-row')].find(row=>row.getBoundingClientRect().height>700&&row.getBoundingClientRect().bottom>top+900)!;
      if(!row)throw Error('Tall recorded run missing');el.scrollTop+=row.getBoundingClientRect().bottom-top-3;
      return row.closest<HTMLElement>('[data-passage-id]')!.dataset.passageId!;
    });
    const rows=page.locator(`[data-passage-id="${passage}"] .ops-row`);await page.waitForTimeout(500);
    // A card starts at a standard size and shrinks to fit once its text is measured, late on a slow machine. Three pixels of the
    // run are three pixels of its final height, so wait for that and place it again.
    await expect.poll(()=>rows.evaluate(node=>[...node.querySelectorAll<HTMLElement>('.op')].every(card=>card.style.getPropertyValue('--reading-width')!=='')),{timeout:15000}).toBe(true);
    await rows.evaluate(node=>{const history=node.closest('.history')!;history.scrollTop+=node.getBoundingClientRect().bottom-history.getBoundingClientRect().top-3;});
    const offset=()=>rows.evaluate(node=>node.getBoundingClientRect().top-node.closest('.history')!.getBoundingClientRect().top);
    const before=await settled(offset);
    await mode(page,'Conversation').click();await page.waitForTimeout(300);await mode(page,'Work').click();
    await expect.poll(async()=>Math.abs(await offset()-before)).toBeLessThanOrEqual(8);
  });

  /** Which turn the view is in: the passage slot's own turn (its prompt's step), for whatever part is at the top. */
  const turnAtTop = (page: Page) => page.evaluate((selector) => {
    const history = document.querySelector('.history')!, box = history.getBoundingClientRect();
    const parts = [...history.querySelectorAll<HTMLElement>(selector)];
    const part = parts.find((el) => el.getBoundingClientRect().bottom > box.top + 1);
    const slot = part?.closest<HTMLElement>('.passage-slot');
    const turn = slot?.dataset.inTurn;
    return { turn, kind: part?.matches('.ops-row') ? 'cards' : part?.matches('.run-line') ? 'line' : part?.matches('.turn') ? 'turn' : part?.matches('.prose') ? 'prose' : 'none', offset: part ? Math.round(part.getBoundingClientRect().top - box.top) : NaN, scroll: history.scrollTop / Math.max(1, history.scrollHeight - history.clientHeight) };
  }, PART);

  /** Is that turn's work anywhere in the view? */
  const turnInView = (page: Page, turn: string) => page.evaluate((wanted) => {
    const history = document.querySelector('.history')!, box = history.getBoundingClientRect();
    return [...history.querySelectorAll<HTMLElement>('.passage-slot:not([data-folded=hidden]):not([data-unloaded=true])')].some((el) => el.dataset.inTurn === wanted && el.getBoundingClientRect().bottom > box.top && el.getBoundingClientRect().top < box.bottom);
  }, turn);

  for (const width of [1440, 600]) for (const fraction of [0.25, 0.5, 0.8]) {
    test(`Work to Conversation and back from ${Math.round(fraction * 100)}% keeps the turn at ${width} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
      await page.goto(`${server.url}/?experience=modern#/r/${tallId}`);
      await expect(page.getByRole('region', { name: 'Session work' })).toBeVisible();
      await expect(page.locator('.history .passage-slot').first()).toBeVisible();
      // The recent-first history has its own, smaller scroll range. Wait for
      // the full fixture's recorded steps before using a fraction of that range.
      await wholeHistory(page, TALL_STEPS);
      const history = page.locator('.history');
      await history.hover(); await page.mouse.wheel(0, -200); // the reader's first scroll lets Follow go
      await history.evaluate((el, f) => { el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) * f); }, fraction);
      await page.waitForTimeout(1500);
      // Go on to a place deep inside a tall run's cards: what a wheel leaves behind as often as not.
      await history.evaluate((el, [selector, depth]) => {
        const box = el.getBoundingClientRect();
        const card = [...el.querySelectorAll<HTMLElement>(selector)].find((p) => p.getBoundingClientRect().height > 700 && p.getBoundingClientRect().bottom > box.top + 900);
        if (card) el.scrollTop += card.getBoundingClientRect().top - box.top + depth;
      }, [".passage-slot:not([data-folded=hidden]):not([data-unloaded=true]) .ops-row", Math.round(fraction * 2400)] as const);
      await page.waitForTimeout(1500);
      const start = await turnAtTop(page);
      expect(start.turn, 'the setup found a turn').toBeDefined();
      expect(start.scroll, 'the reader is not at the end').toBeLessThan(0.95);

      for (const [target, round] of [['Conversation', 1], ['Work', 1], ['Conversation', 2], ['Work', 2]] as const) {
        await mode(page, target).click();
        await page.waitForTimeout(2500);
        const now = await turnAtTop(page);
        const label = `${target} #${round}`;
        if (target === 'Conversation' && now.scroll > 0.95) {
          // A place within the last screen of a short page cannot sit at the top of it: the page ends, and the place is in view.
          expect(await turnInView(page, start.turn!), `${label}: at the end of the page, the turn is still in view`).toBe(true);
        } else {
          expect(now.turn, `${label}: the turn at the top (was ${start.turn})`).toBe(start.turn);
          if (target === 'Conversation') expect(now.scroll, `${label}: not thrown to the end`).toBeLessThan(0.95);
        }
        // Back in Work with no scrolling in between, the reader is exactly where they were, deep inside the cards or not.
        if (target === 'Work') expect(Math.abs(now.offset - start.offset), `${label}: pixels from the top`).toBeLessThanOrEqual(8);
      }
    });
  }

  async function placeInTallRun(page: Page, fraction: number, depth = 200) {
    const history = page.locator('.history');
    // A saved Conversation mode can create an anchor when the test opens Work.
    // Use a reader's wheel move before script placement so that anchor lets go.
    await pointAtHistory(page, history);
    const beforeWheel = await history.evaluate(el => el.scrollTop);
    await page.mouse.wheel(0, beforeWheel > 32 ? -200 : 200);
    await expect.poll(() => history.evaluate(el => el.scrollTop)).not.toBe(beforeWheel);
    await history.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await history.evaluate((el, position) => { el.scrollTop = (el.scrollHeight - el.clientHeight) * position; }, fraction);
    const wanted = await page.waitForFunction(depth => {
      const el = document.querySelector<HTMLElement>('.history')!;
      const box = el.getBoundingClientRect();
      const row = [...el.querySelectorAll<HTMLElement>('.passage-slot:not([data-unloaded=true]) .ops-row')].find(part => {
        const bounds = part.getBoundingClientRect();
        return bounds.height > 700 && bounds.bottom > box.top + 215 && bounds.top < box.bottom;
      });
      if (!row) return;
      const slot = row.closest<HTMLElement>('.passage-slot')!;
      const bounds = row.getBoundingClientRect();
      el.scrollTop += bounds.top - box.top + Math.min(depth, bounds.height - 18);
      return { passageId: slot.dataset.passageId, turn: slot.dataset.inTurn };
    }, depth, { timeout: 15000 }).then(handle => handle.jsonValue());
    expect(wanted.turn).toBeDefined();
    await expect.poll(() => topPart(page), { timeout: 15000 }).toMatchObject({ passageId: wanted.passageId, kind: 'cards' });
    return { ...wanted, offset: await settled(async () => (await topPart(page)).offset) };
  }

  for (const width of [600, 1440]) {
    test(`Prompt Rail navigation wins over an active mode anchor at ${width} px`, async ({ page }) => {
      const { history, follow } = await openTallWork(page, width);

      const start = await placeInTallRun(page, 0.5);

      await mode(page, 'Conversation').click();
      await expect.poll(async () => {
        const now = await turnAtTop(page);
        return now.turn === start.turn && now.kind === 'line';
      }, { timeout: 15000 }).toBe(true);

      const rail = page.getByRole('navigation', { name: 'Prompt positions in history' });
      // The rail virtualizes its buttons. Click the exact visible step we sampled: one clear of the edges, because the rail still
      // moves by a row when the place at the top of the view settles, and a row at its edge is then gone.
      const turn = await rail.evaluate((root, current) => {
        const railBounds = root.getBoundingClientRect();
        return [...root.querySelectorAll<HTMLButtonElement>('button[data-turn-step]')].find(button => {
          const bounds = button.getBoundingClientRect();
          return button.dataset.turnStep !== current && bounds.top >= railBounds.top + 64 && bounds.bottom <= railBounds.bottom - 64;
        })?.dataset.turnStep;
      }, start.turn);
      expect(turn).toBeTruthy();
      const chapter = rail.locator(`button[data-turn-step="${turn}"]`);
      const target = history.locator(`.passage-slot[data-in-turn="${turn}"]:not([data-unloaded=true]):has(> .passage > .turn)`);
      const offset = () => target.evaluate(slot => slot.getBoundingClientRect().top - slot.closest('.history')!.getBoundingClientRect().top);
      await chapter.click();

      await expect.poll(() => turnInView(page, turn!), { timeout: 6000 }).toBe(true);
      await expect(target).toBeInViewport();
      const before = await settled(offset);
      // Increase the measured allocation immediately before the selected turn.
      // The resulting resize must preserve that destination and its pixel offset.
      const preceding = target.locator('xpath=preceding-sibling::*[1]');
      await preceding.evaluate(async el => {
        const style = el.style, padding = parseFloat(getComputedStyle(el).paddingBottom);
        await new Promise<void>(resolve => {
          const resize = new ResizeObserver(() => {
            if (parseFloat(getComputedStyle(el).paddingBottom) !== padding + 40) return;
            resize.disconnect();
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          });
          resize.observe(el);
          style.paddingBottom = `${padding + 40}px`;
        });
      });
      expect(await turnInView(page, turn!)).toBe(true);
      await expect.poll(async () => Math.abs(await offset() - before)).toBeLessThanOrEqual(8);
      await expect(follow).toHaveAttribute('aria-checked', 'false');
    });
  }

  async function openTallWork(page: Page, width: number) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(server.launchUrl);
    await expect(page.locator('.home')).toBeVisible();
    await page.goto(`${server.url}/?experience=modern#/r/${tallId}`);
    const history = page.getByRole('region', { name: 'Session work' });
    await expect(history).toBeVisible();
    await expect(page.locator('.reading-status')).toHaveText(`${TALL_STEPS} recorded steps`);
    await mode(page, 'Work').click();
    const follow = page.getByRole('switch', { name: 'Automatically follow new work' });
    if (await follow.getAttribute('aria-checked') === 'true') await follow.click();
    await expect(follow).toHaveAttribute('aria-checked', 'false');
    return { history, follow };
  }

  async function openTallReplay(page: Page, width: number) {
    const { history } = await openTallWork(page, width);
    await page.evaluate(() => localStorage.setItem('drishya-dev-tools', '1'));
    await page.getByLabel('More workspace options', { exact: true }).click();
    await page.getByRole('button', { name: 'Replay this session', exact: true }).click();
    const replay = page.getByRole('contentinfo', { name: 'Replay controls' });
    await replay.getByRole('button', { name: 'Pause', exact: true }).click();
    return { history, replay, timeline: replay.getByRole('slider', { name: 'Timeline' }) };
  }

  // Hold real page responses at the browser boundary, even when the daemon
  // finishes them first. Initial opens and explicit seek queries pass through.
  async function delayHistoryPages(page: Page) {
    const gate = Promise.withResolvers<void>();
    let holding = true, requested = 0, released = 0;
    let reportFailure = false;
    await page.route(`**/v1/recordings/${tallId}/history`, async route => {
      if (!holding || typeof route.request().postDataJSON()?.start !== 'number') {
        await route.continue();
        return;
      }
      requested++;
      const response = await route.fetch();
      await gate.promise;
      if (reportFailure) {
        await route.fulfill({ status: 503, json: { error: 'Obsolete history page' } });
      } else {
        await route.fulfill({ response });
      }
      await (await route.request().response())?.finished();
      released++;
    });
    return {
      requested: () => requested,
      resume: () => { holding = false; },
      release: async (fail = false) => {
        holding = false;
        reportFailure = fail;
        gate.resolve();
        await expect.poll(() => released).toBe(requested);
        await page.evaluate(() => new Promise<void>(resolve => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }));
      },
    };
  }

  for (const width of [600, 1440]) {
    test(`reversing a history mode switch before its page arrives restores exact Work material at ${width} px`, async ({ page }) => {
      const { follow } = await openTallWork(page, width);
      const start = await placeInTallRun(page, 0.5, 1200);
      const assertWorkPlace = async () => {
        await expect.poll(async () => {
          const seen = await topPart(page);
          return { passageId: seen.passageId, kind: seen.kind, withinBound: Math.abs(seen.offset - start.offset) <= 8 };
        }, { timeout: 15000 }).toEqual({ passageId: start.passageId, kind: 'cards', withinBound: true });
      };

      await mode(page, 'Conversation').click();
      await expect.poll(async () => {
        const now = await turnAtTop(page);
        return now.turn === start.turn && now.kind === 'line';
      }, { timeout: 15000 }).toBe(true);
      await mode(page, 'Work').click();
      await assertWorkPlace();

      const delayed = await delayHistoryPages(page);
      try {
        await mode(page, 'Conversation').click();
        await expect.poll(delayed.requested, { timeout: 15000 }).toBeGreaterThan(0);
        delayed.resume();
        await mode(page, 'Work').click();
        await assertWorkPlace();
      } finally {
        await delayed.release();
      }
      await assertWorkPlace();
      expect((await turnAtTop(page)).turn).toBe(start.turn);
      await expect(follow).toHaveAttribute('aria-checked', 'false');
    });

    test(`a Prompt Rail jump wins before a pending mode page arrives at ${width} px`, async ({ page }) => {
      const { history, follow } = await openTallWork(page, width);
      const start = await placeInTallRun(page, 0.5, 1200);
      const delayed = await delayHistoryPages(page);
      let wanted: string | null = null;
      try {
        await mode(page, 'Conversation').click();
        await expect.poll(delayed.requested, { timeout: 15000 }).toBeGreaterThan(0);
        delayed.resume();
        const chapter = page.getByRole('navigation', { name: 'Prompt positions in history' }).locator('button[data-turn-step]').first();
        wanted = await chapter.getAttribute('data-turn-step');
        expect(wanted).toBeTruthy();
        expect(wanted).not.toBe(start.turn);
        await chapter.click();
        await expect.poll(() => turnInView(page, wanted!), { timeout: 6000 }).toBe(true);
      } finally {
        await delayed.release();
      }
      const prompt = history.locator(`.passage-slot[data-in-turn="${wanted}"]:not([data-unloaded=true]) > .passage > .turn`);
      await expect(prompt).toBeInViewport();
      await expect(follow).toHaveAttribute('aria-checked', 'false');
    });

    test(`an explicit replay seek wins over a pending history restoration at ${width} px`, async ({ page }) => {
      const { history, replay, timeline } = await openTallReplay(page, width);
      await timeline.press('End');
      await expect(timeline).toHaveAttribute('aria-valuenow', String(TALL_STEPS));
      await pointAtHistory(page, history);
      await page.mouse.wheel(0, -200);
      await expect(page.getByRole('button', { name: 'Back to latest' })).toBeVisible();
      const start = await placeInTallRun(page, 0.5);

      const delayed = await delayHistoryPages(page);
      try {
        await mode(page, 'Conversation').click();
        await expect.poll(delayed.requested, { timeout: 15000 }).toBeGreaterThan(0);
        delayed.resume();
        await timeline.press('Home');
        await expect(timeline).toHaveAttribute('aria-valuenow', '0');
        await timeline.press('ArrowRight');
        await expect(timeline).toHaveAttribute('aria-valuenow', '1');
        await expect(history.getByText('Prompt 0: look at part 0', { exact: true })).toBeInViewport();
      } finally {
        await delayed.release();
      }
      await expect(timeline).toHaveAttribute('aria-valuenow', '1');
      await expect(history.getByText('Prompt 0: look at part 0', { exact: true })).toBeInViewport();
      expect((await turnAtTop(page)).turn).toBe('0');

      await replay.getByRole('button', { name: 'Play', exact: true }).click();
      await pointAtHistory(page, history);
      await page.mouse.wheel(0, -200);
      await expect.poll(async () => Number(await timeline.getAttribute('aria-valuenow'))).toBeGreaterThan(1);
      await expect(replay.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
      await timeline.press('End');
      await expect(timeline).toHaveAttribute('aria-valuenow', String(TALL_STEPS));
      await expect(replay.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
      await mode(page, 'Work').click();
      await expect(history.getByText('Message 169-b: finished part 169.', { exact: true })).toBeInViewport();
      await expect(history.locator(`[data-passage-id="${start.passageId}"] .ops-row`)).not.toBeInViewport();
    });

    test(`an explicit forward replay seek survives older history results at ${width} px`, async ({ page }) => {
      const { history, replay, timeline } = await openTallReplay(page, width);
      const stepsPerTurn = TALL_STEPS / TALL_TURNS;
      const start = TALL_STEPS - 30 * stepsPerTurn;
      const olderSuccess = TALL_STEPS - 20 * stepsPerTurn;
      const olderError = TALL_STEPS - 10 * stepsPerTurn;
      await timeline.fill(String(start));
      await expect(timeline).toHaveAttribute('aria-valuenow', String(start));
      const oldMessage = history.getByText('Message 139-b: finished part 139.', { exact: true });
      await expect(oldMessage).toBeInViewport();
      await pointAtHistory(page, history);
      await page.mouse.wheel(0, -200);
      await expect(page.getByRole('button', { name: 'Back to latest' })).toBeVisible();
      await mode(page, 'Conversation').click();

      const gate = Promise.withResolvers<void>();
      const fetched = new Set<number>();
      const delivered = new Set<number>();
      await page.route(`**/v1/recordings/${tallId}/history`, async route => {
        const step = route.request().postDataJSON()?.step;
        if (step !== olderSuccess && step !== olderError) {
          await route.continue();
          return;
        }
        const response = await route.fetch();
        if (step === olderSuccess) expect(response.ok()).toBe(true);
        fetched.add(step);
        await gate.promise;
        if (step === olderError) {
          await route.fulfill({ status: 503, json: { error: 'Obsolete replay page' } });
        } else {
          await route.fulfill({ response });
        }
        const browserResponse = await route.request().response();
        if (!browserResponse) throw new Error('Held history response did not reach the browser');
        expect(await browserResponse.finished()).toBeNull();
        delivered.add(step);
      });

      const destination = history.getByText('Message 169-b: finished part 169.', { exact: true });
      const offset = () => destination.evaluate(node =>
        node.getBoundingClientRect().top - node.closest('.history')!.getBoundingClientRect().top);
      let beforeRelease: number;
      try {
        await timeline.fill(String(olderSuccess));
        await expect.poll(() => fetched.has(olderSuccess)).toBe(true);
        await timeline.fill(String(olderError));
        await expect.poll(() => fetched.has(olderError)).toBe(true);
        await timeline.press('End');
        await expect(timeline).toHaveAttribute('aria-valuenow', String(TALL_STEPS));
        await expect(destination).toBeInViewport();
        // Visible material can arrive before the follow camera reaches the seek edge.
        await expect.poll(() => history.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
        beforeRelease = await offset();
      } finally {
        gate.resolve();
      }

      await expect.poll(() => delivered.size).toBe(2);
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expect(timeline).toHaveAttribute('aria-valuenow', String(TALL_STEPS));
      await expect(destination).toBeInViewport();
      expect(Math.abs(await offset() - beforeRelease)).toBeLessThanOrEqual(8);
      await expect(oldMessage).not.toBeInViewport();
      await expect(page.getByRole('alert').filter({ hasText: 'Obsolete replay page' })).toHaveCount(0);
      await expect(replay.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
    });

    test(`a failed page from the previous recording cannot report an error in a newly opened recording at ${width} px`, async ({ page }) => {
      const { recordingId: destinationId } = await app.ingest.importSource('claude-code', writeLongSession(dir, 'destination', 2, 1));
      const { history } = await openTallWork(page, width);
      const start = await placeInTallRun(page, 0.5);
      await page.evaluate(() => { document.body.dataset.delayedRecordingTest = 'same document'; });
      const delayed = await delayHistoryPages(page);
      try {
        await mode(page, 'Conversation').click();
        await expect.poll(delayed.requested, { timeout: 15000 }).toBeGreaterThan(0);
        delayed.resume();
        await page.evaluate(recordingId => { location.hash = '/r/' + recordingId; }, destinationId);
        await expect(page.locator('body')).toHaveAttribute('data-delayed-recording-test', 'same document');
        await expect(page.locator('.reading-status')).toHaveText('10 recorded steps');
        await expect(history.getByText('Message 1-b: finished part 1.', { exact: true })).toBeInViewport();
      } finally {
        await delayed.release(true);
      }
      await expect(page.getByRole('alert').filter({ hasText: 'Obsolete history page' })).toHaveCount(0);
      await expect(page.locator('.reading-status')).toHaveText('10 recorded steps');
      await expect(history.getByText('Message 1-b: finished part 1.', { exact: true })).toBeInViewport();
      await expect(history.locator(`[data-passage-id="${start.passageId}"]`)).toHaveCount(0);
    });
  }

});
