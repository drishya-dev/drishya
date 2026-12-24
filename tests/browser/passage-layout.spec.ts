import { appendFileSync, copyFileSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import {snapshot,rowsOf,violations} from './passage-geometry.ts';
import { App } from '../../apps/daemon/src/app.ts';
import { startServer, type RunningServer } from './browser-server.ts';

// READ-4 guard. Passage layout is plain CSS wrap (flex-wrap in .ops-row) plus order wires drawn by FlowConnections.
// This pins what must stay true at every supported desktop width: reading order is row-major, a wrapped row never
// starts with a card that would have fitted on the row above, every consecutive pair has a wire that starts on the
// previous card's edge, ends on the next card's edge and never crosses a card, and the row structure of three
// recordings does not drift. A tall viewport keeps every card visible, because wires are drawn for visible cards only.
const WIDTHS = [1024, 1280, 1440, 1920] as const;
type Recording = 'claude' | 'codex' | 'wrap';

let dir: string, app: App, server: RunningServer, pinnedId: string, live: string, liveId: string; const ids = {} as Record<Recording, string>;
test.beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-passage-layout-'));
  app = new App(join(dir, 'data'));
  ids.claude = (await app.ingest.importSource('claude-code', resolve('fixtures/synthetic/claude/checkout-fix.jsonl'))).recordingId;
  ids.codex = (await app.ingest.importSource('codex', resolve('fixtures/synthetic/codex/rollout-checkout-review.jsonl'))).recordingId;
  // One long passage built to stress the wrap: tiny cards, two wide diffs, a long command title, a source card,
  // and a run of tiny cards that follows a full row.
  const wrap = join(dir, 'wrap.jsonl'); copyFileSync(resolve('fixtures/synthetic/claude/checkout-fix.jsonl'), wrap);
  const base = { cwd: '/home/dev/shop', sessionId: 'c0ffee00-0000-4000-8000-000000000002', version: '2.1.0' };
  let at = Date.parse('2026-10-05T12:30:00.000Z');
  const row = (r: object) => { at += 1000; appendFileSync(wrap, JSON.stringify({ ...base, timestamp: new Date(at).toISOString(), uuid: randomUUID(), ...r }) + '\n'); };
  const uses: object[] = []; const results: object[] = [];
  const tool = (n: string, name: string, input: object, out: string) => { uses.push({ type: 'tool_use', id: n, name, input }); results.push({ type: 'tool_result', tool_use_id: n, content: out }); };
  const before = Array.from({ length: 30 }, (_, i) => `  const value${i} = compute(${i}, "a fairly long argument string number ${i}");`).join('\n');
  const after = before.replace(/value/g, 'item');
  tool('p1', 'Bash', { command: 'ls' }, 'ok');
  tool('p2', 'Edit', { file_path: '/home/dev/shop/src/wide.ts', old_string: before, new_string: after }, 'edited');
  tool('p3', 'Bash', { command: 'pwd' }, '/home/dev/shop');
  tool('p4', 'Bash', { command: 'node --experimental-strip-types scripts/some-very-long-script-name-that-keeps-going.ts --flag-one --flag-two --flag-three --flag-four' }, 'done');
  tool('p5', 'Grep', { pattern: 'needle' }, 'a.ts:1:needle');
  tool('p6', 'Read', { file_path: '/home/dev/shop/src/a.ts' }, '1\texport const a = 1;');
  tool('p7', 'Edit', { file_path: '/home/dev/shop/src/b.ts', old_string: 'one', new_string: 'two' }, 'edited');
  for (const [n, command, out] of [['p8', 'git status --short', ''], ['p9', 'echo a', 'a'], ['p10', 'echo b', 'b'], ['p11', 'echo c', 'c']] as const) tool(n, 'Bash', { command }, out);
  tool('p12', 'Write', { file_path: '/home/dev/shop/src/new.ts', content: before }, 'written');
  row({ type: 'assistant', message: { id: 'wrap-a', role: 'assistant', content: uses } });
  row({ type: 'user', message: { role: 'user', content: results } });
  row({ type: 'assistant', message: { id: 'wrap-b', role: 'assistant', content: [{ type: 'text', text: 'Done with the wrap passage.' }] } });
  ids.wrap = (await app.ingest.importSource('claude-code', wrap)).recordingId;
  // A longer captured checklist changes the prompt allocation without changing card sizes.
  const todos = Array.from({length: 12}, (_, i) => ({content: `Task ${i + 1}`, status: i ? 'pending' : 'in_progress'}));
  const pinned = join(dir, 'pinned-wrap.jsonl');
  const pinnedRows = [
    {type:'user',message:{role:'user',content:'Review the work'}},
    {type:'assistant',message:{id:'pin-a',role:'assistant',content:[{type:'tool_use',id:'pin',name:'TodoWrite',input:{todos}},...uses]}},
    {type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:'pin',content:'Updated'},...results]}},
  ];
  writeFileSync(pinned,pinnedRows.map((r,i)=>JSON.stringify({...base,timestamp:new Date(at+i*1000).toISOString(),uuid:`pin-${i}`,...r})).join('\n')+'\n');
  pinnedId = (await app.ingest.importSource('claude-code', pinned)).recordingId;
  // #633: a live recording that the append test grows one card at a time.
  live = join(dir, 'live-wrap.jsonl'); copyFileSync(resolve('fixtures/synthetic/claude/checkout-fix.jsonl'), live);
  liveId = (await app.ingest.importSource('claude-code', live)).recordingId;
  server = await startServer({ app, port: 0, token: 'synthetic-passage-layout' });
  app.ingest.startLive(liveId);
});

