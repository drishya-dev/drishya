import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect, test as base, type Locator, type Page } from '@playwright/test';
import { App } from '../../apps/daemon/src/app.ts';
import { startServer } from './browser-server.ts';
import { pointAtHistory, beginReadingSamples, finishReadingSamples } from './history-gestures.ts';

/** With animations off in the system (as on Windows Server) Chromium scrolls the page in one step instead of a glide. */
const test = base.extend<{ glide: boolean }>({
  glide: [true, { option: true }],
  page: async ({ page, glide, playwright, channel }, use) => {
    if (glide) return use(page);
    const browser = await playwright.chromium.launch({ channel, args: ['--disable-smooth-scrolling'] });
    try { await use(await browser.newPage()); } finally { await browser.close(); }
  },
});

test('upward scrolling keeps visible material steady across delayed, variable-height pages', async ({ page }) => {
  const dir = mkdtempSync(join(tmpdir(), 'drishya-manual-scroll-'));
  const journal = join(dir, 'rollout.jsonl');
  const app = new App(join(dir, 'data'));
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  const timestamp = '2026-10-17T00:00:00Z';
  const row = (payload: object) => JSON.stringify({ timestamp, type: 'response_item', payload });
  try {
    writeFileSync(journal, [JSON.stringify({ timestamp, type: 'session_meta', payload: { id: 'manual-scroll', cwd: '/home/dev/scroll' } }), ...Array.from({ length: 180 }, (_, i) => [
      row({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: Array.from({ length: 2 + i % 9 }, (_, n) => `Synthetic reading context ${i}.${n}: earlier material remains in place as this page loads.`).join('\n\n') }] }),
      row({ type: 'function_call', name: 'functions.exec_command', call_id: `call-${i}`, arguments: JSON.stringify({ cmd: `echo synthetic-scroll-${i}` }) }),
      row({ type: 'function_call_output', call_id: `call-${i}`, output: Array.from({ length: 1 + i % 15 }, (_, n) => `Synthetic output ${i}.${n}`).join('\n') }),
    ]).flat()].join('\n') + '\n');
    const { recordingId } = await app.ingest.importSource('codex', journal);
    server = await startServer({ app, port: 0 });
    // Exercise the same paged reader used for long native recordings without a
    // committed private journal or a 32MiB synthetic fixture.
    await page.route('**/v1/recordings', async route => {
      const response = await route.fetch(), body = await response.json();
      for (const recording of body.recordings) recording.sourceBytes = 34 * 1024 * 1024;
      await route.fulfill({ response, json: body });
    });
    let pages = 0;
    await page.route('**/history', async route => {
      pages++;
      await new Promise(resolve => setTimeout(resolve, pages % 2 ? 85 : 25));
      await route.continue();
    });
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(server.launchUrl);
    await expect(page.locator('.home')).toBeVisible();
    await page.goto(`${server.url}/?experience=modern#/r/${recordingId}`);
    const history = page.locator('.history');
    await expect(history).toBeVisible();
    await expect.poll(() => history.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
    await page.waitForTimeout(400);
    await pointAtHistory(page, history);
    // Only the parts that arrive while scrolling count here: opening asks for its own.
    const opening = pages;
    await beginReadingSamples(page);
    // Two parts arrive after about 130 steps here and a little later on a slower machine, so keep going until they have.
    for (let n = 0; n < 150 || (pages - opening < 2 && n < 250); n++) {
      await page.mouse.wheel(0, -145);
      // Include pauses beyond the old two-RAF stability check: page responses and
      // ResizeObserver were otherwise absent from the assertion window.
      await page.waitForTimeout(n % 7 === 0 ? 240 : 35);
    }
    await page.waitForTimeout(300);
    const samples = await finishReadingSamples(page);
    expect(pages - opening).toBeGreaterThan(1);
    expect(samples.frames).toBeGreaterThan(100);
    expect(samples.jumps, 'Mounted material must move with the wheel, never jump out and back after paging').toEqual([]);
    await expect(page.getByRole('button', { name: /Back to latest/ })).toBeVisible();
    await page.getByRole('button', { name: /Back to latest/ }).click();
    await expect.poll(() => history.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
  } finally {
    await server?.close(); await app.close();
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('temp path escaped');
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

// A long result scrolls inside its own card. At its edge the browser hands the wheel or the key to the page, so the page moves: that is the
// reader leaving the latest work, as much as a wheel over the margin is.
test.describe('the wheel and the keys over a result that scrolls by itself', () => {
  let dir: string, journal: string, app: App, server: Awaited<ReturnType<typeof startServer>>, id: string, clock: number;
  const turn = (n: number, lines: number) => {
    const base = { cwd: '/home/dev/scroll', sessionId: 'card-wheel' }, at = () => new Date(Date.UTC(2026, 9, 17) + clock++ * 1000).toISOString();
    return [
      { ...base, uuid: `u${n}`, timestamp: at(), type: 'user', message: { role: 'user', content: `Prompt ${n}` } },
      { ...base, uuid: `a${n}`, timestamp: at(), type: 'assistant', message: { id: `m${n}a`, role: 'assistant', model: 'synthetic', content: [{ type: 'tool_use', id: `c${n}`, name: 'Bash', input: { command: `run-tests --part ${n}` } }] } },
      { ...base, uuid: `r${n}`, timestamp: at(), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `c${n}`, content: Array.from({ length: lines }, (_, i) => `line ${i} of part ${n} finished`).join('\n') }] } },
      { ...base, uuid: `b${n}`, timestamp: at(), type: 'assistant', message: { id: `m${n}b`, role: 'assistant', model: 'synthetic', content: [{ type: 'text', text: `Answer ${n}.` }] } },
    ].map((item) => JSON.stringify(item)).join('\n') + '\n';
  };
  test.beforeEach(async ({ page }) => {
    clock = 0; dir = mkdtempSync(join(tmpdir(), 'drishya-card-wheel-')); journal = join(dir, 'session.jsonl');
    writeFileSync(journal, Array.from({ length: 30 }, (_, n) => turn(n, 120)).join(''));
    app = new App(join(dir, 'data')); server = await startServer({ app, port: 0 });
    id = (await app.ingest.importSource('claude-code', journal)).recordingId;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
    await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);
    await expect(page.locator('.history')).toContainText('Answer 29');
    await expect.poll(() => below(page)).toBeLessThan(2);
  });
  test.afterEach(async () => {
    await server?.close(); await app?.close();
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('temp path escaped');
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const below = (page: Page) => page.locator('.history').evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop));
  const follow = (page: Page) => page.getByRole('switch', { name: 'Automatically follow new work' });
  /** The last result on screen that has more lines than it shows, with the pointer resting on it. */
  const pointAtResult = async (page: Page): Promise<Locator> => {
    const box = await page.waitForFunction(() => {
      const history = document.querySelector('.history')!, view = history.getBoundingClientRect();
      const card = [...history.querySelectorAll<HTMLElement>('.op *')].filter((el) => {
        const at = el.getBoundingClientRect();
        return /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 40 && at.top > view.top + 60 && at.bottom < view.bottom - 20;
      }).at(-1);
      if (!card) return;
      for (const old of document.querySelectorAll('[data-test-card]')) old.removeAttribute('data-test-card');
      card.dataset.testCard = '';
      const at = card.getBoundingClientRect();
      return { x: at.x + at.width / 2, y: at.y + at.height / 2 };
    }).then((handle) => handle.jsonValue());
    await page.mouse.move(box!.x, box!.y);
    return page.locator('[data-test-card]');
  };
  const placeOf = (card: Locator) => card.evaluate((el) => Math.round(el.getBoundingClientRect().top - el.closest('.history')!.getBoundingClientRect().top));

  test('scrolling the page up from a result at its top lets Follow go, and new work does not pull the reader back', async ({ page }) => {
    await expect(follow(page)).toHaveAttribute('aria-checked', 'true');
    const card = await pointAtResult(page);
    expect(await card.evaluate((el) => el.scrollTop), 'the result is at its own top').toBe(0);
    await page.mouse.wheel(0, -120);
    await expect.poll(() => below(page), 'the page itself moved').toBeGreaterThan(100);
    await expect(follow(page)).toHaveAttribute('aria-checked', 'false');
    const place = await placeOf(card);
    appendFileSync(journal, turn(30, 5)); await app.ingest.sync(id);
    await expect.poll(() => below(page), 'the new work arrived below').toBeGreaterThan(200);
    expect(Math.abs(await placeOf(card) - place), 'what the reader was looking at did not move').toBeLessThanOrEqual(2);
  });

  test('scrolling the lines of a result stays local: the page and Follow keep the latest', async ({ page }) => {
    const card = await pointAtResult(page);
    await page.mouse.wheel(0, 40);
    await expect.poll(() => card.evaluate((el) => el.scrollTop)).toBeGreaterThan(20);
    await page.waitForTimeout(800);
    await page.mouse.wheel(0, -20);
    await page.waitForTimeout(800);
    expect(await below(page)).toBeLessThan(2);
    await expect(follow(page)).toHaveAttribute('aria-checked', 'true');
    appendFileSync(journal, turn(30, 5)); await app.ingest.sync(id);
    await expect(page.locator('.history')).toContainText('Answer 30');
    await expect.poll(() => below(page)).toBeLessThan(2);
  });

  test('scrolling the page from a result ends the place kept from a switch of view', async ({ page }) => {
    const history = page.locator('.history'), mode = page.getByRole('group', { name: 'Read the session as' });
    await history.hover({ position: { x: 6, y: 300 } }); await page.mouse.wheel(0, -1500);
    await expect(follow(page)).toHaveAttribute('aria-checked', 'false');
    await mode.getByRole('button', { name: 'Conversation' }).click(); await page.waitForTimeout(500);
    await mode.getByRole('button', { name: 'Work' }).click(); await page.waitForTimeout(800);
    const card = await pointAtResult(page), start = await placeOf(card);
    await page.mouse.wheel(0, -120);
    await expect.poll(async () => await placeOf(card) - start, 'the page itself moved').toBeGreaterThan(100);
    await page.waitForTimeout(300);
    const place = await placeOf(card);
    // A passage above the view changes height, as one does when its results arrive late.
    await history.evaluate((el) => { [...el.querySelectorAll<HTMLElement>('.passage-slot')].filter((slot) => slot.getBoundingClientRect().bottom < el.getBoundingClientRect().top).at(-1)!.style.paddingBottom = '40px'; });
    await page.waitForTimeout(600);
    expect(Math.abs(await placeOf(card) - place), 'the reader stays where the wheel left them').toBeLessThanOrEqual(2);
  });

  const linesAt = (card: Locator, part: number) => card.evaluate((el, part) => { el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * part); }, part);
  const linesTop = (card: Locator) => card.evaluate((el) => Math.round(el.scrollTop));
  const pageTop = (page: Page) => page.locator('.history').evaluate((el) => Math.round(el.scrollTop));

  for (const key of ['ArrowUp', 'PageUp', 'Home', 'Shift+Space']) test(`${key} in a result at its top moves the page and lets Follow go, and new work does not pull the reader back`, async ({ page }) => {
    const card = await pointAtResult(page);
    await linesAt(card, 0); await card.focus(); await page.waitForTimeout(800);
    await expect(follow(page)).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press(key);
    await expect(follow(page)).toHaveAttribute('aria-checked', 'false');
    await page.waitForTimeout(800); // the key's smooth scroll ends
    const top = await pageTop(page), left = await below(page);
    expect(left, 'the page itself moved').toBeGreaterThan(20);
    appendFileSync(journal, turn(30, 5)); await app.ingest.sync(id);
    await expect.poll(() => below(page), 'the new work arrived below').toBeGreaterThan(left + 100);
    expect(Math.abs(await pageTop(page) - top), 'the page stays where the key left it').toBeLessThanOrEqual(2);
  });

  test('Arrow Up from the middle of a result lets Follow go only once the page moves', async ({ page }) => {
    const card = await pointAtResult(page);
    await linesAt(card, 0.5); await card.focus(); await page.waitForTimeout(800);
    await page.keyboard.press('ArrowUp');
    await expect.poll(() => linesTop(card)).toBe(0);
    await page.waitForTimeout(800);
    expect(await below(page), 'only the lines moved').toBeLessThan(2);
    await expect(follow(page)).toHaveAttribute('aria-checked', 'true');
    for (let n = 0; n < 4; n++) await page.keyboard.press('ArrowUp');
    await expect(follow(page)).toHaveAttribute('aria-checked', 'false');
    await page.waitForTimeout(800);
    expect(await below(page)).toBeGreaterThan(20);
  });

  test('keys that scroll the lines of a result stay local: the page and Follow keep the latest', async ({ page }) => {
    const card = await pointAtResult(page);
    await linesAt(card, 0); await card.focus();
    for (const [key, part] of [['PageDown', 0], ['ArrowUp', 1], ['End', 0], ['Home', 1], ['Space', 0], ['Shift+Space', 1]] as const) {
      await linesAt(card, part); const start = await linesTop(card);
      await page.keyboard.press(key);
      await expect.poll(async () => Math.abs(await linesTop(card) - start), `${key} moved the lines`).toBeGreaterThan(20);
      await page.waitForTimeout(400);
    }
    expect(await below(page)).toBeLessThan(2);
    await expect(follow(page)).toHaveAttribute('aria-checked', 'true');
    appendFileSync(journal, turn(30, 5)); await app.ingest.sync(id);
    await expect(page.locator('.history')).toContainText('Answer 30');
    await expect.poll(() => below(page)).toBeLessThan(2);
  });

  for (const glide of [true, false]) test.describe(glide ? 'with a glide' : 'in one step', () => {
  test.use({ glide });
  for (const [key, part] of [['PageUp', 0], ['PageDown', 1]] as const) test(`${key} from the edge of a result ends the place kept from a switch of view`, async ({ page }) => {
    const history = page.locator('.history'), mode = page.getByRole('group', { name: 'Read the session as' });
    await history.hover({ position: { x: 6, y: 300 } }); await page.mouse.wheel(0, -2500);
    await expect(follow(page)).toHaveAttribute('aria-checked', 'false');
    await mode.getByRole('button', { name: 'Conversation' }).click(); await page.waitForTimeout(500);
    await mode.getByRole('button', { name: 'Work' }).click(); await page.waitForTimeout(800);
    const card = await pointAtResult(page);
    await linesAt(card, part); await card.focus({ timeout: 5000 }); await page.waitForTimeout(300);
    const start = await pageTop(page);
    await page.keyboard.press(key); await page.waitForTimeout(800);
    const top = await pageTop(page);
    expect((top - start) * (part ? 1 : -1), 'the page itself moved').toBeGreaterThan(100);
    // A passage above the view changes height, as one does when its results arrive late: the page moves by that much, and no more.
    await history.evaluate((el) => { [...el.querySelectorAll<HTMLElement>('.passage-slot')].filter((slot) => slot.getBoundingClientRect().bottom < el.getBoundingClientRect().top).at(-1)!.style.paddingBottom = '40px'; });
    await page.waitForTimeout(600);
    expect(Math.abs(await pageTop(page) - top - 40), 'the reader stays where the key left them').toBeLessThanOrEqual(2);
  });
  });
});