test('open checklist and rapid history scrolling retain wire geometry', async ({page}) => {
  await page.setViewportSize({width:1280,height:1000});
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${pinnedId}`);
  await expect(page.locator('.history .op .skeleton')).toHaveCount(0);
  await page.evaluate(()=>document.fonts.ready);
  await expect(page.locator('.plan-card[role=group] li')).toHaveCount(12);
  // Let the finite arrival observer finish before causing a position-only reflow.
  await page.waitForTimeout(1900);
  await expect(page.locator('.plan-card[role=group] li')).toHaveCount(12);
  await expect.poll(async()=>violations(await snapshot(page))).toEqual([]);
  const history=page.locator('.history');
  await history.evaluate(el=>{el.scrollTop=el.scrollHeight;el.scrollTop=0;});
  await expect.poll(async()=>violations(await snapshot(page))).toEqual([]);
  const frame=await snapshot(page); expect(frame.wires.length).toBeGreaterThan(0);
  const collisions=await page.evaluate(()=>{
    const pins=[...document.querySelectorAll('.turn .plan-pinned')].map(el=>el.getBoundingClientRect());
    let count=0;
    for(const path of document.querySelectorAll('[data-flow-link]')){
      const pts=[...(path.getAttribute('d')??'').matchAll(/[ML] (\S+) (\S+)/g)].map(m=>({x:+m[1]!,y:+m[2]!}));
      for(let i=1;i<pts.length;i++){const a=pts[i-1]!,b=pts[i]!;
        if(pins.some(r=>a.x===b.x?a.x>r.left+1&&a.x<r.right-1&&Math.max(a.y,b.y)>r.top+1&&Math.min(a.y,b.y)<r.bottom-1:a.y>r.top+1&&a.y<r.bottom-1&&Math.max(a.x,b.x)>r.left+1&&Math.min(a.x,b.x)<r.right-1))count++;
      }
    }return count;
  });
  expect(collisions).toBe(0);
});
test.afterAll(async () => {
  if (server) await server.close(); if (app) await app.close();
  if (dir) { if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unsafe temporary directory'); rmSync(dir, { recursive: true, force: true }); }
});

async function open(page: Page, recording: Recording, width: number) {
  await page.setViewportSize({ width, height: 6400 });
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids[recording]}`);
  await expect(page.locator('.history article.op[data-op-id]').first()).toBeVisible();
  await expect(page.locator('.history .op .skeleton')).toHaveCount(0);
  await page.evaluate(()=>document.fonts.ready);
}

// Cards per visual row, per passage, per recording (the 'wrap' recording ends with the checkout-fix passages).
// Updated only for the delegated READ-4 wide-patch row contract and the #633 left edge (1280: '1/2' became '1/1/1'); other row goldens are retained.
// The long 'wrap' passage opens with one small centred card and a wide diff. Its later rows start at that small card's left edge, which
// leaves them less room, so it takes two or three more rows than when a wide diff put the whole passage back to centred.
const GOLDEN: Record<Recording, Record<number, string[]>> = {
  claude: { 1024: ['1/1/1', '1/1', '1/1/1', '1/1/1/1'], 1280: ['1/1/1', '2', '2/1', '2/2'], 1440: ['2/1', '2', '2/1', '2/2'], 1920: ['3', '2', '3', '3/1'] },
  codex: { 1024: ['1/1', '1/1/1'], 1280: ['1/1', '2/1'], 1440: ['2', '2/1'], 1920: ['2', '3'] },
  wrap: {
    1024: ['1/1/1', '1/1', '1/1/1/1', '1/1/1/1/1/1/1/1/1/1/1/1'],
    1280: ['1/1/1', '2', '2/2', '1/1/1/1/1/1/1/2/2/1'], // #633: later rows start at row 0's left edge, so the pair after a lone first card no longer fits beside each other
    1440: ['2/1', '2', '2/2', '1/1/1/1/2/1/2/2/1'],
    1920: ['3', '2', '3/1', '1/1/2/2/2/3/1'], // UI-42: the column spans the whole space between the panels, so a row holds one more card
  },
};

for (const recording of ['claude', 'codex', 'wrap'] as const) for (const width of WIDTHS) test(`${recording} @${width}: wrap, order and wires hold`, async ({ page }) => {
  await open(page, recording, width);
  // Wires are measured on a timer and after layout settles; poll until the frame is complete, then it must be clean.
  // The row structure is polled with the violations: under load the first clean-looking frame can still be a half-arrived one.
  const frame = async () => { const s = await snapshot(page); return { found: violations(s), rows: s.passages.map(p => rowsOf(p.cards).map(r => r.length).join('/')) }; };
  await expect.poll(frame, { timeout: 15_000, intervals: [250, 250, 500, 1000] }).toEqual({ found: [], rows: GOLDEN[recording][width] });
  const { passages } = await snapshot(page);
  const pairs = passages.reduce((n, p) => n + Math.max(0, p.cards.length - 1), 0);
  expect(pairs).toBeGreaterThan(0);
  await expect.poll(async () => (await snapshot(page)).wires.length, { timeout: 15_000 }).toBe(pairs);
  if (recording === 'wrap' && width === 1920) await page.screenshot({path:resolve(`.local/read4-${process.env.READ4_PHASE??'after'}-1920.png`)});
});

for (const width of [1024, 1440]) test(`full-row wide edit still grows into bounded hover reading and returns at ${width}px`, async ({ page }) => {
  await page.setViewportSize({width,height:900});
  const bundle=JSON.parse(readFileSync(resolve('apps/ui/public/demo/bundle.json'),'utf8'));
  const op=[...bundle.projection.operations].reverse().find(item=>item.detail.kind==='edit');
  op.detail.hunks=[{oldStart:1,oldLines:1,newStart:1,newLines:76,lines:[' const unchanged = true;',...Array.from({length:75},(_,n)=>`+export const capturedChange${n+1} = ${n+1};`)]}];
  await page.route('**/demo/bundle.json',route=>route.fulfill({json:bundle}));
  await page.goto(new URL('/?demo&experience=modern',server.launchUrl).href);
  await expect(page.locator('.connected-workspace')).toHaveAttribute('style',/--reading-pad-left/); // UI-42: measure the card once the column is placed between the panels
  const card=page.locator(`article[data-op-id="${op.id}"]`);
  await card.scrollIntoViewIfNeeded();
  await expect.poll(()=>card.evaluate(el=>el.getAnimations().filter(a=>a.playState==='running').length)).toBe(0);
  const before=(await card.boundingBox())!, viewport=(await page.locator('.history').boundingBox())!;
  await card.locator('.op-title').hover();await expect(card).toHaveAttribute('data-hover-reading','focused');
  await expect.poll(()=>card.evaluate(el=>el.getAnimations().filter(a=>a.playState==='running').length)).toBe(0);
  const after=(await card.boundingBox())!;
  expect(after.width).toBeGreaterThan(before.width);expect(after.height).toBeGreaterThan(before.height+20);
  expect(after.x).toBeGreaterThanOrEqual(viewport.x+7);expect(after.x+after.width).toBeLessThanOrEqual(viewport.x+viewport.width-7);
  await card.locator('.op-body').evaluate(el=>el.scrollTop=el.scrollHeight);
  await expect(card.locator('.ln-tx').last()).toBeInViewport();
  await page.mouse.move(5,5);await expect(card).not.toHaveAttribute('data-hover-reading',/.+/);
  await expect.poll(async()=>Math.abs((await card.boundingBox())!.width-before.width)).toBeLessThan(1);
});

// #633: when a new card makes a passage wrap, or lands on a later row, every card already on screen keeps its size and
// place: the first row stays centred where it was, and later rows start at its left edge. Cards keep their natural
// widths, so a short last card is never stretched across the row.
test('#633: appending cards never moves or resizes the cards already laid out', async ({ page }) => {
  const at = Date.parse('2026-10-05T13:00:00.000Z');
  const base = { cwd: '/home/dev/shop', sessionId: 'c0ffee00-0000-4000-8000-000000000001', version: '2.1.0' };
  let n = 0;
  const append = (r: object) => appendFileSync(live, JSON.stringify({ ...base, timestamp: new Date(at + ++n * 1000).toISOString(), uuid: randomUUID(), ...r }) + '\n');
  append({ type: 'assistant', message: { id: 'live-intro', role: 'assistant', content: [{ type: 'text', text: 'Growing one passage card by card.' }] } });
  const wideDiff = Array.from({ length: 30 }, (_, i) => `  const value${i} = compute(${i}, "a fairly long argument string number ${i}");`).join('\n');
  const steps: [string, object, string][] = [
    ['Bash', { command: 'ls' }, 'ok'],
    ['Grep', { pattern: 'needle' }, 'a.ts:1:needle'],
    ['Read', { file_path: '/home/dev/shop/src/a.ts' }, '1\texport const a = 1;'],
    ['Bash', { command: 'node --experimental-strip-types scripts/some-very-long-script-name-that-keeps-going.ts --flag-one --flag-two' }, 'done'],
    ['Edit', { file_path: '/home/dev/shop/src/b.ts', old_string: 'one', new_string: 'two' }, 'edited'],
    // A wide diff takes the whole passage: it alone starts further left, and the rows around it stay where they are.
    ['Edit', { file_path: '/home/dev/shop/src/wide.ts', old_string: wideDiff, new_string: wideDiff.replace(/value/g, 'item') }, 'edited'],
    ['Bash', { command: 'git status --short' }, ''],
    ['Read', { file_path: '/home/dev/shop/src/checkout/total.ts' }, '1\texport const total = 0;'],
    ['Bash', { command: 'echo a' }, 'a'],
    ['Grep', { pattern: 'discount' }, 'src/cart/discount.ts:4:discount'],
    ['Bash', { command: 'pwd' }, '/home/dev/shop'],
    ['Read', { file_path: '/home/dev/shop/README.md' }, '1\t# Shop'],
    ['Bash', { command: 'echo b' }, 'b'],
  ];
  // Card boxes of the passage that holds `first`, relative to its row, so following the live edge does not count as motion.
  const layout = (first: string) => page.evaluate((first) => {
    const row = document.querySelector<HTMLElement>(`article.op[data-op-id="${first}"]`)!.closest<HTMLElement>('.ops-row')!;
    const origin = row.getBoundingClientRect();
    return Object.fromEntries([...row.querySelectorAll<HTMLElement>('article.op[data-op-id]')].map(el => { const r = el.getBoundingClientRect(); return [el.dataset.opId!, { x: r.left - origin.left, y: r.top - origin.top, w: r.width }]; }));
  }, first);
  for (const width of [1440, 2000]) {
    await page.setViewportSize({ width, height: 6400 });
    if (width === 1440) {
      await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
      await page.goto(`${server.url}/?experience=modern&motion=0#/r/${liveId}`);
      await expect(page.locator('.history article.op[data-op-id]').first()).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
    }
    // Each width grows the passage from a fresh start: the cards of the previous width are left behind a prose break.
    const ids: string[] = []; let wraps = 0;
    for (const [i, [name, input, out]] of steps.entries()) {
      const id = `live-${width}-${i}`;
      if (i === 0 && width !== 1440) append({ type: 'assistant', message: { id: 'live-break', role: 'assistant', content: [{ type: 'text', text: 'Now at the wide screen.' }] } });
      const before = i === 0 ? {} : await layout(ids[0]!);
      append({ type: 'assistant', message: { id: `msg-${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
      append({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: out }] } });
      await app.ingest.sync(liveId);
      const opId = app.projection(liveId).operations.at(-1)!.id;
      await expect(page.locator(`article.op[data-op-id="${opId}"]`)).toBeVisible();
      await expect(page.locator('.history .op .skeleton')).toHaveCount(0);
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      ids.push(opId);
      const after = await layout(ids[0]!);
      expect(Object.keys(after), 'the passage keeps growing as one row group').toEqual(ids);
      // A card that joins a single, centred first row re-centres it, as before #633. Any other arrival (the one that makes
      // the passage wrap, or one on a later row) leaves every card in place; no arrival ever resizes a card.
      const joinsFirstRow = Math.abs(after[opId]!.y - after[ids[0]!]!.y) < 4;
      if (!joinsFirstRow) wraps++;
      for (const [card, box] of Object.entries(before)) {
        const now = after[card]!;
        expect(Math.abs(now.w - box.w), `${card} width at ${width}px after ${id} arrived`).toBeLessThan(1);
        if (!joinsFirstRow) expect(Math.max(Math.abs(now.x - box.x), Math.abs(now.y - box.y)), `${card} place at ${width}px after ${id} arrived`).toBeLessThan(1);
      }
    }
    const frame = await snapshot(page);
    const passage = frame.passages.find(p => p.cards.some(c => c.id === ids[0]))!;
    expect(rowsOf(passage.cards).length, `the passage wraps at ${width}px`).toBeGreaterThan(2);
    expect(wraps, 'arrivals after the first row was full were checked for motion').toBeGreaterThan(3);
    expect(violations({ ...frame, passages: [passage], wires: [] }).filter(v => !v.includes('wire'))).toEqual([]);
    const [head, wide] = [passage.cards[0]!, passage.cards.find(c => c.wideDiff)!];
    expect(head.l - wide.l, `the wide diff starts left of the shared edge at ${width}px`).toBeGreaterThan(20);
  }
});

// #633: a too wide card's width is pinned while the passage is wrapped. A window resize, hover
// reading and the card itself becoming narrow and wide again must all end in the same layout, and hovering moves no other card.
test('#633: a wide card follows resizes, hover reading and its own width changing', async ({ page }) => {
  const cards = async () => (await snapshot(page)).passages.at(-1)!.cards.map(c => [Math.round(c.l), Math.round(c.t), Math.round(c.r - c.l)].join());
  const edges = async () => violations({ ...await snapshot(page), wires: [] }).filter(v => !v.includes('wire'));
  await open(page, 'wrap', 1920);
  await expect.poll(edges).toEqual([]);
  const wide = await cards();
  await page.setViewportSize({ width: 1440, height: 6400 });
  await expect.poll(edges).toEqual([]);
  const narrow = await cards(); expect(narrow).not.toEqual(wide);
  await page.setViewportSize({ width: 1920, height: 6400 });
  await expect.poll(cards).toEqual(wide);
  await expect.poll(edges).toEqual([]);

  // Lift the wide diff for reading: its slot holds the row, so every other card stays. Then it goes back to its place.
  const passage = (await snapshot(page)).passages.at(-1)!, id = passage.cards.find((c, i) => i > 0 && c.wideDiff)!.id;
  const others = async () => (await snapshot(page)).passages.at(-1)!.cards.filter(c => c.id !== id).map(c => [Math.round(c.l), Math.round(c.t)].join());
  const still = await others();
  const card = page.locator(`article[data-op-id="${id}"]`);
  await card.locator('.op-title').hover();
  await expect(card).toHaveAttribute('data-hover-reading', 'focused');
  expect(await others()).toEqual(still);
  await page.mouse.move(5, 5);
  await expect(card).not.toHaveAttribute('data-hover-reading', /.+/);
  await expect.poll(cards).toEqual(wide);

  // The wide diff turns into a narrow card and back, with no change to the window: its pinned width must not hold it wide.
  await card.evaluate(el => el.classList.remove('shape-wide'));
  await expect.poll(async () => (await card.boundingBox())!.width).toBeLessThan(700);
  await expect.poll(edges).toEqual([]);
  await card.evaluate(el => el.classList.add('shape-wide'));
  await expect.poll(cards).toEqual(wide);
});
