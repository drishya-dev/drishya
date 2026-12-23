import { openChanges, openGitDestination } from './git-navigation.ts';
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { App } from '../../apps/daemon/src/app.ts';
import { startServer, type RunningServer } from './browser-server.ts';
import {openSessionReview} from './session-review.ts';

let dir: string, root: string, app: App, server: RunningServer;
const ids: Record<string, string> = {};
// The composer rests as a one-line pill until there is something to say (LIVE-2); journeys that type or measure it open it first.
async function openComposer(page:Page) {
  const composer=page.getByRole('region',{name:'Harness prompt'});await expect(composer).toBeVisible();
  const pill=composer.getByRole('button',{name:'Expand prompt',exact:true});if(await pill.count())await pill.click();
  await expect(composer.getByRole('button',{name:'Minimize prompt',exact:true})).toBeVisible();
  await settled(composer);
}
// An opening or resize transition can start a frame after the state change; collect animations only after two frames.
async function settled(node:Locator) {
  await node.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
  await node.evaluate(el=>Promise.all(el.getAnimations({subtree:true}).map(animation=>animation.finished.catch(()=>undefined))));
}
async function pauseSurfaceAtCreation(surface:Locator) {
  return surface.evaluateHandle(node=>{
    const original=Element.prototype.animate;
    Element.prototype.animate=function(frames,options) {
      const animation=original.call(this,frames,options);
      if(this===node||node.contains(this)){animation.pause();animation.currentTime=0;}
      return animation;
    };
    return ()=>{Element.prototype.animate=original;};
  });
}
async function pasteDraft(editor:Locator,text:string) {
  await editor.focus();await editor.press('ControlOrMeta+a');
  await editor.evaluate((node,text)=>{const data=new DataTransfer();data.setData('text/plain',text);node.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));},text);
}

test('prompt minimize and reversal share measured bounds without changing layout each animation frame',async({page})=>{
 await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
 await page.goto(`${server.url}/?experience=modern#/r/${ids.codex}`);
 const composer=page.getByRole('region',{name:'Harness prompt'});await expect(composer).toBeVisible();
 await openComposer(page);
 const before=(await composer.boundingBox())!;
 expect(before.width).toBeGreaterThan(500);
 // Pause at creation: an IPC round trip can outlast the entire short morph under load.
 const restoreComposerAnimation=await pauseSurfaceAtCreation(composer);
 await composer.getByRole('button',{name:'Minimize prompt',exact:true}).click();
 const pause=async(time:number)=>composer.evaluate((node,time)=>{for(const animation of node.getAnimations({subtree:true})){animation.pause();animation.currentTime=time;}const box=node.getBoundingClientRect();return {x:box.x,y:box.y,width:box.width,height:box.height};},time);
 const start=await pause(0);for(const key of ['x','y','width','height'] as const)expect(Math.abs(start[key]-before[key]),key).toBeLessThan(1.5);
 await page.screenshot({path:resolve('.local/prompt-reflow-start.png')});
 expect(Math.abs((await composer.boundingBox())!.width-before.width)).toBeLessThan(1.5);
 const middle=await pause(90);expect(middle.width).toBeGreaterThan(180);expect(middle.width).toBeLessThan(before.width);
 await page.screenshot({path:resolve('.local/prompt-reflow-middle.png')});
 expect((await composer.locator('[data-surface-label]').boundingBox())!.height).toBeLessThan(30);
 await composer.getByRole('button',{name:'Expand prompt',exact:true}).click({force:true});const reversed=await pause(0);
 for(const key of ['x','y','width','height'] as const)expect(Math.abs(reversed[key]-middle[key]),`reversed ${key}`).toBeLessThan(1.5);
 await composer.evaluate(node=>node.getAnimations({subtree:true}).forEach(animation=>animation.finish()));await restoreComposerAnimation.evaluate(restore=>restore());await restoreComposerAnimation.dispose();
 await expect.poll(()=>composer.evaluate(node=>Math.abs(parseFloat(getComputedStyle(node.closest('.viewer')!).getPropertyValue('--composer-gap'))-24-node.offsetHeight))).toBeLessThanOrEqual(3);
 await composer.getByRole('button',{name:'Minimize prompt',exact:true}).focus();await page.keyboard.press('Enter');expect(await composer.evaluate(node=>node.getAnimations().length)).toBe(0);
 await page.emulateMedia({reducedMotion:'reduce'});await composer.getByRole('button',{name:'Expand prompt',exact:true}).click();expect(await composer.evaluate(node=>node.getAnimations().length)).toBe(0);
 for(const width of [390,320]){await page.setViewportSize({width,height:844});const box=(await composer.boundingBox())!;expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(width+1);}
});

test('toolbox minimizes from actual bounds and keeps its compact icon and independent scroll',async({page})=>{
 await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern#/r/${ids['claude-code']}`);
 const toolbox=page.locator('.modern-tool-station');await expect(toolbox).toBeVisible();
 // Inventory may arrive and recenter the expanded dock before the click. The
 // morph's origin is its actual click-time bounds, not an earlier IPC snapshot.
 const captureBefore=await toolbox.evaluateHandle(node=>{
  let before:{x:number;y:number;width:number;height:number}|undefined;
  node.addEventListener('click',()=>{const box=node.getBoundingClientRect();before={x:box.x,y:box.y,width:box.width,height:box.height};},{capture:true,once:true});
  return ()=>{if(!before)throw Error('Toolbox click was not captured');return before;};
 });
 // Pause at creation so an IPC round trip cannot outlast the morph before measurement.
 const restoreToolboxAnimation=await pauseSurfaceAtCreation(toolbox);
 await toolbox.getByRole('button',{name:'Minimize toolbox',exact:true}).click();
 const before=await captureBefore.evaluate(read=>read());await captureBefore.dispose();
 const start=await toolbox.evaluate(node=>{for(const animation of node.getAnimations({subtree:true})){animation.pause();animation.currentTime=0;}const box=node.getBoundingClientRect();return {x:box.x,y:box.y,width:box.width,height:box.height};});
 for(const key of ['x','y','width','height'] as const)expect(Math.abs(start[key]-before[key]),key).toBeLessThan(1.5);
 expect((await toolbox.locator('[data-surface-label] svg').boundingBox())!.height).toBeLessThan(24);
 await toolbox.evaluate(node=>node.getAnimations({subtree:true}).forEach(animation=>animation.finish()));await restoreToolboxAnimation.evaluate(restore=>restore());await restoreToolboxAnimation.dispose();
 const compact=toolbox.getByRole('button',{name:'Expand toolbox',exact:true});
 expect(await compact.evaluate(button=>{
  const box=button.getBoundingClientRect();
  return button.contains(document.elementFromPoint(box.right-2,box.top+box.height/2));
 })).toBe(true);
 await toolbox.getByRole('button',{name:'Expand toolbox',exact:true}).click();await toolbox.evaluate(node=>node.getAnimations({subtree:true}).forEach(animation=>animation.finish()));
 await expect(page.getByRole('complementary',{name:'Tools and agents'})).toBeVisible();
 await expect(page.getByRole('dialog',{name:'Toolbox',exact:true})).toHaveCount(0);
 await page.emulateMedia({reducedMotion:'reduce'});await toolbox.getByRole('button',{name:'Minimize toolbox',exact:true}).click();expect(await toolbox.evaluate(node=>node.getAnimations().length)).toBe(0);
 await page.setViewportSize({width:600,height:844});await page.getByRole('button',{name:'Tools',exact:true}).click();await toolbox.getByRole('button',{name:'Expand toolbox',exact:true}).click();await expect(toolbox.locator('.modern-toolbox')).toBeVisible();await toolbox.getByRole('button',{name:'Minimize toolbox',exact:true}).click();await expect(toolbox.getByRole('button',{name:'Expand toolbox',exact:true})).toBeVisible();
});

test.beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-fresh-')); root = join(dir, 'shop');
  cpSync(resolve('fixtures/synthetic/workspace/shop'), root, { recursive: true });
  writeFileSync(join(root,'src/cart/reading.ts'),Array.from({length:450},(_,i)=>`export const reviewLine${i+1} = ${i+1};`).join('\n'));
  writeFileSync(join(root,'src/cart/large.ts'),Array.from({length:10000},(_,i)=>`export const largeLine${i+1} = ${i+1};`).join('\n'));
  writeFileSync(join(root,'src/cart/comparison.ts'),Array.from({length:1500},(_,i)=>`export const baseLine${i+1} = ${i+1};`).join('\n'));
  writeFileSync(join(root,'src/cart/endings.ts'),'function run() {\r\n    return 42;\r\n}\r\n');
  writeFileSync(join(root,'src/cart/mixed.ts'),'const first = 1;\r\nconst second = 2;\n');
  writeFileSync(join(root,'src/cart/versions.ts'),'export const version = 1;\n');
  writeFileSync(join(root,'README.md'),'# Workspace guide\n\nA **readable** document.\n\n| Feature | State |\n| --- | --- |\n| Reading | Ready |\n\n> Current source, safely rendered.\n\n```ts\nexport const ready = true;\n```\n');
  writeFileSync(join(root,'large-document.md'),Array.from({length:6000},(_,n)=>`Markdown source line ${n+1}`).join('\n'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true });
  git('init'); git('config', 'user.name', 'Synthetic'); git('config', 'user.email', 'synthetic@example.invalid');
  git('add', '.'); git('commit', '-m', 'synthetic workspace');
  writeFileSync(join(root, 'src/cart/total.ts'), 'export const total = 42;\n');
  app = new App(join(dir, 'store'));
  for (const [adapter, fixture] of [['claude-code', 'claude/checkout-fix.jsonl'], ['codex', 'codex/rollout-checkout-review.jsonl']]) {
    const source = join(dir, `${adapter}.jsonl`);
    writeFileSync(source, readFileSync(resolve(`fixtures/synthetic/${fixture}`), 'utf8').replaceAll('/home/dev/shop', root.replaceAll('\\', '/')));
    ids[adapter!] = (await app.ingest.importSource(adapter!, source)).recordingId;
  }
  const reviewJournal=join(dir,'review-pages.jsonl'), timestamp='2026-10-16T00:00:00Z';
  const reviewRows=[JSON.stringify({timestamp,type:'session_meta',payload:{id:'review-pages',cwd:root.replaceAll('\\','/')}})];
  for(let index=0;index<70;index++) {
    reviewRows.push(JSON.stringify({timestamp,type:'response_item',payload:{type:'function_call',name:'exec_command',call_id:`review-${index}`,arguments:JSON.stringify({cmd:`npm test -- review-case-${index}`})}}));
    reviewRows.push(JSON.stringify({timestamp,type:'response_item',payload:{type:'function_call_output',call_id:`review-${index}`,output:'1 passed'}}));
  }
  writeFileSync(reviewJournal,reviewRows.join('\n')+'\n');
  ids.review=(await app.ingest.importSource('codex',reviewJournal)).recordingId;
  server = await startServer({ app, port: 0, token: 'synthetic-independent-design' });
});
test.beforeEach(async({request})=>{await request.delete(`${server.url}/v1/working-locations`,{headers:{authorization:`Bearer ${server.token}`,'content-type':'application/json'}});});

test.afterEach(async () => {
  if (server) await server.close(); if (app) await app.close();
  if (dir) { if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unsafe temporary directory'); rmSync(dir, { recursive: true, force: true }); }
});

test('opening stored history catches up its native journal and enables live observation',async({page})=>{
  const path=join(dir,'catch-up.jsonl'), timestamp='2026-10-16T12:00:00Z';
  const meta=JSON.stringify({timestamp,type:'session_meta',payload:{id:'catch-up',cwd:root}})+'\n';
  writeFileSync(path,meta);
  const {recordingId}=await app.ingest.importSource('codex',path);
  writeFileSync(path,meta+JSON.stringify({timestamp,type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'JOURNAL_CATCHUP_CONFIRMED'}]}})+'\n');
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${recordingId}`);
  await expect(page.locator('.history')).toContainText('JOURNAL_CATCHUP_CONFIRMED');
  expect(app.ingest.isLive(recordingId)).toBe(true);
});

test('Modern settings resets section reading, follows responsive tab orientation and retains native select semantics',async({page})=>{
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.getByRole('button',{name:'Workspace settings',exact:true}).click();
  const settings=page.getByRole('dialog',{name:'Workspace settings',exact:true});
  const nav=settings.getByRole('tablist',{name:'Settings sections',exact:true});
  await expect(nav).toHaveAttribute('aria-orientation','vertical');
  await settings.getByRole('tab',{name:'Reading',exact:true}).click();
  const panel=settings.locator('.modern-settings-content');
  await panel.evaluate(node=>{node.scrollTop=node.scrollHeight;});
  await expect.poll(()=>panel.evaluate(node=>node.scrollTop)).toBeGreaterThan(0);
  await settings.getByRole('tab',{name:'Appearance',exact:true}).click();
  await expect.poll(()=>panel.evaluate(node=>node.scrollTop)).toBe(0);
  await settings.getByRole('tab',{name:'Reading',exact:true}).click();
  const select=settings.getByRole('combobox',{name:'Exposed reasoning detail',exact:true});
  await select.selectOption('collapsed');await select.focus();await page.keyboard.press('Space');await page.keyboard.press('Escape');
  await expect(select).toBeFocused();await expect(select).toHaveValue('collapsed');await expect(settings).toBeVisible();
  await page.setViewportSize({width:390,height:844});await expect(nav).toHaveAttribute('aria-orientation','horizontal');
  await settings.getByRole('tab',{name:'Reading',exact:true}).focus();await page.keyboard.press('End');
  // Modern-only Release 1 ends its settings sections at Keyboard.
  await expect(settings.getByRole('tab',{name:'Keyboard',exact:true})).toBeFocused();
  await expect(settings.getByRole('tab',{name:'Keyboard',exact:true})).toHaveAttribute('aria-selected','true');
  expect(await panel.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:resolve('.local/settings-phone-navigation-refined.png')});
  await page.keyboard.press('Escape');await expect(settings).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Workspace settings',exact:true})).toBeFocused();
});

test('Modern composer keeps its target and state visible, with direct Files and Workspace navigation',async({page})=>{
  const state={available:true,state:'idle',harness:'codex',tools:[],inventory:'unknown',approvals:[],output:''};
  await page.route('**/controller',route=>route.fulfill({json:state}));
  await page.route('**/workspace',route=>route.fulfill({json:{approved:true,root,scope:'current-workspace'}}));
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  const composer=page.getByRole('region',{name:'Harness prompt',exact:true});
  await openComposer(page);
  for(const width of [1440,600,390]) {
    await page.setViewportSize({width,height:900});
    await expect(composer.locator('.modern-composer-location')).toContainText('shop');
    await expect(composer.locator('.modern-composer-identity')).toHaveAttribute('title',new RegExp(`Recording: ${ids.codex!.replace(/[^\w-]/g,'.')}`));
    // UI-28: no resting status word and no "replied 3 m ago" line; the composer says nothing while there is nothing to say.
    await expect(composer.getByText(/replied .* ago|Native defaults/)).toHaveCount(0);
    expect(await composer.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
    const promptBox=(await composer.boundingBox())!;
    for(const control of [page.getByRole('button',{name:'Tools',exact:true}),page.getByRole('switch',{name:'Automatically follow new work',exact:true})]) {
      if(!await control.isVisible())continue;
      await expect.poll(async()=>{const box=(await control.boundingBox())!;return Math.max(0,Math.min(box.x+box.width,promptBox.x+promptBox.width)-Math.max(box.x,promptBox.x))*Math.max(0,Math.min(box.y+box.height,promptBox.y+promptBox.height)-Math.max(box.y,promptBox.y));}).toBeLessThan(1);
    }
  }
  await page.screenshot({path:resolve('.local/composer-visible-target-phone.png')});
  await page.keyboard.press('Control+k');
  const nav=page.getByRole('dialog',{name:'Navigate workspace',exact:true});
  await expect(nav).toBeVisible();
  await nav.getByRole('combobox').fill('Open developer workspace');await page.keyboard.press('Enter');
  const desk=page.getByRole('region',{name:'Developer workspace',exact:true});await expect(desk).toBeVisible();
  await desk.getByRole('button',{name:'Back to agent',exact:true}).click();
  await page.keyboard.press('Control+k');await nav.getByRole('combobox').fill('Browse workspace files');await page.keyboard.press('Enter');
  await expect(page.getByRole('complementary',{name:'Repository files',exact:true})).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Find repository files',exact:true})).toBeFocused();
});

test('Home surfaces changed imported journals and keeps filter menus keyboard accessible',async({page})=>{
  const recording=app.store.getRecording(ids.codex!)!;
  await page.route('**/v1/sources',route=>route.fulfill({json:{sources:[{adapterId:'codex',harness:'codex',path:'synthetic-current.jsonl',cwd:root,title:recording.title,modifiedAt:new Date().toISOString(),bytes:999999999,importedRecordingId:recording.id}],errors:[]}}));
  await page.goto(server.launchUrl);await expect(page.locator('.mh-home')).toBeVisible();
  await expect(page.getByText('Journal updated',{exact:true})).toBeVisible();
  const filter=page.getByRole('combobox',{name:'Harness',exact:true});
  await filter.selectOption('codex');await expect(filter).toHaveValue('codex');
  await filter.focus();await page.keyboard.press('Space');await page.keyboard.press('Escape');
  await expect(filter).toBeFocused();await expect(filter).toHaveValue('codex');
  await filter.click();await page.getByRole('heading',{name:'Your sessions.'}).click();
  await expect(filter).toHaveValue('codex');
  await page.screenshot({path:resolve('.local/home-refined-filters.png')});
});

test('workspace destinations leave the previous owner and reveal the requested view',async({page})=>{
  await page.goto(server.launchUrl);await expect(page.locator('.mh-home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  const desk=page.getByRole('region',{name:'Developer workspace',exact:true});
  const go=async(name:string)=>{await page.keyboard.press('Control+k');const nav=page.getByRole('dialog',{name:'Navigate workspace',exact:true});await nav.getByRole('combobox').fill(name);await nav.getByRole('option').filter({hasText:name}).click();};
  await page.getByRole('button',{name:'Open developer workspace',exact:true}).click();await expect(desk).toBeVisible();
  await go('Explore repository map');await expect(desk).toHaveCount(0);await expect(page.locator('.map-tools')).toBeVisible();
  await go('Browse workspace files');await expect(page.locator('.map-tools')).toHaveCount(0);await expect(page.getByRole('textbox',{name:'Find repository files',exact:true})).toBeFocused();
  await page.getByRole('button',{name:'Open developer workspace',exact:true}).click();await expect(desk).toBeVisible();
  await go('Return to latest activity');await expect(desk).toHaveCount(0);await expect(page.locator('.history')).toBeVisible();await expect(page.locator('.map-tools')).toHaveCount(0);
});
test('Home dense sessions remain reachable through virtualization and responsive resizing',async({page})=>{
  const base=app.store.getRecording(ids.codex!)!;
  const recordings=Array.from({length:160},(_,index)=>({...base,id:`density-${index}`,title:`Session ${String(index).padStart(3,'0')} · ${index%3===0?'Review a long workspace path and its complete verification — परीक्षण 🚀':'Read changes'}`,workspaceRoot:index%2===0?'/work/alpha':'/work/beta',lastSourceTime:new Date(Date.now()-index*3600000).toISOString()}));
  await page.route(/\/v1\/recordings$/,route=>route.fulfill({json:{recordings}}));
  await page.route('**/v1/sources',route=>route.fulfill({json:{sources:[],errors:[]}}));
  await page.setViewportSize({width:1440,height:960});await page.goto(server.launchUrl);
  const list=page.locator('.mh-session-list'),rows=page.locator('.mh-session');
  await expect(rows.first()).toBeVisible();
  expect(await rows.first().evaluate(node=>node.getBoundingClientRect().height)).toBe(64);
  expect(await rows.first().locator('.mh-session-open>span').evaluate(node=>parseFloat(getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(12);
  await list.evaluate(node=>{node.scrollTop=1200;});
  await expect.poll(()=>list.evaluate(node=>node.scrollTop)).toBe(1200);
  await expect.poll(()=>list.evaluate(node=>{const edge=node.getBoundingClientRect().top;return [...node.querySelectorAll('.mh-session')].find(row=>row.getBoundingClientRect().bottom>edge+1)?.querySelector('strong')?.getAttribute('title');})).toMatch(/^Session /);
  const key=await list.evaluate(node=>{const edge=node.getBoundingClientRect().top;return [...node.querySelectorAll('.mh-session')].find(row=>row.getBoundingClientRect().bottom>edge+1)?.querySelector('strong')?.getAttribute('title');});
  await page.setViewportSize({width:390,height:844});
  await expect.poll(()=>rows.first().evaluate(node=>node.getBoundingClientRect().height)).toBe(84);
  await expect.poll(()=>list.evaluate(node=>{const edge=node.getBoundingClientRect().top;return [...node.querySelectorAll('.mh-session')].find(row=>row.getBoundingClientRect().bottom>edge+1)?.querySelector('strong')?.getAttribute('title');})).toBe(key);
  expect(await page.locator('.mh-home').evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
  await list.evaluate(node=>{node.scrollTop=0;});
  const seen=new Set<string>();
  for(let index=0;index<160&&seen.size<160;index++) {
    for(const title of await rows.locator('strong').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('title')!)))seen.add(title);
    await list.evaluate(node=>{node.scrollTop+=Math.max(100,node.clientHeight*.8);});
    // Let the virtual list paint the rows for this position before reading them (two frames), or a slow runner skips some.
    await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    await page.waitForTimeout(25);
  }
  expect(seen.size,'No session should be skipped when more virtual rows are loaded').toBe(160);
  await expect(rows.filter({hasText:'Session 159'})).toBeVisible();
  await page.setViewportSize({width:390,height:640});
  expect(await list.evaluate(node=>node.clientHeight)).toBeGreaterThan(120);
  await page.screenshot({path:resolve('.local/home-dense-phone-short.png')});
});

// The previous independent shell was retired by the builder. These tests protect
// the new contract: Modern shares Legacy behavior and only changes its surroundings.
for (const adapter of ['claude-code', 'codex']) test(`Modern ${adapter}: imported session, home, settings and reload`, async ({ page }) => {
  await page.goto(server.launchUrl);
  await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids[adapter]}`);
  await expect(page.locator('html')).toHaveAttribute('data-ui-version', 'modern');
  await expect(page.locator('html')).toHaveAttribute('data-experience', 'classic');
  await expect(page.locator('.history')).toBeVisible();
  await expect(page.locator('.history')).toContainText(/checkout|discount|total/);
  await expect(page.locator('.fresh-app,.fr-action,.cv-workspace')).toHaveCount(0);
  await page.getByRole('button', { name: 'Workspace settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Workspace settings' });
  await expect(settings.getByRole('button', { name:'Midnight',exact:true })).toBeVisible();
  await settings.getByRole('button', { name:'Midnight',exact:true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-palette', 'midnight');
  await settings.getByRole('button', { name:'Close Workspace settings' }).click();
  await expect(settings).toHaveCount(0);
  await page.reload(); await expect(page.locator('.history')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-palette', 'midnight');
  await page.getByRole('button', { name:'Drishya',exact:true }).click();
  await expect(page.locator('.home')).toBeVisible();
  await page.goBack(); await expect(page.locator('.history')).toBeVisible();
});

test('Modern preserves action materials, layout and native graph controls on reopening', async ({ page }) => {
  await page.setViewportSize({width:1440,height:900});
  const inspect = async (version:string) => {
    await page.goto(`${server.url}/?demo&experience=${version}&motion=0`);
    const history=page.locator('.history');await expect(history).toBeVisible();
    await history.dispatchEvent('wheel',{deltaY:-1});
    await history.evaluate(el=>{el.scrollTop=0;el.dispatchEvent(new Event('scroll'));});
    await expect.poll(()=>history.evaluate(el=>el.scrollTop)).toBe(0);
    await expect(page.locator('.history article.op').first()).toBeVisible();
    return page.evaluate(() => [...document.querySelectorAll('.history article.op')].slice(0,6).map(el => {
      // Modern names an MCP tool once, in the card header; Legacy repeats it above the arguments.
      const css=getComputedStyle(el), copy=el.cloneNode(true) as Element; copy.querySelectorAll('.mcp-tool').forEach(node=>node.remove()); return { id:el.getAttribute('data-op-id'), text:copy.textContent, background:css.backgroundColor, border:css.borderRadius, size:css.fontSize, width:Math.round(el.getBoundingClientRect().width) };
    }));
  };
  const first=await inspect('modern'), modern=await inspect('modern');
  // Reopening preserves captured content, allocation and type.
  expect(modern.map(({background:_,...material})=>material)).toEqual(first.map(({background:_,...material})=>material));
  expect(modern.every(material=>material.background==='rgb(18, 18, 18)')).toBe(true);
  await page.getByRole('button',{name:'Explore repository map'}).click();
  await expect(page.getByRole('button',{name:'Back to work',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Workspace settings',exact:true}).click();
  const settings=page.getByRole('dialog',{name:'Workspace settings'});
  await settings.getByRole('tab',{name:'Reading',exact:true}).click();
  await expect(settings.getByRole('checkbox',{name:/3D repository map/})).toBeVisible();
  await expect(settings.getByRole('checkbox',{name:/Slow background orbit/})).toBeVisible();
});

test('Modern chrome fits wide and narrow desktop viewports; panels and settings remain reachable', async ({ page }) => {
  await page.goto(`${server.url}/?demo&experience=modern&motion=0`);
  for (const [width,height] of [[1920,1080],[1280,720],[900,600],[600,900]]) {
    await page.setViewportSize({width,height});
    await expect(page.locator('.history')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const header=(await page.locator('.modern-session-header').boundingBox())!;
    const title=(await page.locator('.modern-session-header .brand').boundingBox())!;
    const actions=(await page.locator('.modern-session-header .studio-actions').boundingBox())!;
    const scale=await page.evaluate(()=>parseFloat(getComputedStyle(document.documentElement).fontSize)/16);
    expect(header.height).toBeLessThanOrEqual(64*scale);
    expect(title.y).toBeGreaterThanOrEqual(header.y);
    expect(title.y+title.height).toBeLessThanOrEqual(header.y+header.height);
    expect(title.x+title.width).toBeLessThanOrEqual(actions.x);
    await page.getByRole('button',{name:'Workspace settings',exact:true}).click();
    const dialog=page.getByRole('dialog',{name:'Workspace settings'});
    await expect(dialog).toBeVisible();
    const box=(await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x+box.width).toBeLessThanOrEqual(width+1);
    await dialog.getByRole('button',{name:'Close Workspace settings'}).click();
    if(width<=820) await page.getByRole('button',{name:'Tools',exact:true}).click();
    await expect(page.locator('.workbench-station')).toBeVisible();
    const rail=(await page.locator('.workbench-station').boundingBox())!;
    expect(rail.x).toBeGreaterThanOrEqual(0); expect(rail.x+rail.width).toBeLessThanOrEqual(width+1);
  }
});

test('Modern omits the session capsule while utilities center and fresh folders start closed',async({page})=>{
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  await expect(page.locator('.modern-session-header .studio-session')).toHaveCount(0);
  expect(await page.locator('.modern-session-header').evaluate(el=>getComputedStyle(el,'::after').content)).toBe('none');
  for(const selector of ['.settings-open','.workspace-menu>summary','.search-open']) {
    const button=page.locator(`.modern-session-header ${selector}`),glyph=button.locator('svg');
    const outer=(await button.boundingBox())!,inner=(await glyph.boundingBox())!;
    expect(Math.abs(outer.x+outer.width/2-inner.x-inner.width/2)).toBeLessThan(1);
    expect(Math.abs(outer.y+outer.height/2-inner.y-inner.height/2)).toBeLessThan(1);
  }
  const folders=page.locator('.folder-tree .folder-row');await expect(folders.first()).toBeVisible();
  for(const folder of await folders.all())await expect(folder).toHaveAttribute('aria-expanded','false');
  const composer=page.getByRole('region',{name:'Harness prompt'}),minimize=composer.getByRole('button',{name:'Minimize prompt',exact:true});
  await openComposer(page);
  const capsule=(await composer.boundingBox())!,control=(await minimize.boundingBox())!;
  expect(control.y).toBeGreaterThanOrEqual(capsule.y);expect(control.y+control.height).toBeLessThanOrEqual(capsule.y+capsule.height);
});

test('Modern native composer keeps attachments, outside dismissal and explicit consent', async ({ page }) => {
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  const composer=page.getByRole('region',{name:'Harness prompt'});
  await openComposer(page);
  await expect(composer).toBeVisible();
  await composer.getByRole('textbox',{name:'Prompt for selected harness session'}).fill('Inspect the checkout condition');
  await expect(composer.getByRole('button',{name:'Attach',exact:true})).toBeVisible();
  await expect(composer.getByRole('button',{name:'Enable this workspace',exact:true})).toBeVisible();
  await page.locator('.history').click({position:{x:8,y:160}});
  await expect(composer.getByRole('button',{name:'Enable this workspace',exact:true})).toBeVisible();
  await expect(composer.getByRole('button',{name:'Send prompt',exact:true})).toBeDisabled();
  await composer.getByLabel('Choose prompt files').setInputFiles({name:'note.txt',mimeType:'text/plain',buffer:Buffer.from('Synthetic attachment for local testing')});
  await expect(composer.getByRole('button',{name:'Remove attachment note.txt'})).toBeVisible();
  await composer.getByRole('button',{name:'Remove attachment note.txt'}).click();
  await expect(composer.getByRole('button',{name:'Remove attachment note.txt'})).toHaveCount(0);
});

test('Modern colour persists while retired version choices cannot replace the product',async({page})=>{
  await page.goto(`${server.url}/?demo&experience=modern&motion=0`);
  await page.getByRole('button',{name:'Workspace settings',exact:true}).click();
  const settings=page.getByRole('dialog',{name:'Workspace settings'});
  await settings.getByRole('button',{name:'Daylight',exact:true}).click();
  await expect(page.locator('html')).toHaveAttribute('data-palette','paper');
  await expect(settings.getByRole('tab',{name:'UI versions',exact:true})).toHaveCount(0);
  await page.evaluate(()=>localStorage.setItem('drishya-ui-version','classic'));
  await page.goto(`${server.url}/?demo&experience=classic&versions=all&motion=0`);
  await expect(page.locator('html')).toHaveAttribute('data-ui-version','modern');
  await expect(page.locator('html')).toHaveAttribute('data-palette','paper');
  await expect(page.locator('.history')).toBeVisible();
});

test('Modern settings have allocated spacing, keyboard navigation and reachable controls', async ({ page }) => {
  await page.goto(`${server.url}/?demo&experience=modern&motion=0`);
  await page.getByRole('button',{name:'Workspace settings',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Workspace settings'});
  const content=dialog.locator('.modern-settings-content');
  const panel=await content.boundingBox();
  const heading=await content.getByRole('heading',{name:'Appearance',exact:true}).boundingBox();
  expect(heading!.x-panel!.x).toBeGreaterThanOrEqual(20);
  expect(await dialog.evaluate(el=>getComputedStyle(el).fontFamily)).not.toContain('Outfit');
  await dialog.getByRole('tab',{name:'Appearance',exact:true}).focus();
  await page.keyboard.press('ArrowDown');
  await expect(dialog.getByRole('tab',{name:'Reading',exact:true})).toBeFocused();
  await expect(dialog.getByRole('combobox',{name:'Exposed reasoning detail'})).toBeVisible();
  await dialog.getByRole('combobox',{name:'Exposed reasoning detail'}).selectOption('collapsed');
  await expect(dialog.getByRole('combobox',{name:'Exposed reasoning detail'})).toHaveValue('collapsed');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('Modern home has one sessions list and no duplicate imported local session', async ({ page }) => {
  await page.route('**/v1/sources',async route=>{
    const response=await route.fetch(); const body=await response.json();
    body.sources=[{adapterId:'codex',harness:'codex',path:'synthetic-source.jsonl',bytes:100,modifiedAt:new Date().toISOString(),title:'Duplicate imported session',importedRecordingId:ids.codex,companions:[]},{adapterId:'codex',harness:'codex',path:'synthetic-new.jsonl',bytes:100,modifiedAt:new Date().toISOString(),title:'Available local session',companions:[]}];
    await route.fulfill({json:body});
  });
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern`);
  await expect(page.getByRole('heading',{name:'Recordings',exact:true})).toHaveCount(0);
  await expect(page.locator('#local-session-import')).toHaveCount(0);
  await expect(page.locator('.mh-session-list').getByText('Available local session',{exact:true})).toBeVisible();
  await expect(page.getByText('Duplicate imported session',{exact:true})).toHaveCount(0);
});

test('Modern compact composer keeps connection consent accessible and has no needless scrollbar', async ({ page }) => {
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  const composer=page.getByRole('region',{name:'Harness prompt'});
  await openComposer(page);
  const input=composer.getByRole('textbox',{name:'Prompt for selected harness session'});
  await input.fill('A short prompt');
  expect((await composer.boundingBox())!.height).toBeLessThan(230);
  expect(await input.evaluate(el=>el.scrollHeight-el.clientHeight)).toBeLessThanOrEqual(1);
  await expect(composer.getByRole('button',{name:'Enable this workspace',exact:true})).toBeVisible();
  await page.locator('.history').click({position:{x:8,y:160}});
  await expect(composer.getByRole('button',{name:'Enable this workspace',exact:true})).toBeVisible();
});

test('structured shell output renders decoded newlines and retains the exact raw envelope', async ({ page }) => {
  const bundle=JSON.parse(readFileSync(resolve('apps/ui/public/demo/bundle.json'),'utf8'));
  const op=[...bundle.projection.operations].reverse().find((o:any)=>o.kind==='shell');
  const raw=JSON.stringify({chunk_id:'synthetic',exit_code:0,output:'first line\nsecond line\nconst pattern = "\\n";'});
  op.detail.outputPreview=raw;
  await page.route('**/demo/bundle.json',route=>route.fulfill({json:bundle}));
  await page.goto(`${server.url}/?demo&experience=modern&motion=0`);
  const card=page.locator(`article[data-op-id="${op.id}"]`);
  await card.scrollIntoViewIfNeeded();
  await expect(card.locator('.structured-tool-output .output')).toContainText('first line\nsecond line');
  await expect(card.locator('.structured-tool-output .output')).toContainText('const pattern = "\\n";');
  await card.getByRole('button',{name:'Original',exact:true}).click();
  await expect(card.locator('.structured-tool-output .output')).toContainText(raw);
});

test('long at-sign scripts retain real syntax colors and exact command copy',async({page})=>{
  const bundle=JSON.parse(readFileSync(resolve('apps/ui/public/demo/bundle.json'),'utf8'));
  const op=bundle.projection.operations.find((item:any)=>item.kind==='shell');
  const script="@'\nfrom pathlib import Path\n"+'project description '.repeat(180)+"\n'@ | python -";
  const command=`text(await tools.exec_command({cmd:${JSON.stringify(script)},max_output_tokens:500}));`;
  op.detail.command=command;
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async(text:string)=>{(window as unknown as {copiedCommand:string}).copiedCommand=text;}}}));
  await page.route('**/demo/bundle.json',route=>route.fulfill({json:bundle}));
  await page.goto(`${server.url}/?demo&experience=modern&motion=0`);
  const card=page.locator(`article[data-op-id="${op.id}"]`);
  await card.scrollIntoViewIfNeeded();
  const material=card.locator('.command-material');
  await expect(card.locator('.op-title')).toHaveText(script);
  await expect(material.locator('.tk-str').first()).toHaveText("@'");
  expect(await material.locator('.tk-str').first().evaluate(el=>getComputedStyle(el).color!==getComputedStyle(el.parentElement!).color)).toBe(true);
  await material.getByRole('button',{name:'Copy command',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {copiedCommand:string}).copiedCommand)).toBe(script);
  await card.getByRole('button',{name:'Original',exact:true}).click();
  await expect(material.locator('.tk-num')).toHaveText('500');
  await material.getByRole('button',{name:'Copy request',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {copiedCommand:string}).copiedCommand)).toBe(command);
});

test('multi-statement requests keep every command visible and copyable',async({page})=>{
  const bundle=JSON.parse(readFileSync(resolve('apps/ui/public/demo/bundle.json'),'utf8'));
  const op=bundle.projection.operations.find((item:any)=>item.kind==='shell');
  const command='text(await tools.exec_command({cmd:"git status"})); text(await tools.exec_command({cmd:"git diff"}));';
  op.detail.command=command;
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async(text:string)=>{(window as unknown as {copiedCommand:string}).copiedCommand=text;}}}));
  await page.route('**/demo/bundle.json',route=>route.fulfill({json:bundle}));
  await page.goto(`${server.url}/?demo&experience=modern&motion=0`);
  const card=page.locator(`article[data-op-id="${op.id}"]`);
  await card.scrollIntoViewIfNeeded();
  await expect(card.locator('.command-material code')).toContainText(command);
  await expect(card.getByRole('button',{name:'Original',exact:true})).toHaveCount(0);
  await card.getByRole('button',{name:'Copy command',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {copiedCommand:string}).copiedCommand)).toBe(command);
});

test('tool cards retain visible results for short and long input/output combinations',async({page})=>{
  const original=JSON.parse(readFileSync(resolve('apps/ui/public/demo/bundle.json'),'utf8'));
  let bundle=original;
  await page.route('**/demo/bundle.json',route=>route.fulfill({json:bundle}));
  for(const kind of ['shell','mcp','other']) for(const longInput of [false,true]) for(const longOutput of [false,true]) {
    bundle=structuredClone(original);
    const op=bundle.projection.operations.find((item:any)=>item.kind==='shell');
    const input=longInput?Array.from({length:200},(_,i)=>`request line ${i}`).join('\n'):'small request';
    const output='OUTCOME_VISIBLE\n'+(longOutput?'result line\n'.repeat(200):'done');
    op.kind=kind;op.status='ok';op.detail=kind==='shell'?{kind,command:input,outputPreview:output,exitCode:0}:kind==='mcp'?{kind,server:'review',tool:'check',input:{query:input},resultPreview:output}:{kind,input:{query:input},resultPreview:output};
    await page.goto(`${server.url}/?demo&experience=modern&motion=0`);
    // A reader who scrolls back to a card holds their place. A programmatic scroll does not detach Follow, so the next
    // layout pass returned history to the latest work and moved the card out from under the hover (every attempt on the
    // slower macOS runner, 18 Nov). Turn Follow off as that reader would.
    const follow=page.getByRole('switch',{name:'Automatically follow new work'});
    await expect(follow).toBeVisible();if(await follow.getAttribute('aria-checked')==='true')await follow.click();
    await expect(follow).toHaveAttribute('aria-checked','false');
    const card=page.locator(`article[data-op-id="${op.id}"]`);
    await card.scrollIntoViewIfNeeded();
    const result=card.locator('.result-content');
    await expect(result).toContainText('OUTCOME_VISIBLE');
    // Read related geometry in one frame: Follow can move the viewport between
    // independent protocol calls without changing the card's internal allocation.
    const bounds=await card.evaluate(el=>{const card=el.getBoundingClientRect(),result=el.querySelector('.result-content')!.getBoundingClientRect();return {bottom:card.bottom,outcome:result.top+Math.min(30,result.height)};});
    expect(bounds.outcome,`${kind}/${longInput}/${longOutput}`).toBeLessThan(bounds.bottom);
    const request=card.locator(kind==='shell'?'.command-request':'.tool-input');
    const reqClamps=request.locator('.line-clamp');
    if(await reqClamps.count()>0){
      const clamped=request.locator('.line-clamp[data-clamped]');
      if(longInput) expect(await clamped.count()).toBeGreaterThan(0);
      else expect(await clamped.count()).toBe(0);
    }else{
      expect(await request.evaluate(el=>parseFloat(getComputedStyle(el).maxHeight))).toBe(88);
      if(longInput) expect(await request.evaluate(el=>el.scrollHeight>el.clientHeight)).toBe(true);
    }
    if(kind==='shell'){
      if(longOutput) expect(await card.locator('.terminal-fold').count()).toBeGreaterThan(0);
      else expect(await card.locator('.terminal-fold').count()).toBe(0);
    }else if(await result.locator('.line-clamp').count()>0){
      const clamped=result.locator('.line-clamp[data-clamped]');
      if(longOutput) expect(await clamped.count()).toBeGreaterThan(0);
      else expect(await clamped.count()).toBe(0);
    }else{
      expect(await result.evaluate(el=>parseFloat(getComputedStyle(el).maxHeight))).toBe(142);
      if(longOutput) expect(await result.evaluate(el=>el.scrollHeight>el.clientHeight)).toBe(true);
    }
    if(kind==='shell'&&longInput&&longOutput) {
      await card.locator('.op-head').hover();
      await expect(card).toHaveAttribute('data-hover-reading','focused');
      const allocation=await card.evaluate(el=>{
        const request=el.querySelector('.command-request')!,result=el.querySelector('.result-content')!,area=el.querySelector('.result-area')!;
        return {input:parseFloat(getComputedStyle(request).maxHeight),output:parseFloat(getComputedStyle(result).maxHeight),room:parseFloat((el as HTMLElement).style.getPropertyValue('--hover-room')),height:parseFloat((el as HTMLElement).style.getPropertyValue('--hover-height')),rule:getComputedStyle(area).borderTopWidth,padding:getComputedStyle(area).paddingTop};
      });
      expect(allocation.input).toBeCloseTo(Math.min((await page.viewportSize())!.height*.24,180),0);
      expect(allocation.output).toBeCloseTo(Math.max(142,allocation.room-280),0);   // the result may use all the room; the card itself shrinks to fit (UI-9)
      expect(allocation.rule).toBe('1px');expect(allocation.padding).toBe('8px');
      await page.keyboard.press('Escape');
    }
  }
});

test('recovered Modern toolbox preserves actual instrument origins, filters and MCP drawers', async ({ page }) => {
  await page.goto(`${server.url}/?demo&experience=modern&motion=0`);
  const toolbox=page.getByRole('complementary',{name:'Tools and agents'});
  await expect(toolbox.getByText('Toolbox',{exact:true})).toBeVisible();
  const read=toolbox.locator('.instrument.k-read');
  await expect(read).toBeVisible();
  await read.click(); await expect(read).toHaveAttribute('aria-pressed','true');
  await toolbox.getByRole('button',{name:'Clear focus ×',exact:true}).click();
  const mcpServer=toolbox.locator('.md-server').filter({has:page.locator('[data-mcp-server]')}).first();
  await expect(mcpServer).toBeVisible();
  {
    await mcpServer.locator('summary').click();
    await expect(mcpServer).toHaveAttribute('open','');
    const tool=mcpServer.locator('button[data-mcp-tool]').first();
    await expect(tool).toBeVisible(); await tool.click();
    await expect(tool).toHaveAttribute('aria-pressed','true');
    await toolbox.getByRole('button',{name:'Clear focus ×',exact:true}).click();await mcpServer.locator('summary').press('Escape');await expect(mcpServer).not.toHaveAttribute('open','');
  }
  await expect(page.getByRole('button',{name:'Show files',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Explore repository map',exact:true})).toHaveText('Repository');
  await expect(page.locator('.modern-session-header')).toBeVisible();
  await expect(page.locator('.modern-session-header .studio-session')).toHaveCount(0);
});

test('local Git atlas connects real branches and commits with root/merge patches and phone reading',async({page})=>{
  const git=(args:string[],input?:string)=>execFileSync('git',['-c','core.fsmonitor=false',...args],{cwd:root,encoding:'utf8',windowsHide:true,input}).trim();
  const base=git(['rev-parse','HEAD']),tree=git(['rev-parse','HEAD^{tree}']);
  const feature=git(['commit-tree',tree,'-p',base],'Atlas feature fixture\n'),merge=git(['commit-tree',tree,'-p',base,'-p',feature],'Atlas merge fixture\n');
  git(['update-ref','refs/heads/atlas-feature',feature]);git(['update-ref','refs/heads/atlas-merge',merge]);git(['tag','atlas-root',base]);
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async(text:string)=>{(window as unknown as {copiedHash:string}).copiedHash=text;}}}));
  await page.setViewportSize({width:1440,height:960});await page.goto(server.launchUrl);await expect(page.locator('.mh-home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  await openGitDestination(page, 'Git graph');
  const atlas=page.getByRole('dialog',{name:'Git graph',exact:true});await expect(atlas).toBeVisible();
  const historyGrant=atlas.getByRole('button',{name:'Approve read-only Git',exact:true});
  // Git access starts unknown; choose consent only after its actual status resolves.
  await expect(historyGrant.or(atlas.locator('.atlas-layout'))).toBeVisible();
  if(await historyGrant.isVisible())await historyGrant.click();
  const merged=atlas.locator(`[data-commit-hash="${merge}"]`);await expect(merged).toBeVisible();
  // GIT-3: one compact row per loaded commit that mirrors the timeline both ways; references start as those named in view.
  const mergeRow=atlas.locator(`[data-row-hash="${merge}"]`);await expect(mergeRow).toBeVisible();expect(await atlas.locator('.commit-row').count()).toBe(await atlas.locator('.thread-commit').count());
  await mergeRow.click();await expect(mergeRow).toHaveAttribute('aria-pressed','true');await expect(merged).toHaveAttribute('aria-pressed','true');
  await expect(atlas.getByRole('button',{name:'In view',exact:true})).toHaveAttribute('aria-pressed','true');await expect(atlas.getByRole('navigation',{name:'Reference pages'})).toHaveCount(0);
  await atlas.getByRole('button',{name:/^All \d+/}).click();await expect(atlas.getByRole('navigation',{name:'Reference pages'})).toBeVisible();await atlas.getByRole('button',{name:'In view',exact:true}).click();
  // UI-8: a plain network graph. Every line is a real parent link drawn in SVG under DOM commits; branch heads carry their names.
  const viewport=atlas.locator('.thread-viewport');
  expect(await atlas.locator('.network-edge').count()).toBeGreaterThan(1);expect(await atlas.locator('.network-core').first().evaluate(node=>getComputedStyle(node).stroke)).not.toBe('none');
  expect(await atlas.locator('.network-links').evaluate(node=>node.getAttribute('aria-hidden'))).toBe('true');
  await expect(atlas.locator('.network-label').filter({hasText:'atlas-feature'})).toHaveCount(1);
  await merged.hover();await expect(atlas.locator('.thread-peek')).toContainText('Atlas merge fixture');await page.screenshot({path:resolve('.local/git-network-overview.png')});
  // Ctrl + wheel zooms the graph, never the page (the anchor is checked on the long history below, where the graph scrolls).
  await atlas.getByRole('button',{name:'Zoom in Git graph',exact:true}).click();await atlas.getByRole('button',{name:'Fit graph',exact:true}).click();await settled(viewport);
  const zoomLabel=atlas.getByRole('group',{name:'Git graph view'}).locator('output'),v=(await viewport.boundingBox())!;
  const m0=(await merged.boundingBox())!;await page.mouse.move(m0.x+m0.width/2,v.y+v.height/2);const label0=await zoomLabel.textContent();
  await page.keyboard.down('Control');await page.mouse.wheel(0,240);await page.keyboard.up('Control');await expect(zoomLabel).not.toHaveText(label0!);await settled(viewport);
  expect(await page.evaluate(()=>devicePixelRatio)).toBe(1);
  // A branch line names its branch and lists its commits, from Git alone. Aim at the middle of the line that leaves base for the feature.
  await atlas.getByRole('button',{name:'Fit graph',exact:true}).click();await settled(viewport);
  const branchPoint=await atlas.locator(`.network-edge[data-edge="${base}>${feature}"] .network-core`).evaluate(node=>{const path=node as SVGPathElement,at=path.getPointAtLength(path.getTotalLength()/2),m=path.getScreenCTM()!;return{x:at.x*m.a+at.y*m.c+m.e,y:at.x*m.b+at.y*m.d+m.f};});
  await page.mouse.move(branchPoint.x,branchPoint.y);
  await expect(atlas.locator('.thread-branch-peek')).toBeVisible();await expect(atlas.locator('.thread-branch-peek')).toContainText('atlas-feature');await expect(atlas.locator('.thread-branch-peek')).toContainText('Atlas feature fixture');await page.mouse.move(v.x+4,v.y+4);
  await merged.click();
  const parents=atlas.getByRole('combobox',{name:'Commit comparison parent',exact:true});await expect(parents.locator('option')).toHaveCount(2);await parents.selectOption('1');await expect(parents).toHaveValue('1');
  await expect(atlas.locator('.atlas-message pre')).toContainText('Atlas merge fixture');await expect(atlas).toContainText('No changed paths against this parent.');
  await atlas.getByRole('textbox',{name:'Find Git branches and tags',exact:true}).fill('atlas-root');
  await atlas.locator('.atlas-ref').filter({hasText:'atlas-root'}).click();
  const rootCommit=atlas.locator(`[data-commit-hash="${base}"]`);await expect(rootCommit).toBeVisible();await expect(atlas.locator('.atlas-commit')).toHaveCount(1);await rootCommit.click();
  await expect(atlas.locator('.atlas-message')).toBeVisible();await expect(parents).toContainText('Empty tree');
  await atlas.locator('.atlas-files button[title="README.md"]').click();await expect(atlas.locator('.git-patch-reader')).toContainText('Workspace guide');await expect(atlas.locator('.git-patch-reader').getByRole('button',{name:'Commit',exact:true})).toBeVisible();
  await atlas.getByRole('button',{name:'Copy commit hash',exact:true}).click();await expect.poll(()=>page.evaluate(()=>(window as unknown as {copiedHash:string}).copiedHash)).toBe(base);
  await page.screenshot({path:resolve('.local/git-atlas-desktop.png')});
  for(const width of [390,320]){await page.setViewportSize({width,height:844});await expect(atlas.getByRole('region',{name:'Selected commit',exact:true})).toBeVisible();expect(await atlas.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);await page.screenshot({path:resolve(`.local/git-atlas-${width}.png`)});}
  await atlas.getByRole('button',{name:'Back to Git graph',exact:true}).click();await expect(atlas.getByRole('region',{name:'Commit graph',exact:true})).toBeVisible();await rootCommit.click();
  await atlas.getByRole('button',{name:'Current file',exact:true}).click();await expect(atlas).toHaveCount(0);await expect(page.locator('.current-file-reader')).toBeVisible();
});

test('Modern reading windows resize, move, recover and reset without leaving the viewport',async({page})=>{
  await page.setViewportSize({width:1440,height:900});
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  // GIT-9: Git review is gone; Git graph carries the same generic reading-window controls (windowId "Git history").
  await openGitDestination(page);
  const git=page.getByRole('dialog',{name:'Git graph',exact:true});
  const height=git.getByRole('separator',{name:'Resize Git history window height'});
  await height.focus();await page.keyboard.press('Home');
  await expect.poll(()=>git.evaluate(node=>Math.round(node.getBoundingClientRect().height))).toBe(220);
  await page.keyboard.press('ArrowDown');
  await expect.poll(()=>git.evaluate(node=>Math.round(node.getBoundingClientRect().height))).toBe(252);
  const grip=(await height.boundingBox())!,box=(await git.boundingBox())!;
  expect(grip.y).toBeGreaterThanOrEqual(box.y);expect(grip.y+grip.height).toBeLessThanOrEqual(box.y+box.height+1);
  await page.mouse.move(grip.x+grip.width/2,grip.y+grip.height/2);await page.mouse.down();await page.mouse.move(grip.x+grip.width/2,grip.y+grip.height/2+64,{steps:5});await page.mouse.up();
  await expect.poll(()=>git.evaluate(node=>Math.round(node.getBoundingClientRect().height))).toBe(316);
  const move=git.getByRole('button',{name:'Move Git history window'});
  await move.focus();await page.keyboard.press('ArrowLeft');await page.keyboard.press('ArrowDown');
  const moved=(await git.boundingBox())!;
  expect(moved.x).toBeLessThan(box.x);expect(moved.y).toBeGreaterThan(box.y);
  const button=(await move.boundingBox())!;
  await page.mouse.move(button.x+button.width/2,button.y+button.height/2);await page.mouse.down();
  await page.mouse.move(20,400,{steps:8});await page.mouse.up();
  const dragged=(await git.boundingBox())!;expect(dragged.x).toBeGreaterThanOrEqual(12);
  await git.getByRole('button',{name:'Close Git graph'}).click();
  await openGitDestination(page);
  await expect.poll(()=>git.evaluate(node=>Math.round(node.getBoundingClientRect().y))).toBe(Math.round(dragged.y));
  await expect.poll(async()=>JSON.stringify(await (await page.request.get(`${server.url}/v1/working-locations`)).json())).toContain('surface/Git history');
  // Git graph does not reopen by itself after a reload (Git review did); its layout is what is remembered.
  await page.reload();await openGitDestination(page);await expect(git).toBeVisible();
  await expect.poll(()=>git.evaluate(node=>Math.round(node.getBoundingClientRect().y))).toBe(Math.round(dragged.y));
  await page.setViewportSize({width:900,height:600});
  await expect.poll(()=>git.evaluate(node=>{const r=node.getBoundingClientRect();return r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight;})).toBe(true);
  // Below 820 px the window controls give way (the supported minimum is 600).
  await page.setViewportSize({width:800,height:844});
  await expect(move).toHaveCount(0);await expect(height).toHaveCount(0);
  await expect.poll(()=>git.evaluate(node=>{const r=node.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth;})).toBe(true);
  await page.setViewportSize({width:1440,height:900});
  await git.getByRole('button',{name:'Reset Git history window layout'}).click();
  await expect.poll(()=>git.evaluate(node=>Math.round(node.getBoundingClientRect().width))).toBe(1180);
  expect((await git.boundingBox())!.x).toBeGreaterThan(100);
});

test('Modern Changes opens over the stage and reads actual staged/worktree patches', async ({ page }) => {
  await page.setViewportSize({width:1440,height:900});
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  const git=await openChanges(page,'Uncommitted');
  await expect(git).toBeVisible();
  // GIT-9: Changes is a working window like the Workspace (no right-hand drawer to resize or fold), so its geometry is the Workspace's.
  const bounds=(await git.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0); expect(bounds.x+bounds.width).toBeLessThanOrEqual(1440);
  expect((await git.locator(':scope > header').boundingBox())!.height).toBeLessThanOrEqual(56);
  await expect(page.getByRole('complementary',{name:'Tools and agents'}).getByRole('button',{name:'Git review',exact:true})).toHaveCount(0);
  await expect(git.getByRole('button',{name:'Approve read-only Git'}).or(git.getByRole('button',{name:'Refresh changes'}))).toBeVisible();
  if(await git.getByRole('button',{name:'Approve read-only Git'}).isVisible()) await git.getByRole('button',{name:'Approve read-only Git'}).click();
  await expect(git.getByRole('complementary',{name:'Changed files'})).toBeVisible();
  await expect(git.locator('.compare-file-title strong')).toHaveAttribute('title','src/cart/total.ts');
  await expect(git.locator('.git-patch-reader')).toContainText('42');
  await page.screenshot({path:resolve('.local/modern-compact-git-test.png')});
  await git.getByRole('button',{name:'Back to agent',exact:true}).click();
  await expect(git).toHaveCount(0);
  await openChanges(page,'Uncommitted');
  await expect(git.getByRole('complementary',{name:'Changed files'})).toBeVisible();
  await git.getByRole('button',{name:'Back to agent',exact:true}).click();
  await page.getByLabel('More workspace options',{exact:true}).click();
  const utilities=page.locator('.workspace-menu[open]');
  // The menu no longer repeats Changes (the header has it); the reading entries that are not in the header stay.
  await expect(utilities.getByRole('button',{name:'Changes',exact:true})).toHaveCount(0);
  await expect(utilities.getByRole('button',{name:'Notes',exact:true})).toBeVisible();
  await page.keyboard.press('Escape');
  await openSessionReview(page);
  await expect(page.getByRole('dialog',{name:'Session review',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Close Session review',exact:true}).click();
  await page.getByLabel('More workspace options',{exact:true}).click();
  await utilities.getByRole('button',{name:'Notes',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Notes',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Close Notes',exact:true}).click();
  await page.setViewportSize({width:600,height:844});
  await openChanges(page,'Uncommitted');
  await expect(git).toBeVisible();
  const narrowBounds=(await git.boundingBox())!;
  expect(narrowBounds.x).toBeGreaterThanOrEqual(0);
  expect(narrowBounds.x+narrowBounds.width).toBeLessThanOrEqual(600);
  await git.getByRole('button',{name:'Back to agent',exact:true}).click();
});

for(const harness of ['codex','claude-code']) test(`recovered Modern ${harness} composer forwards text, attachments and native options with explicit consent`, async ({ page }) => {
  const state={available:true,state:'idle',harness,tools:[],inventory:'unknown',approvals:[],output:'',settings:{scope:'workspace',model:'native-one',permission:'Native policy',models:[{id:'native-one',name:'Native One',efforts:['low','high']} ]}};
  let payload:any;
  await page.route('**/controller',route=>route.fulfill({json:state}));
  await page.route('**/workspace',route=>route.fulfill({json:{approved:true,root,scope:'current-workspace'}}));
  await page.route('**/controller/prompt',async route=>{payload=route.request().postDataJSON();await route.fulfill({json:{...state,state:'completed',runId:'synthetic-modern'}});});
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids[harness]}`);
  const composer=page.getByRole('region',{name:'Harness prompt'});
  await openComposer(page);
  await composer.getByRole('textbox',{name:'Prompt for selected harness session'}).fill('Review the selected source');
  await composer.getByLabel('Choose prompt files').setInputFiles({name:'context.txt',mimeType:'text/plain',buffer:Buffer.from('Synthetic context')});
  await composer.getByRole('button',{name:'Model',exact:true}).click();await composer.getByRole('menuitemradio',{name:'Native One',exact:true}).click();
  await composer.getByRole('button',{name:'Reasoning effort',exact:true}).click();await composer.getByRole('menuitemradio',{name:'high',exact:true}).click();
  await composer.getByRole('button',{name:'Send prompt',exact:true}).click();
  expect(payload).toBeUndefined();
  await composer.getByRole('checkbox',{name:'This session is idle in other clients'}).check();
  await composer.getByRole('button',{name:'Confirm and send',exact:true}).click();
  await expect.poll(()=>payload).toBeDefined();
  expect(payload.prompt).toBe('Review the selected source');expect(payload.exclusive).toBe(true);
  expect(payload.attachments).toEqual([{name:'context.txt',type:'text',data:'Synthetic context'}]);
  expect(payload.options).toEqual({model:'native-one',effort:'high'});
});

test('Modern keeps file evidence, search controls and reading position across session detours', async ({ page }) => {
  await page.setViewportSize({width:1440,height:900});
  await page.goto(server.launchUrl);
  await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids['claude-code']}`);
  const history=page.locator('.history');
  await history.dispatchEvent('keydown',{key:'Home'});
  await history.evaluate(el => { el.scrollTop = 160; });
  // Mounting the first passages swaps estimated heights for measured ones, and the list keeps the visible content still by
  // moving scrollTop. The journey is about the anchor surviving the detour, so wait for the scroll to settle at or past 160.
  await expect.poll(async()=>{const first=await history.evaluate(el=>el.scrollTop);await page.waitForTimeout(300);return first>=160&&first===await history.evaluate(el=>el.scrollTop);}).toBe(true);
  const anchor=await history.evaluate(el=>{const node=[...el.querySelectorAll<HTMLElement>('.passage-slot')].find(node=>node.getBoundingClientRect().bottom>el.getBoundingClientRect().top+1)!;return {id:node.dataset.passageId,offset:node.getBoundingClientRect().top-el.getBoundingClientRect().top};});
  await page.getByRole('textbox',{name:'Find repository files',exact:true}).fill('src/cart/discount.ts');
  const row = page.locator('[data-spine-path="src/cart/discount.ts"]').first();
  await row.click();
  // Approved workspace state can differ between isolated journeys; follow its explicit captured destination.
  const disk = page.getByRole('dialog', {name:'src/cart/discount.ts',exact:true});
  if(await disk.isVisible()) await disk.getByRole('button',{name:'Agent work on this file'}).click();
  const reader=page.getByRole('dialog',{name:'Work on src/cart/discount.ts',exact:true});
  await expect(reader).toBeVisible();
  await reader.getByLabel('Filter actions on this file').fill('Read');
  await page.evaluate(id => { location.hash=`#/r/${id}`; }, ids.codex);
  await expect(reader).toHaveCount(0);
  await expect(page.locator('.history')).toBeVisible();
  await page.evaluate(id => { location.hash=`#/r/${id}`; }, ids['claude-code']);
  await expect(reader).toBeVisible();
  await expect(reader.getByLabel('Filter actions on this file')).toHaveValue('Read');
  await reader.getByRole('button',{name:'Close Work on src/cart/discount.ts'}).click();
  await expect.poll(()=>history.evaluate((el,anchor)=>{const node=[...el.querySelectorAll<HTMLElement>('.passage-slot')].find(node=>node.dataset.passageId===anchor.id);return node?Math.abs(node.getBoundingClientRect().top-el.getBoundingClientRect().top-anchor.offset):Infinity;},anchor)).toBeLessThan(3);
  await page.getByRole('button',{name:'Workspace settings',exact:true}).click();
  await page.getByRole('button',{name:'Close Workspace settings'}).click();
  await expect(page.locator('.history')).toBeVisible();
});


test('Modern retains Git scope and find controls after closing and reopening Changes', async ({page}) => {
  const snapshot={root,branch:'synthetic',head:'abc123',fingerprint:'page1',sampledAt:'2026-10-16T00:00:00Z',omitted:0,limit:50,pageStart:0,totalAllowed:1,protectedCount:0,files:[{path:'sample.ts',status:' M',fingerprint:'exact-patch',patch:'Working tree changes\ndiff --git a/sample.ts b/sample.ts\n--- a/sample.ts\n+++ b/sample.ts\n@@ -1 +1 @@\n-old\n+new',staged:false}]};
  await page.route('**/workspace',route=>route.fulfill({json:{approved:true,root,scope:'current-workspace'}}));
  await page.route('**/git',route=>route.fulfill({json:{approved:true,scope:'current-git'}}));
  await page.route('**/git/snapshot**',route=>route.fulfill({json:snapshot}));
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  const reader=await openChanges(page,'Uncommitted');
  await expect(reader.getByRole('searchbox',{name:'Find in patch'})).toBeVisible();
  await reader.getByRole('searchbox',{name:'Find in patch'}).fill('new');
  await reader.getByRole('button',{name:'Side by side',exact:true}).click();
  await reader.getByRole('button',{name:'Back to agent',exact:true}).click();
  await openChanges(page,'Uncommitted');
  await expect(reader.getByRole('searchbox',{name:'Find in patch'})).toHaveValue('new');
  await expect(reader.getByRole('button',{name:'Side by side',exact:true})).toHaveAttribute('aria-pressed','true');
});

test('Modern map camera and folder keyboard state survive a session detour', async ({page}) => {
  await page.setViewportSize({width:1440,height:900});
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids['claude-code']}`);
  const folder=page.getByRole('treeitem',{name:'src',exact:true});
  await expect(folder).toHaveAttribute('aria-expanded','false');
  await folder.focus(); await page.keyboard.press('ArrowRight');
  await expect(folder).toHaveAttribute('aria-expanded','true');
  await folder.focus(); await page.keyboard.press('ArrowLeft');
  await expect(folder).toHaveAttribute('aria-expanded','false');
  await page.getByRole('button',{name:'Explore repository map'}).click();
  await page.getByRole('button',{name:'Zoom into repository',exact:true}).click();
  const zoom=await page.locator('.map').getAttribute('data-map-zoom');
  await page.evaluate(id=>{location.hash=`#/r/${id}`;},ids.codex);
  await expect(page.locator('.map-tools')).toHaveCount(0);
  await page.evaluate(id=>{location.hash=`#/r/${id}`;},ids['claude-code']);
  await expect(page.locator('.map-tools')).toBeVisible();
  await expect(page.locator('.map')).toHaveAttribute('data-map-zoom',zoom!);
  await page.getByRole('button',{name:'Back to work',exact:true}).click();
  await expect(folder).toHaveAttribute('aria-expanded','false');
  await folder.focus(); await page.keyboard.press('ArrowRight');
  await expect(folder).toHaveAttribute('aria-expanded','true');
});

test('Modern queues overlapping file preparation, previews text and retains rejected prompt drafts', async ({page}) => {
  const state={available:true,state:'idle',harness:'codex',tools:[],inventory:'unknown',approvals:[],output:''};
  await page.route('**/controller',route=>route.fulfill({json:state}));
  await page.route('**/workspace',route=>route.fulfill({json:{approved:true,root,scope:'current-workspace'}}));
  await page.route('**/controller/prompt',route=>route.fulfill({status:409,json:{error:'Synthetic rejected turn; retry after checking the target'}}));
  // A delayed browser File read exposes the concurrent-selection path deterministically.
  await page.addInitScript(() => { const read=File.prototype.arrayBuffer; File.prototype.arrayBuffer=async function(){await new Promise(resolve=>setTimeout(resolve,250));return read.call(this);}; });
  await page.goto(server.launchUrl);
  await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  const composer=page.getByRole('region',{name:'Harness prompt'}), files=composer.getByLabel('Choose prompt files');
  await files.setInputFiles({name:'one.txt',mimeType:'text/plain',buffer:Buffer.from('First prepared text')});
  await files.setInputFiles({name:'two.txt',mimeType:'text/plain',buffer:Buffer.from('Second prepared text')});
  await expect(composer.locator('.attachment-chip')).toHaveCount(2);
  await composer.getByRole('button',{name:'Preview attachment two.txt',exact:true}).click();
  const preview=page.getByRole('dialog',{name:'Attachment: two.txt',exact:true});
  await expect(preview).toContainText('Second prepared text');
  await preview.getByRole('button',{name:'Close Attachment: two.txt'}).click();
  const input=composer.getByRole('textbox',{name:'Prompt for selected harness session'});
  await input.fill('🙂'.repeat(16_385));
  await expect(input).toHaveAttribute('aria-invalid','true');
  await expect(composer.getByRole('button',{name:'Send prompt',exact:true})).toBeDisabled();
  await input.fill('Retain this draft if the server rejects it');
  await expect(composer.getByRole('button',{name:'Send prompt',exact:true})).toBeEnabled();
  await composer.getByRole('button',{name:'Send prompt',exact:true}).click();
  await composer.getByRole('checkbox',{name:'This session is idle in other clients'}).check();
  await composer.getByRole('button',{name:'Confirm and send',exact:true}).click();
  await expect(composer.getByRole('alert')).toContainText('Synthetic rejected turn');
  await expect(input).toHaveValue('Retain this draft if the server rejects it');
  await expect(composer.locator('.attachment-chip')).toHaveCount(2);
  await files.setInputFiles({name:'invalid.bin',mimeType:'application/octet-stream',buffer:Buffer.from([0,1,2])});
  await files.setInputFiles({name:'valid-after-rejection.txt',mimeType:'text/plain',buffer:Buffer.from('Keep the earlier rejected batch retryable')});
  await expect(composer.getByRole('button',{name:'Retry rejected files'})).toBeVisible();
  await expect(composer.locator('.attachment-chip')).toHaveCount(3);
  await expect(composer.getByRole('button',{name:'Retry rejected files'})).toBeVisible();
});

test('Modern server restart authentication preserves cached reading and disables sending', async ({page}) => {
  await page.goto(server.launchUrl);
  await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  await expect(page.locator('.history')).toBeVisible();
  await page.locator('.history').evaluate(el => el.setAttribute('data-cached-reading-test','retained'));
  const actions=await page.locator('.history article.op').evaluateAll(nodes => nodes.map(node=>node.getAttribute('data-op-id')));
  await page.context().clearCookies();
  await page.context().setOffline(true);
  const notice=page.getByRole('status',{name:'Local server connection'});
  await expect(notice).toContainText('Disconnected');
  await expect(page.locator('.history')).toHaveAttribute('data-cached-reading-test','retained');
  expect(await page.locator('.history article.op').evaluateAll(nodes => nodes.map(node=>node.getAttribute('data-op-id')))).toEqual(actions);
  await page.context().setOffline(false);
  await notice.getByRole('button',{name:'Retry connection'}).click();
  await expect(notice).toContainText('Server sign-in required');
  await expect(page.locator('.history')).toBeVisible();
  await openComposer(page);
  await expect(page.getByRole('button',{name:'Send prompt',exact:true})).toBeDisabled();
  await page.goto(server.launchUrl);
  await expect(page.locator('.home')).toBeVisible();
});

test('Modern offline bundle keeps keyboard review destinations and bounded phone reading', async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(`${server.url}/?demo&experience=modern&motion=0`);
  await expect(page.locator('.history')).toBeVisible();
  await page.keyboard.press('Control+k');
  const command=page.getByRole('dialog',{name:'Navigate workspace'});
  await command.getByRole('combobox').fill('Notes');
  await command.getByRole('option',{name:/Notes/}).click();
  await expect(page.getByRole('dialog',{name:'Notes',exact:true})).toBeVisible();
  await page.keyboard.press('Escape');
  await page.context().setOffline(true);
  await page.getByRole('button',{name:'Explore repository map'}).click();
  await expect(page.locator('.map-tools')).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await expect(page.getByRole('region',{name:'Harness prompt'})).toHaveCount(0);
});


test('Modern Changes reaches every check as one list and returns to the row that was opened', async ({page}) => {
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.review}`);
  await expect(page.locator('.history')).toBeVisible();
  await page.keyboard.press('Control+k');
  const commands=page.getByRole('dialog',{name:'Navigate workspace'});
  await commands.getByRole('combobox').fill('Review changes');
  await commands.getByRole('option',{name:/Review changes and checks/}).click();
  const review=page.getByRole('dialog',{name:'Session review',exact:true});
  const checks=review.getByRole('region',{name:'Recorded checks',exact:true});
  await expect(review.locator('.review-counts')).toContainText('70 test runs');
  await expect(review.getByRole('navigation',{name:'Recorded review pages'})).toHaveCount(0);
  await expect.poll(async()=>{await review.evaluate(dialog=>{dialog.scrollTop=dialog.scrollHeight;});return checks.locator('.review-item').count();}).toBe(70);
  await expect(checks).toContainText('review-case-0');
  await expect(checks).toContainText('review-case-69');
  await expect(review.locator('.review-more')).toHaveCount(0);
  await expect(review.locator('.review-counts')).toContainText('70 test runs');
  await checks.getByRole('button',{name:/review-case-69/}).click();
  await expect(review).toHaveCount(0);
  await expect(page.getByRole('region',{name:'Operation detail'})).toContainText('review-case-69');
  await openSessionReview(page);
  await expect(checks.locator('.review-item')).toHaveCount(70);
  await expect(checks.getByRole('button',{name:/review-case-69/})).toBeInViewport();
});


test('Modern qualifies cached native receipts instead of claiming a current agent phase while disconnected', async ({page}) => {
  await page.route('**/controller',route=>route.fulfill({json:{available:true,state:'running',runId:'synthetic-receipt',harness:'codex',tools:[],inventory:'unknown',approvals:[],output:'',phase:'thinking',afterSequence:100000,preview:{id:'synthetic-preview',role:'response',text:'Synthetic native receipt already received',exposure:'full'}}}));
  await page.route('**/workspace',route=>route.fulfill({json:{approved:true,root,scope:'current-workspace'}}));
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  const receipt=page.getByRole('region',{name:'Native turn progress'});
  await expect(receipt).toContainText('Live from harness');
  await page.context().setOffline(true);
  await expect(receipt).toContainText('Last received from harness');
  await expect(receipt).toContainText('native turn state may have changed');
  await expect(receipt).not.toContainText('Thinking…');
  await expect(receipt).toContainText('Synthetic native receipt already received');
});


test('Workspace keeps frequent controls visible and secondary actions dismiss and fit each pane',async({page})=>{
 await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern#/r/${ids.codex}`);
 await page.getByRole('button',{name:'Open developer workspace'}).click();const desk=page.getByRole('region',{name:'Developer workspace',exact:true});const grant=desk.getByRole('button',{name:'Approve workspace reading',exact:true});await expect(grant.or(desk.getByRole('tablist'))).toBeVisible();if(await grant.isVisible())await grant.click();
 await page.getByRole('textbox',{name:'Find repository files',exact:true}).fill('src/cart/total.ts');await page.locator('[data-spine-path="src/cart/total.ts"]').click();
 const file=desk.getByRole('region',{name:'Workspace file src/cart/total.ts',exact:true});await expect(file.getByRole('button',{name:'Edit file',exact:true})).toBeVisible();await expect(desk.getByRole('button',{name:'Back to agent',exact:true})).toBeVisible();await expect(desk.getByRole('button',{name:'Split view',exact:true})).toHaveCount(0);
 const layout=desk.getByLabel('Workspace layout actions',{exact:true}),actions=file.getByLabel('File actions for src/cart/total.ts',{exact:true});
 await layout.click();await expect(desk.getByRole('button',{name:'Split view',exact:true})).toBeVisible();await file.locator('header>strong').click();await expect(layout.locator('..')).not.toHaveAttribute('open','');
 await layout.focus();await page.keyboard.press('Enter');await page.keyboard.press('ArrowDown');await expect(desk.getByRole('button',{name:'Split view',exact:true})).toBeFocused();await page.keyboard.press('End');await expect(desk.getByRole('button',{name:'Draft recovery',exact:true})).toBeFocused();await page.keyboard.press('Escape');await expect(layout).toBeFocused();
 await file.getByRole('button',{name:'Edit file',exact:true}).click();await expect(file.getByRole('textbox',{name:'Local draft for src/cart/total.ts'})).toBeFocused();await expect(file.getByRole('button',{name:'Download draft',exact:true})).toHaveCount(0);await expect(file.getByRole('button',{name:'Compare draft',exact:true})).toBeVisible();
 for(const width of [1440,820,390,320]){await page.setViewportSize({width,height:width===320?568:844});await actions.click();const menu=file.locator('.desk-options-body'),box=(await menu.boundingBox())!,owner=(await desk.boundingBox())!;expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(width+1);expect(box.y+box.height).toBeLessThanOrEqual(owner.y+owner.height+1);await expect(file.getByRole('button',{name:'Download draft',exact:true})).toBeVisible();await page.screenshot({path:resolve(`.local/workspace-simple-${width}.png`)});await page.keyboard.press('Escape');}
 expect(readFileSync(join(root,'src/cart/total.ts'),'utf8')).toBe('export const total = 42;\n');
});

test('developer Workspace reads two files, preserves drafts and only prepares native edit/run requests',async({page})=>{
  let submitted=0;
  await page.route('**/controller/prompt',route=>{submitted++;return route.fulfill({status:500,json:{error:'Must not submit during workspace preparation'}});});
  await page.goto(server.launchUrl); await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  await page.getByRole('button',{name:'Open developer workspace'}).click();
  const desk=page.getByRole('region',{name:'Developer workspace',exact:true});
  await expect(desk).toBeVisible();
  const approve=desk.getByRole('button',{name:'Approve workspace reading',exact:true});
  await expect(approve.or(desk.getByRole('tablist',{name:'Open workspace files'}))).toBeVisible();
  if(await approve.isVisible()) await approve.click();
  await expect(desk.getByRole('tablist',{name:'Open workspace files'})).toBeVisible();
  await page.getByRole('textbox',{name:'Find repository files',exact:true}).fill('src/cart/total.ts');
  await expect(page.locator('[data-spine-path="src/cart/total.ts"]')).toBeVisible();
  await page.locator('[data-spine-path="src/cart/total.ts"]').click();
  const total=desk.getByRole('region',{name:'Workspace file src/cart/total.ts',exact:true});
  await expect(total.locator('.code')).toContainText('42');
  await total.locator('.desk-code').focus();
  await page.keyboard.press('Home'); await page.keyboard.press('ArrowRight');
  await expect(desk).toBeVisible();
  await expect(page.getByRole('button',{name:'Open developer workspace',exact:true})).toHaveAttribute('aria-pressed','true');
  await total.getByRole('button',{name:'Wrap',exact:true}).click();
  await total.getByRole('searchbox',{name:'Find in src/cart/total.ts'}).fill('total');
  await page.getByRole('textbox',{name:'Find repository files',exact:true}).fill('src/cart/discount.ts');
  await page.locator('[data-spine-path="src/cart/discount.ts"]').click();
  await expect(desk.getByRole('tab')).toHaveCount(2);
  const orderedTabs=()=>desk.getByRole('tab').evaluateAll(nodes=>nodes.map(node=>(node.closest<HTMLElement>('[data-workspace-tab]')?.dataset.workspaceTab??'').split('/').at(-1)));
  await desk.getByRole('tab',{name:'discount.ts',exact:true}).focus();await page.keyboard.press('Alt+Shift+ArrowLeft');
  expect(await orderedTabs()).toEqual(['discount.ts','total.ts']);
  await desk.locator('[data-workspace-tab="src/cart/discount.ts"]').dragTo(desk.locator('[data-workspace-tab="src/cart/total.ts"]'));
  expect(await orderedTabs()).toEqual(['total.ts','discount.ts']);
  await desk.getByRole('tab',{name:'total.ts',exact:true}).click();
  await expect(total.getByRole('button',{name:'Wrap',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(total.getByRole('searchbox',{name:'Find in src/cart/total.ts'})).toHaveValue('total');
  await desk.getByRole('tab',{name:'discount.ts',exact:true}).click();
  await desk.getByRole('button',{name:'Split view',exact:true,includeHidden:true}).locator('xpath=ancestor::details[1]').locator(':scope>summary').click();await desk.getByRole('button',{name:'Split view',exact:true}).click();
  await expect(desk.locator('.desk-document')).toHaveCount(2);
  await expect(total).toBeVisible();
  const divider=desk.getByRole('separator',{name:'Resize workspace panes',exact:true});
  await divider.focus();await page.keyboard.press('End');await expect(divider).toHaveAttribute('aria-valuenow','75');
  await divider.dblclick();await expect(divider).toHaveAttribute('aria-valuenow','50');
  await desk.getByRole('button',{name:'Reset layout',exact:true,includeHidden:true}).locator('xpath=ancestor::details[1]').locator(':scope>summary').click();await desk.getByRole('button',{name:'Reset layout',exact:true}).click();
  await expect(desk.locator('.desk-document')).toHaveCount(1);await expect(desk.getByRole('tab')).toHaveCount(2);
  await desk.getByRole('button',{name:'Split view',exact:true,includeHidden:true}).locator('xpath=ancestor::details[1]').locator(':scope>summary').click();await desk.getByRole('button',{name:'Split view',exact:true}).click();await expect(total).toBeVisible();
  await page.screenshot({path:resolve('.local/developer-workspace-desktop.png')});
  await total.getByRole('button',{name:'Edit file',exact:true}).click();
  const editor=total.getByRole('textbox',{name:'Local draft for src/cart/total.ts',exact:true});
  await expect(editor).toBeVisible();
  await expect(editor).toBeFocused();
  await expect(total.getByRole('button',{name:'Read source',exact:true})).toHaveAttribute('title','Return to current source; your local draft is retained');
  await editor.fill('export const total = 43;\n');
  await expect(total).toContainText('lost on reload');
  await total.getByRole('button',{name:'Compare draft',exact:true}).click();
  const comparison=total.getByRole('region',{name:'Draft comparison for src/cart/total.ts'});
  await expect(comparison).toContainText('not applied to disk');
  await expect(comparison.locator('.diff-scroll')).toContainText('42');
  await expect(comparison.locator('.diff-scroll')).toContainText('43');
  await comparison.getByRole('button',{name:'Side by side',exact:true}).click();
  await expect(comparison.getByRole('region',{name:'Local draft side by side'})).toBeVisible();
  await expect(comparison).not.toContainText('Patch only');
  await comparison.getByRole('searchbox',{name:'Find in patch',exact:true}).fill('total');
  const other=desk.getByRole('region',{name:'Workspace file src/cart/discount.ts',exact:true});
  await other.getByRole('button',{name:'Edit file',exact:true}).click();
  await other.getByRole('textbox',{name:'Local draft for src/cart/discount.ts',exact:true}).fill('export const alternate = 7;\n');
  await expect(comparison.getByRole('button',{name:'Side by side',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(comparison.getByRole('searchbox',{name:'Find in patch',exact:true})).toHaveValue('total');
  await other.getByRole('button',{name:'Discard draft',exact:true,includeHidden:true}).locator('xpath=ancestor::details[1]').locator(':scope>summary').click();await other.getByRole('button',{name:'Discard draft',exact:true}).click();
  await page.screenshot({path:resolve('.local/workspace-draft-patch.png')});
  await total.getByRole('button',{name:'Edit draft',exact:true}).click();
  await expect(editor).toHaveText('export const total = 43;\n');
  await expect(editor).toBeFocused();
  const downloadPromise=page.waitForEvent('download');
  await total.getByRole('button',{name:'Download draft',exact:true,includeHidden:true}).locator('xpath=ancestor::details[1]').locator(':scope>summary').click();await total.getByRole('button',{name:'Download draft',exact:true}).click();
  const download=await downloadPromise;
  expect(readFileSync((await download.path())!,'utf8')).toBe('export const total = 43;\n');
  await desk.getByRole('button',{name:'Back to agent',exact:true}).click();
  await expect(desk).toHaveCount(0);
  await page.getByRole('button',{name:'Open developer workspace'}).click();
  await expect(editor).toHaveText('export const total = 43;\n');
  await total.getByRole('button',{name:'Review edit with harness',exact:true}).click();
  await expect(desk).toHaveCount(0);
  const prompt=page.getByRole('textbox',{name:'Prompt for selected harness session',exact:true});
  await expect(prompt).toHaveValue(/Base SHA-256: [a-f0-9]{64}/);
  await page.getByRole('button',{name:'Preview attachment total.ts.drishya-draft.txt',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Attachment: total.ts.drishya-draft.txt',exact:true})).toContainText('total = 43');
  await page.getByRole('button',{name:'Close Attachment: total.ts.drishya-draft.txt',exact:true}).click();
  expect(readFileSync(join(root,'src/cart/total.ts'),'utf8')).toContain('42');
  expect(submitted).toBe(0);
  await page.getByRole('button',{name:'Open developer workspace'}).click();
  await desk.getByText('Ask harness to run a command',{exact:true}).click();
  await desk.getByRole('textbox',{name:'Command and arguments for native harness'}).fill('pnpm test -- --run');
  await desk.getByRole('combobox',{name:'Command working directory'}).selectOption('file');
  await desk.getByRole('button',{name:'Prepare request',exact:true}).click();
  await expect(prompt).toHaveValue(/pnpm test -- --run/);
  await expect(prompt).toHaveValue(/Working directory relative to the workspace: "src\/cart"/);
  await expect(prompt).toHaveValue(/Base SHA-256/);
  expect(submitted).toBe(0);
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('button',{name:'Open developer workspace'}).click();
  await page.getByRole('button',{name:'Minimize files',exact:true}).click();
  const box=(await desk.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x+box.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({path:resolve('.local/developer-workspace-phone.png')});
});

test('Workspace large draft comparison retains complete text, editing state and phone bounds',async({page})=>{
  await page.setViewportSize({width:1440,height:960});
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  await page.getByRole('button',{name:'Open developer workspace',exact:true}).click();
  const desk=page.getByRole('region',{name:'Developer workspace',exact:true});
  const approve=desk.getByRole('button',{name:'Approve workspace reading'});if(await approve.isVisible())await approve.click();
  await page.getByRole('textbox',{name:'Find repository files',exact:true}).fill('src/cart/comparison.ts');
  await page.locator('[data-spine-path="src/cart/comparison.ts"]').click();
  const document=desk.getByRole('region',{name:'Workspace file src/cart/comparison.ts',exact:true});
  await document.getByRole('button',{name:'Edit file',exact:true}).click();
  const editor=document.getByRole('textbox',{name:'Local draft for src/cart/comparison.ts',exact:true});
  const draft=Array.from({length:1500},(_,i)=>`export const draftLine${i+1} = ${i+1};`).join('\n');
  await pasteDraft(editor,draft);
  await editor.press('ControlOrMeta+Home');await editor.press('Shift+End');
  const selection=await page.evaluate(()=>getSelection()?.toString());
  // Let CodeMirror finish its queued keyboard-selection measurement before setting the reading position.
  await page.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
  const scroller=document.locator('.cm-scroller');await scroller.evaluate(node=>node.scrollTop=250);
  await expect.poll(()=>scroller.evaluate(node=>node.scrollTop)).toBe(250);
  await document.getByRole('button',{name:'Compare draft',exact:true}).click();
  const comparison=document.getByRole('region',{name:'Draft comparison for src/cart/comparison.ts'});
  await expect(comparison).toContainText('Large comparison');
  await expect(comparison.getByRole('textbox',{name:'Compared draft for src/cart/comparison.ts',exact:true})).toHaveValue(draft);
  await expect(comparison.getByRole('textbox',{name:'Draft base for src/cart/comparison.ts',exact:true})).toHaveValue(readFileSync(join(root,'src/cart/comparison.ts'),'utf8'));
  await page.screenshot({path:resolve('.local/draft-comparison-desktop.png')});
  await page.setViewportSize({width:390,height:844});
  expect(await comparison.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);
  const last=await comparison.getByRole('textbox',{name:'Compared draft for src/cart/comparison.ts',exact:true}).boundingBox();
  expect(last!.height).toBeGreaterThan(40);expect(last!.y+last!.height).toBeLessThanOrEqual(844);
  await page.screenshot({path:resolve('.local/draft-comparison-phone.png')});
  await page.setViewportSize({width:1440,height:960});
  await document.getByRole('button',{name:'Edit draft',exact:true}).click();
  await expect(editor).toBeFocused();
  await expect.poll(()=>page.evaluate(()=>getSelection()?.toString())).toBe(selection);
  await expect.poll(()=>scroller.evaluate(node=>node.scrollTop)).toBe(250);
  const downloaded=page.waitForEvent('download');await document.getByRole('button',{name:'Download draft',exact:true,includeHidden:true}).locator('xpath=ancestor::details[1]').locator(':scope>summary').click();await document.getByRole('button',{name:'Download draft',exact:true}).click();
  expect(readFileSync((await (await downloaded).path())!,'utf8')).toBe(draft);
  await editor.press('ControlOrMeta+z');
  const undone=page.waitForEvent('download');await document.getByRole('button',{name:'Download draft',exact:true,includeHidden:true}).locator('xpath=ancestor::details[1]').locator(':scope>summary').click();await document.getByRole('button',{name:'Download draft',exact:true}).click();
  expect(readFileSync((await (await undone).path())!,'utf8')).toBe(readFileSync(join(root,'src/cart/comparison.ts'),'utf8'));
  await editor.press(process.platform === 'darwin' ? 'Meta+Shift+z' : 'Control+y');
  const redone=page.waitForEvent('download');await document.getByRole('button',{name:'Download draft',exact:true,includeHidden:true}).locator('xpath=ancestor::details[1]').locator(':scope>summary').click();await document.getByRole('button',{name:'Download draft',exact:true}).click();
  expect(readFileSync((await (await redone).path())!,'utf8')).toBe(draft);
  expect(readFileSync(join(root,'src/cart/comparison.ts'),'utf8')).not.toContain('draftLine');
});

test('Workspace editor indents, undoes and preserves exact line endings without disk writes',async({page})=>{
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  await page.getByRole('button',{name:'Open developer workspace',exact:true}).click();
  const desk=page.getByRole('region',{name:'Developer workspace',exact:true});
  const grant=desk.getByRole('button',{name:'Approve workspace reading'});if(await grant.isVisible())await grant.click();
  for(const path of ['src/cart/endings.ts','src/cart/mixed.ts']) {
    const original=readFileSync(join(root,path),'utf8'),eol=path.endsWith('endings.ts')?'\r\n':'\n';
    await page.getByRole('textbox',{name:'Find repository files',exact:true}).fill(path);
    await page.locator(`[data-spine-path="${path}"]`).click();
    const file=desk.getByRole('region',{name:`Workspace file ${path}`,exact:true});
    await expect(file.locator('.whole-source .ln-tx').first()).toBeVisible();const readingType=await file.locator('.whole-source .ln-tx').first().evaluate(node=>{const style=getComputedStyle(node);return [style.fontSize,style.lineHeight];});
    await file.getByRole('button',{name:'Edit file',exact:true}).click();
    const editor=file.getByRole('textbox',{name:`Local draft for ${path}`,exact:true});
    await expect(editor).toBeVisible();expect(await editor.evaluate(node=>{const style=getComputedStyle(node);return [style.fontSize,style.lineHeight];})).toEqual(readingType);
    await expect(editor).toBeFocused();await expect(file.locator('.cm-lineNumbers')).toBeVisible();
    await expect(file.getByRole('button',{name:'Review edit with harness',exact:true})).toBeDisabled();
    await editor.press('ControlOrMeta+End');await page.keyboard.insertText('// added');await editor.press('Enter');await page.keyboard.insertText('next');
    const download=async()=>{const pending=page.waitForEvent('download');await file.getByRole('button',{name:'Download draft',exact:true,includeHidden:true}).locator('xpath=ancestor::details[1]').locator(':scope>summary').click();await file.getByRole('button',{name:'Download draft',exact:true}).click();return readFileSync((await (await pending).path())!,'utf8');};
    expect(await download()).toBe(original+'// added'+eol+'next');
    await editor.press('ControlOrMeta+Home');await editor.press('Tab');
    expect(await download()).toBe((path.endsWith('endings.ts')?'    ':'  ')+original+'// added'+eol+'next');
    await editor.press('ControlOrMeta+z');expect(await download()).toBe(original+'// added'+eol+'next');
    await editor.fill('x'.repeat(256*1024+1));
    await expect(file.getByRole('alert')).toContainText('This change was not applied');
    expect(await download()).toBe(original+'// added'+eol+'next');
    await editor.focus();await editor.press('Escape');await editor.press('Tab');await expect(editor).not.toBeFocused();
    await file.getByRole('button',{name:'Wrap',exact:true}).click();await expect(file.getByRole('button',{name:'Wrap',exact:true})).toHaveAttribute('aria-pressed','true');
    for(const width of [1440,390]) {
      await page.setViewportSize({width,height:844});
      expect(await desk.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({path:resolve(`.local/editor-${path.endsWith('endings.ts')?'crlf':'mixed'}-${width}.png`)});
    }
    await page.setViewportSize({width:1440,height:960});
    expect(readFileSync(join(root,path),'utf8')).toBe(original);
    await file.getByRole('button',{name:'Discard draft',exact:true,includeHidden:true}).locator('xpath=ancestor::details[1]').locator(':scope>summary').click();await file.getByRole('button',{name:'Discard draft',exact:true}).click();
  }
});
test('Files control tracks the responsive default without changing an explicit preference',async({page})=>{
  await page.setViewportSize({width:1440,height:960});
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  const trigger=page.locator('.workspace-bar').getByRole('button',{name:'Show files',exact:true});
  await expect(trigger).toHaveAttribute('aria-pressed','true');
  await page.setViewportSize({width:390,height:844});
  await expect(trigger).toHaveAttribute('aria-pressed','false');await expect(page.locator('.folder-explorer')).toHaveCount(0);
  await page.setViewportSize({width:1440,height:960});
  await expect(trigger).toHaveAttribute('aria-pressed','true');
  await trigger.click();await expect(trigger).toHaveAttribute('aria-pressed','false');
  await page.setViewportSize({width:390,height:844});await page.setViewportSize({width:1440,height:960});
  await expect(trigger).toHaveAttribute('aria-pressed','false');await expect(page.locator('.folder-explorer')).toHaveCount(0);
});
test('Files width is adjustable without covering Workspace, and minimized Files gives the stage its width',async({page})=>{
  await page.setViewportSize({width:1440,height:960});await page.goto(server.launchUrl);
  await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  const files=page.getByRole('complementary',{name:'Repository files',exact:true});
  const resize=files.getByRole('separator',{name:'Resize Files reading space',exact:true});
  await resize.focus();await page.keyboard.press('End');
  await expect.poll(()=>files.evaluate(node=>Math.round(node.getBoundingClientRect().width))).toBe(420);
  const history=page.locator('.history'), before=(await history.boundingBox())!;
  expect(before.x).toBeGreaterThan((await files.boundingBox())!.x+420);
  await files.getByRole('button',{name:'Minimize files',exact:true}).click();
  await expect(files).toHaveCount(0);await expect.poll(async()=>(await history.boundingBox())!.x).toBe(24);
  await page.getByRole('button',{name:'Show files',exact:true}).click();
  await expect.poll(()=>files.evaluate(node=>Math.round(node.getBoundingClientRect().width))).toBe(420);
  const grip=(await resize.boundingBox())!,left=(await files.boundingBox())!.x;
  await page.mouse.move(grip.x+grip.width/2,grip.y+grip.height/2);await page.mouse.down();
  await page.mouse.move(left+330,grip.y+grip.height/2,{steps:5});await page.mouse.up();
  await expect.poll(()=>files.evaluate(node=>Math.abs(node.getBoundingClientRect().width-330))).toBeLessThanOrEqual(1);
  await page.getByRole('button',{name:'Open developer workspace',exact:true}).click();
  const desk=page.getByRole('region',{name:'Developer workspace',exact:true});await expect(desk).toBeVisible();
  expect((await desk.boundingBox())!.x).toBeGreaterThan((await files.boundingBox())!.x+(await files.boundingBox())!.width);
  await files.getByRole('button',{name:'Minimize files',exact:true}).click();
  await expect.poll(()=>desk.evaluate(node=>Math.round(node.getBoundingClientRect().left))).toBe(18);
  await desk.getByRole('button',{name:'Back to agent',exact:true}).click();
  await page.getByRole('button',{name:'Show files',exact:true}).click();
  await resize.focus();await page.keyboard.press('End');
  await page.setViewportSize({width:900,height:960});
  await expect.poll(()=>files.evaluate(node=>Math.round(node.getBoundingClientRect().width))).toBe(288);
  await page.setViewportSize({width:1440,height:960});
  await expect.poll(()=>files.evaluate(node=>Math.round(node.getBoundingClientRect().width))).toBe(420);
  await page.screenshot({path:resolve('.local/files-adjustable-width.png')});
});

test('Modern navigation keeps independent edge actions readable and outside the history viewport',async({page})=>{
  await page.goto(server.launchUrl);await expect(page.locator('.mh-home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  for(const width of [1600,1280,1024,768,600,390]) {
    await page.setViewportSize({width,height:900});
    const buttons=['Show files','Explore repository map','Open developer workspace','Git'];
    const boxes=[];
    for(const name of buttons) {const node=page.getByRole('button',{name,exact:true});await expect(node).toBeVisible();const box=(await node.boundingBox())!;expect(box.height).toBeGreaterThanOrEqual(width>600&&['Open developer workspace','Git'].includes(name)?34:38);expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(width+1);boxes.push(box);}
    expect(boxes[0]!.x).toBeLessThan(30);const cluster=(await page.locator('.studio-actions').boundingBox())!;expect(width>600?cluster.x+cluster.width:Math.max(...boxes.map(box=>box.x+box.width))).toBeGreaterThan(width-30);
    if(width===1280)await page.screenshot({path:resolve('.local/modern-navigation-edges.png')});
    for(let i=0;i<boxes.length;i++)for(let j=i+1;j<boxes.length;j++){const a=boxes[i]!,b=boxes[j]!;expect(Math.max(0,Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x))*Math.max(0,Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y))).toBeLessThan(1);}
    const history=(await page.locator('.history').boundingBox())!;
    // Either the history runs behind the controls, or (601–1100 px, where they wrap) it starts below them.
    expect(history.y<boxes[0]!.y||history.y>=Math.max(...boxes.map(box=>box.y+box.height))-1).toBe(true);
    if(width>=768)expect(await page.evaluate(({x,y})=>document.elementFromPoint(x,y)?.closest('.workspace-leading,.workspace-secondary,.workspace-bar')!==null,{x:width/2,y:boxes[0]!.y+10})).toBe(false);
  }
});

test('Modern restores source tabs, reading page and Home resume after a hard reload without saving source or grants',async({page})=>{
  await page.goto(server.launchUrl);await expect(page.locator('.mh-home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  await page.getByRole('button',{name:'Open developer workspace',exact:true}).click();
  const desk=page.getByRole('region',{name:'Developer workspace',exact:true});
  const approve=desk.getByRole('button',{name:'Approve workspace reading'});
  await expect(approve.or(desk.getByRole('tablist'))).toBeVisible();if(await approve.isVisible())await approve.click();
  await page.getByRole('textbox',{name:'Find repository files',exact:true}).fill('src/cart/reading.ts');
  await page.locator('[data-spine-path="src/cart/reading.ts"]').click();
  const reader=desk.getByRole('region',{name:'Workspace file src/cart/reading.ts',exact:true});
  await reader.getByRole('textbox',{name:'Go to line in src/cart/reading.ts',exact:true}).fill('300');
  await reader.getByRole('button',{name:'Go',exact:true}).click();
  await expect(reader.locator('footer')).toContainText('450 lines');
  await reader.getByRole('button',{name:'Wrap',exact:true}).click();
  await expect.poll(async()=>{const response=await page.request.get(`${server.url}/v1/working-locations`);return JSON.stringify(await response.json());}).toContain('desk/document/0/src/cart/reading.ts');
  const saved=JSON.stringify(await (await page.request.get(`${server.url}/v1/working-locations`)).json());
  expect(saved).not.toContain('export const reviewLine');expect(saved).not.toContain('approved');expect(saved).not.toContain('prompt');
  await page.reload();await expect(desk).toBeVisible();await expect(reader.locator('footer')).toContainText('450 lines');
  await expect(reader.getByRole('button',{name:'Wrap',exact:true})).toHaveAttribute('aria-pressed','true');
  await reader.locator('.desk-code').focus();await page.keyboard.press('Alt+w');await expect(reader).toHaveCount(0);
  await desk.getByRole('button',{name:'Back to agent',exact:true}).click();
  await page.getByRole('button',{name:'Drishya',exact:true}).click();await expect(page.locator('.mh-home')).toBeVisible();
  await expect(page.getByRole('button',{name:/Resume your last workspace/})).toBeVisible();
});

test('Modern Home keeps sessions on discovery failure and reaches deep matching sessions',async({page})=>{
  await page.route('**/v1/sources',route=>route.fulfill({status:500,json:{error:'Synthetic discovery failure'}}));
  await page.goto(server.launchUrl);await expect(page.locator('.mh-home')).toBeVisible();
  await expect(page.locator('.mh-session')).not.toHaveCount(0);await expect(page.getByRole('alert')).toContainText('Local discovery');
  await page.unroute('**/v1/sources');
  const base=app.recording(ids.codex!);
  await page.route('**/v1/recordings',route=>route.fulfill({json:{recordings:Array.from({length:132},(_,i)=>({...base,id:`synthetic-home-${i}`,workspaceRoot:root,title:`Synthetic session ${String(i).padStart(3,'0')}`,lastSourceTime:new Date(Date.now()-i*1000).toISOString()}))}}));
  await page.route('**/v1/sources',route=>route.fulfill({json:{sources:[],errors:[]}}));
  await page.getByRole('button',{name:'Refresh sessions',exact:true}).click();
  await page.getByRole('textbox',{name:'Find sessions',exact:true}).fill('Synthetic session 131');
  await expect(page.getByText('Synthetic session 131',{exact:true})).toBeVisible();
  await page.getByRole('textbox',{name:'Find sessions',exact:true}).fill('');
  const list=page.locator('.mh-session-list');
  for(let i=0;i<4;i++){await list.evaluate(node=>{node.scrollTop=node.scrollHeight;node.dispatchEvent(new Event('scroll'));});await page.waitForTimeout(80);}
  await expect(page.getByText('Synthetic session 131',{exact:true})).toBeVisible();
  await page.screenshot({path:resolve('.local/modern-home-desktop.png')});
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({path:resolve('.local/modern-home-phone.png')});
});

test('Workspace Markdown opens as a readable document with an explicit exact-source view',async({page})=>{
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async(text:string)=>{(window as unknown as {copiedCode:string}).copiedCode=text;}}}));
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  await page.getByRole('button',{name:'Open developer workspace',exact:true}).click();
  const desk=page.getByRole('region',{name:'Developer workspace',exact:true});
  const grant=desk.getByRole('button',{name:'Approve workspace reading'});if(await grant.isVisible())await grant.click();
  await page.getByRole('textbox',{name:'Find repository files',exact:true}).fill('README.md');
  await page.locator('[data-spine-path="README.md"]').click();
  const document=desk.getByRole('region',{name:'Workspace file README.md',exact:true});
  await expect(document.getByRole('heading',{name:'Workspace guide'})).toBeVisible();
  await expect(document.getByRole('cell',{name:'Ready',exact:true})).toBeVisible();
  await expect(document.locator('.desk-markdown strong')).toHaveText('readable');
  const code=document.locator('.fenced-material');await code.getByRole('button',{name:'Copy',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {copiedCode:string}).copiedCode)).toBe('export const ready = true;');
  await code.getByRole('button',{name:'Wrap',exact:true}).click();await expect(code.locator('pre')).toHaveClass(/code-wrap/);
  await document.getByRole('button',{name:'Source',exact:true}).click();
  await expect(document.locator('.desk-code')).toContainText('# Workspace guide');
  await document.getByRole('button',{name:'Document',exact:true}).click();
  await expect(document.getByRole('heading',{name:'Workspace guide'})).toBeVisible();
});

test('whole-file Workspace search and line navigation reach distant source with bounded mounted rows',async({page})=>{
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  await page.getByRole('button',{name:'Open developer workspace',exact:true}).click();
  const desk=page.getByRole('region',{name:'Developer workspace',exact:true});
  const grant=desk.getByRole('button',{name:'Approve workspace reading'});await expect(grant.or(desk.getByRole('tablist'))).toBeVisible();if(await grant.isVisible())await grant.click();
  await page.getByRole('textbox',{name:'Find repository files',exact:true}).fill('src/cart/large.ts');
  await page.locator('[data-spine-path="src/cart/large.ts"]').click();
  const reader=desk.getByRole('region',{name:'Workspace file src/cart/large.ts',exact:true});
  await expect(reader.locator('footer')).toContainText('10000 lines');
  await reader.getByRole('searchbox',{name:'Find in src/cart/large.ts',exact:true}).fill('largeLine9000');
  await expect(reader.locator('.source-find [role=status]')).toHaveAttribute('aria-label','1 matching line in this file');
  await reader.getByRole('button',{name:'Next match',exact:true}).click();
  await expect(reader.locator('[data-source-line="9000"]')).toHaveAttribute('aria-current','location');
  expect(await reader.locator('[data-source-line]').count()).toBeLessThan(150);
  await reader.getByRole('textbox',{name:'Go to line in src/cart/large.ts',exact:true}).fill('10000');
  await reader.getByRole('button',{name:'Go',exact:true}).click();
  await expect(reader.locator('[data-source-line="10000"]')).toBeVisible();
  await expect(reader.getByRole('button',{name:'Previous',exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Open developer workspace',exact:true})).toHaveAttribute('aria-pressed','true');
  await desk.getByRole('button',{name:'Back to agent',exact:true}).click();
  await expect(page.getByRole('button',{name:'Open developer workspace',exact:true})).toHaveAttribute('aria-pressed','false');
});

test('Workspace creates an unsent file draft and forwards large contents as a native attachment',async({page})=>{
  const state={available:true,state:'idle',harness:'codex',tools:[],inventory:'unknown',approvals:[],output:''};let payload:any;
  await page.route('**/controller',route=>route.fulfill({json:state}));
  await page.route('**/controller/prompt',route=>{payload=route.request().postDataJSON();return route.fulfill({json:{...state,state:'completed'}});});
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  await page.getByRole('button',{name:'Open developer workspace',exact:true}).click();
  const desk=page.getByRole('region',{name:'Developer workspace',exact:true});
  const grant=desk.getByRole('button',{name:'Approve workspace reading'});await expect(grant.or(desk.getByRole('tablist'))).toBeVisible();if(await grant.isVisible())await grant.click();
  await desk.getByRole('button',{name:'＋ New file',exact:true}).click();
  await desk.getByRole('textbox',{name:'New workspace file path',exact:true}).fill('src/created.ts');
  await desk.getByRole('button',{name:'Create draft',exact:true}).click();
  const document=desk.getByRole('region',{name:'Workspace file src/created.ts',exact:true});
  await expect(document.getByRole('textbox',{name:'Local draft for src/created.ts',exact:true})).toBeFocused();
  const text='// complete new file\n'+'export const requested = 42;\n'.repeat(3000);
  await pasteDraft(document.getByRole('textbox',{name:'Local draft for src/created.ts',exact:true}),text);
  expect(payload).toBeUndefined();expect(()=>readFileSync(join(root,'src/created.ts'))).toThrow();
  await document.getByRole('button',{name:'Review creation with harness',exact:true}).click();
  const composer=page.getByRole('region',{name:'Harness prompt',exact:true});
  await expect(composer.getByRole('textbox',{name:'Prompt for selected harness session'})).toHaveValue(/does not already exist/);
  await expect(composer.getByRole('button',{name:'Preview attachment created.ts.drishya-draft.txt'})).toBeVisible();
  expect(payload).toBeUndefined();
  await composer.getByRole('button',{name:'Send prompt',exact:true}).click();
  await composer.getByRole('checkbox',{name:'This session is idle in other clients'}).check();
  await composer.getByRole('button',{name:'Confirm and send',exact:true}).click();
  await expect.poll(()=>payload).toBeDefined();
  expect(payload.attachments).toEqual([{name:'created.ts.drishya-draft.txt',type:'text',data:text}]);
  await page.getByLabel('More workspace options').click();
  await page.getByRole('button',{name:'Back to reading',exact:true}).click();
  await expect(desk).toBeVisible();await expect(document.getByRole('textbox',{name:'Local draft for src/created.ts',exact:true})).toBeFocused();
  const backDownload=page.waitForEvent('download');await document.getByRole('button',{name:'Download draft',exact:true,includeHidden:true}).locator('xpath=ancestor::details[1]').locator(':scope>summary').click();await document.getByRole('button',{name:'Download draft',exact:true}).click();
  expect(readFileSync((await (await backDownload).path())!,'utf8')).toBe(text);
  expect(payload.prompt.length).toBeLessThan(2000);
  expect(()=>readFileSync(join(root,'src/created.ts'))).toThrow();
});

test('an unexpected rendering failure has a usable recovery surface instead of a black screen',async({page})=>{
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.route(`**/v1/recordings/${ids.codex}/projection`,route=>route.fulfill({json:{...app.projection(ids.codex!),operations:null}}));
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  await expect(page.getByRole('heading',{name:'This view could not be displayed'})).toBeVisible();
  await page.getByRole('button',{name:'All sessions',exact:true}).click();
  await expect(page.locator('.mh-home')).toBeVisible();
});

test('Saved palette choices cover Home and session surfaces, and HUD controls retain the prompt draft',async({page})=>{
  await page.setViewportSize({width:1440,height:960});
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await expect(page.locator('.mh-header').getByRole('button',{name:'Demo',exact:true})).toHaveCount(0);
  await expect(page.getByRole('link',{name:'Star on GitHub'})).toHaveAttribute('href','https://github.com/drishya-dev/drishya');
  for(const [name,palette] of [['Jet Black','jet'],['Daylight','paper'],['Midnight','midnight']]) {
    await page.getByRole('button',{name:'Workspace settings',exact:true}).click();
    await page.getByRole('button',{name:name!,exact:true}).click();
    await expect(page.locator('html')).toHaveAttribute('data-palette',palette!);
    const expectedBase:Record<string,string>={jet:'rgb(0, 0, 0)',paper:'rgb(239, 237, 232)',midnight:'rgb(3, 6, 13)'};
    expect(await page.evaluate(()=>getComputedStyle(document.body).backgroundColor)).toBe(expectedBase[palette!]);
    const expectedFocus:Record<string,string>={jet:'rgb(79, 156, 255)',paper:'rgb(0, 100, 134)',midnight:'rgb(141, 184, 255)'};
    expect(await page.locator('html').evaluate(el=>{const probe=document.createElement('i');probe.style.color='var(--focus)';el.append(probe);const colour=getComputedStyle(probe).color;probe.remove();return colour;})).toBe(expectedFocus[palette!]);
    await page.getByRole('button',{name:'Close Workspace settings',exact:true}).click();
    await page.screenshot({path:resolve(`.local/palette-${palette}-home.png`)});
  }
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  const prompt=page.getByRole('region',{name:'Harness prompt'}),input=prompt.getByRole('textbox',{name:'Prompt for selected harness session'});
  await openComposer(page);
  await input.fill('Retain this local draft while minimizing.');
  await prompt.getByRole('button',{name:'Minimize prompt',exact:true}).click();
  await expect(input).toBeHidden();await prompt.getByRole('button',{name:'Expand prompt',exact:true}).click();await expect(input).toHaveValue('Retain this local draft while minimizing.');
  await page.getByRole('button',{name:'Minimize toolbox',exact:true}).click();await expect(page.locator('.modern-toolbox')).toBeHidden();
  await page.getByRole('button',{name:'Expand toolbox',exact:true}).click();await expect(page.locator('.modern-tool-station>.modern-toolbox')).toBeVisible();await expect(page.getByRole('dialog',{name:'Toolbox',exact:true})).toHaveCount(0);
  await input.fill('');
  for(const [name,palette] of [['Jet Black','jet'],['Daylight','paper'],['Midnight','midnight']]) {
    await page.getByRole('button',{name:'Workspace settings',exact:true}).click();await page.getByRole('button',{name:name!,exact:true}).click();await page.getByRole('button',{name:'Close Workspace settings',exact:true}).click();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.screenshot({path:resolve(`.local/palette-${palette}-session.png`)});
  }
});


test('minimized Modern composer keeps Stop and failure feedback available',async({page})=>{
  let state:any={available:true,state:'running',runId:'synthetic-mini',harness:'codex',tools:[],inventory:'unknown',approvals:[],output:''};
  let stopped=false;
  await page.route('**/controller',route=>route.fulfill({json:state}));
  await page.route('**/workspace',route=>route.fulfill({json:{approved:true,root,scope:'current-workspace'}}));
  await page.route('**/controller/stop',route=>{stopped=true;state={...state,state:'failed',error:'Synthetic failed turn'};return route.fulfill({json:state});});
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  const composer=page.getByRole('region',{name:'Harness prompt'});
  await expect(composer.getByRole('button',{name:'Stop turn',exact:true})).toBeVisible();
  await composer.getByRole('button',{name:'Minimize prompt',exact:true}).click();
  await expect(composer.getByRole('button',{name:'Expand prompt',exact:true})).toHaveText('Agent working…');
  await composer.getByRole('button',{name:'Stop turn',exact:true}).click();
  await expect.poll(()=>stopped).toBe(true);
  await expect(composer.getByRole('button',{name:'Expand prompt',exact:true})).toHaveText('Needs attention');
  await composer.getByRole('button',{name:'Expand prompt',exact:true}).click();
  await expect(composer.getByRole('alert')).toContainText('Synthetic failed turn');
});
test('source refresh retains reading, compares versions and blocks a stale native edit handoff',async({page})=>{
  const path='src/cart/versions.ts',original=readFileSync(join(root,path),'utf8');
  let prompts=0;await page.route('**/controller/prompt',route=>{prompts++;return route.abort();});
  try {
    await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
    await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
    const grant=page.getByRole('button',{name:/^Enable workspace reading/});
    await expect(grant.or(page.locator('.folder-explorer[data-reading-access=current]'))).toBeVisible();if(await grant.isVisible())await grant.click();
    await page.getByRole('textbox',{name:'Find repository files',exact:true}).fill(path);
    await page.locator(`[data-spine-path="${path}"]`).click();
    const reader=page.getByRole('dialog',{name:path,exact:true});await expect(reader.locator('.current-file-code')).toContainText('version = 1');
    writeFileSync(join(root,path),'export const version = 2;\n');
    await reader.getByRole('button',{name:'Refresh',exact:true}).click();
    await expect(reader.getByRole('region',{name:'Source version status'})).toContainText('Source changed on disk');
    await expect(reader.locator('.current-file-code')).toContainText('version = 1');
    await reader.getByRole('button',{name:'Keep reading',exact:true}).click();
    await reader.getByRole('button',{name:'Compare versions',exact:true}).click();
    const comparison=page.getByRole('dialog',{name:`Source versions · ${path}`,exact:true});
    await expect(comparison.locator('.diff-scroll')).toContainText('version = 1');await expect(comparison.locator('.diff-scroll')).toContainText('version = 2');
    await page.setViewportSize({width:390,height:844});expect(await comparison.evaluate(n=>n.scrollWidth-n.clientWidth)).toBeLessThanOrEqual(1);
    await comparison.getByRole('button',{name:`Close Source versions · ${path}`,exact:true}).click();
    await reader.getByRole('button',{name:'Use latest',exact:true}).click();await expect(reader.locator('.current-file-code')).toContainText('version = 2');
    await expect(reader).toContainText('Previous reading retained');
    await page.setViewportSize({width:1440,height:960});
    await reader.getByRole('button',{name:'Open in Workspace',exact:true}).click();
    const file=page.getByRole('region',{name:`Workspace file ${path}`,exact:true});
    await file.getByRole('button',{name:'Edit file',exact:true}).click();
    const editor=file.getByRole('textbox',{name:`Local draft for ${path}`,exact:true});await editor.fill('export const version = 3;\n');
    writeFileSync(join(root,path),'export const version = 4;\n');
    await file.getByRole('button',{name:'Review edit with harness',exact:true}).click();
    await expect(file.getByRole('region',{name:'Draft source conflict'})).toContainText('Disk differs');
    await expect(file.getByRole('button',{name:'Review edit with harness',exact:true})).toBeDisabled();
    await expect(editor).toHaveText('export const version = 3;');expect(prompts).toBe(0);
    await file.getByRole('button',{name:'Compare draft to disk',exact:true}).click();
    await expect(file.getByRole('region',{name:`Draft comparison for ${path}`})).toContainText('Latest checked disk snapshot');
    await expect(file.locator('.diff-scroll')).toContainText('version = 4');await expect(file.locator('.diff-scroll')).toContainText('version = 3');
    await file.getByRole('button',{name:'Edit draft',exact:true}).click();
    await page.screenshot({path:resolve('.local/source-conflict-retained.png')});
    await file.getByRole('button',{name:'Discard draft',exact:true,includeHidden:true}).locator('xpath=ancestor::details[1]').locator(':scope>summary').click();await file.getByRole('button',{name:'Discard draft',exact:true}).click();
  } finally {writeFileSync(join(root,path),original);}
});

test('Modern scroll thumbs hide after activity and resize edges retain cursor and keyboard behavior',async({page})=>{
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  const follow=page.getByRole('switch',{name:'Automatically follow new work'});if(await follow.getAttribute('aria-checked')==='true')await follow.click();
  const history=page.locator('.history'),width=await history.evaluate(n=>n.clientWidth);
  await history.evaluate(n=>n.scrollTop=n.scrollTop>10?n.scrollTop-10:10);
  await expect(history).toHaveAttribute('data-scroll-active','');await page.mouse.move(500,25);
  await expect(history).not.toHaveAttribute('data-scroll-active','');expect(await history.evaluate(n=>n.clientWidth)).toBe(width);
  const resize=page.getByRole('separator',{name:'Resize Files reading space'});
  expect(await resize.evaluate(n=>getComputedStyle(n,'::after').content)).toBe('none');
  expect(await resize.evaluate(n=>getComputedStyle(n).cursor)).toContain('resize');
  await resize.focus();await page.keyboard.press('End');await expect(resize).toHaveAttribute('aria-valuenow',await resize.getAttribute('aria-valuemax')??'');
  await page.keyboard.press('Enter');await expect(resize).toHaveAttribute('aria-valuenow','260');
  await page.emulateMedia({forcedColors:'active'});expect(await history.evaluate(n=>getComputedStyle(n).scrollbarColor)).toBe('auto');
});

test('both local harness sessions start observing by default and update with Follow off',async({page})=>{
  for(const harness of ['codex','claude-code']) {
    const journal=join(dir,`default-live-${harness}.jsonl`),timestamp='2026-10-18T00:00:00Z',session=`default-live-${harness}`;
    const seed=harness==='codex'?{timestamp,type:'session_meta',payload:{id:session,cwd:root}}:{timestamp,type:'user',uuid:`${session}-user`,sessionId:session,cwd:root,message:{role:'user',content:`Default live ${harness}`}};
    writeFileSync(journal,JSON.stringify(seed)+'\n');const {recordingId}=await app.ingest.importSource(harness,journal);
    await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${recordingId}`);
    await expect.poll(()=>app.recording(recordingId).live).toBe(true);
    const follow=page.getByRole('switch',{name:'Automatically follow new work'});await expect(follow).toHaveAttribute('aria-checked','true');await follow.click();
    const top=await page.locator('.history').evaluate(n=>n.scrollTop),command=`echo default-live-${harness}`;
    const rows=harness==='codex'?[{timestamp,type:'response_item',payload:{type:'function_call',name:'exec_command',call_id:'default-live-call',arguments:JSON.stringify({cmd:command})}},{timestamp,type:'response_item',payload:{type:'function_call_output',call_id:'default-live-call',output:'live result'}}]:[{timestamp,type:'assistant',uuid:'default-live-tool',sessionId:session,cwd:root,message:{role:'assistant',content:[{type:'tool_use',id:'default-live-call',name:'Bash',input:{command}}]}},{timestamp,type:'user',uuid:'default-live-result',sessionId:session,cwd:root,message:{role:'user',content:[{type:'tool_result',tool_use_id:'default-live-call',content:'live result'}]}}];
    appendFileSync(journal,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
    // No explicit sync call: the watcher started by opening the session owns ingestion.
    await expect(page.locator('.history .op')).toContainText(command);
    await expect(page.locator('.history .op')).toContainText('live result');
    expect(await page.locator('.history').evaluate(n=>n.scrollTop)).toBe(top);expect(app.recording(recordingId).live).toBe(true);
    await expect(follow).toHaveAttribute('aria-checked','false');
  }
});
test('a real pending-input shape expands the composer and replies to that request without sending a prompt',async({page})=>{
  let state:any={available:true,harness:'codex',state:'running',runId:'input-run',output:'',tools:[],inventory:'runtime',approvals:[],inputRequests:[]};
  const question={id:'q0',header:'Approach',question:'Which approach?',multiple:false,allowText:true,options:[{id:'o0',label:'Small patch',description:'Focused change'},{id:'o1',label:'Refactor',description:'Wider change'}]};
  let answer:any,prompts=0;
  await page.route('**/workspace',route=>route.fulfill({json:{approved:true,root,scope:'current-workspace'}}));
  await page.route('**/controller',route=>route.fulfill({json:state}));
  await page.route('**/controller/prompt',route=>{prompts++;return route.abort();});
  await page.route('**/controller/answer',route=>{answer=route.request().postDataJSON();state={...state,state:'completed',inputRequests:[]};return route.fulfill({json:state});});
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  const composer=page.getByRole('region',{name:'Harness prompt',exact:true});
  await composer.getByRole('button',{name:'Minimize prompt',exact:true}).click();
  state={...state,state:'approval',inputRequests:[{id:'input-request',questions:[question]}]};
  const form=page.getByRole('form',{name:'Agent needs your input'});await expect(form).toBeVisible();
  await expect(composer.locator('.modern-composer-state')).toHaveText('Needs an answer');
  await expect(form.getByRole('button',{name:'Send answer',exact:true})).toBeDisabled();
  await form.getByRole('radio',{name:/Small patch/}).check();
  await form.getByRole('textbox',{name:'Answer: Which approach?',exact:true}).fill('Keep scope tiny');
  await expect(form.getByRole('radio',{name:/Small patch/})).not.toBeChecked();
  for(const width of [1440,600]) {await page.setViewportSize({width,height:900});expect(await composer.evaluate(n=>n.scrollWidth-n.clientWidth)).toBeLessThanOrEqual(1);await page.screenshot({path:resolve(`.local/native-input-${width}.png`)});}
  await form.getByRole('button',{name:'Send answer',exact:true}).click();
  await expect.poll(()=>answer).toEqual({runId:'input-run',requestId:'input-request',answers:{q0:{options:[],text:'Keep scope tiny'}}});
  expect(prompts).toBe(0);await expect(form).toHaveCount(0);
});

test('completed native turns open chronological review without implying attribution',async({page})=>{
  const status={available:true,state:'completed',runId:'finished-input',afterSequence:0,harness:'codex',output:'',tools:[],inventory:'runtime',approvals:[]};
  let after:string|null=null;
  await page.route('**/controller',route=>route.fulfill({json:status}));
  await page.route('**/since?*',route=>{after=new URL(route.request().url()).searchParams.get('after');return route.continue();});
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  await page.getByLabel('More workspace options').click();
  await page.getByRole('button',{name:'Review new activity',exact:true}).click();
  const review=page.getByRole('dialog',{name:'Session review',exact:true});await expect(review).toContainText('Since this turn began');
  await expect(review.locator('.review-counts')).toBeVisible();expect(after).toBe('0');
});


test('Home keeps workspace scope on empty filters and navigates all virtual sessions with the keyboard',async({page})=>{
  const base=app.store.getRecording(ids.codex!)!;
  const recordings=Array.from({length:180},(_,i)=>({...base,id:`keyboard-${i}`,title:`Keyboard session ${String(i).padStart(3,'0')}`,workspaceRoot:i%2?'/work/beta':'/work/alpha',lastSourceTime:new Date(Date.now()-i*3600000).toISOString()}));
  await page.route(/\/v1\/recordings$/,route=>route.fulfill({json:{recordings}}));
  await page.route('**/v1/sources',route=>route.fulfill({json:{sources:[],errors:[]}}));
  await page.goto(server.launchUrl);await expect(page.locator('.mh-session').first()).toBeVisible();
  const list=page.locator('.mh-session-list');await list.focus();await page.keyboard.press('End');
  await expect(page.locator('[data-session-index="179"] .mh-session-open')).toBeFocused();
  expect(await page.locator('.mh-session').count()).toBeLessThan(35);
  await page.keyboard.press('Home');await expect(page.locator('[data-session-index="0"] .mh-session-open')).toBeFocused();
  await page.locator('.mh-workspaces').getByRole('button',{name:/alpha.*90/}).click();
  const search=page.getByRole('textbox',{name:'Find sessions',exact:true});await search.fill('Keyboard session 001');
  await expect(page.locator('.mh-empty h2')).toHaveText('No matching sessions');
  await expect(page.locator('.mh-results>header h2')).toHaveText('alpha');await expect(page.locator('.mh-session')).toHaveCount(0);
  await search.press('Escape');await expect(search).toHaveValue('');await expect(page.locator('.mh-session').first()).toContainText('Keyboard session 000');
  await page.getByRole('button',{name:'Clear filters',exact:true}).click();await expect(page.locator('.mh-results>header h2')).toHaveText('All sessions');
  await page.setViewportSize({width:390,height:844});await search.fill('Keyboard session 17');
  await page.getByRole('button',{name:'Clear session search',exact:true}).click();await expect(search).toHaveValue('');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:resolve('.local/home-polish-phone.png')});
});

test('workspace utilities have grouped keyboard navigation without hiding expanded usage or trapping focus',async({page})=>{
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  const trigger=page.getByLabel('More workspace options',{exact:true});await trigger.focus();await page.keyboard.press('Enter');
  const menu=page.locator('.workspace-menu[open]');await expect(menu.getByText('This session',{exact:true})).toBeVisible();await expect(menu.getByText('Move around',{exact:true})).toBeVisible();await expect(menu.getByText('Share',{exact:true})).toBeVisible();await expect(menu.getByRole('button',{name:'Changes',exact:true})).toHaveCount(0);
  await page.keyboard.press('ArrowDown');await expect(menu.locator('.workspace-utilities').locator('button:not(:disabled),a[href],summary').filter({visible:true}).first()).toBeFocused();
  await menu.locator('.usage-peek>summary').focus();if (!await menu.locator('.usage-peek').evaluate(el => (el as HTMLDetailsElement).open)) await page.keyboard.press('Enter');await expect(menu.getByRole('heading',{name:'Context',exact:true})).toBeVisible();await expect(menu.getByText('No context reading recorded.',{exact:true})).toBeVisible();
  await page.keyboard.press('End');await expect(menu.getByRole('link',{name:'Export recording',exact:true}).or(menu.getByRole('button',{name:'Rescan original journal',exact:true})).last()).toBeFocused();
  await page.keyboard.press('Escape');await expect(trigger).toBeFocused();await expect(menu).toHaveCount(0);
  for(const width of [1440,600]) {
    await page.setViewportSize({width,height:844});await trigger.click();if (!await page.locator('.usage-peek').evaluate(el => (el as HTMLDetailsElement).open)) await page.locator('.workspace-menu .usage-peek>summary').click();
    const box=(await page.locator('.workspace-menu>div').boundingBox())!;expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(width+1);
    await page.screenshot({path:resolve(`.local/utilities-polish-${width}.png`)});await page.mouse.click(10,400);await expect(menu).toHaveCount(0);
  }
});


test('captured commands page the whole session, filter outcomes and preserve complete large input',async({page})=>{
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async(text:string)=>{(window as unknown as {copiedCommand:string}).copiedCommand=text;}}}));
  const journal=join(dir,'commands-review.jsonl'),timestamp='2026-10-18T00:00:00Z';
  const rows=[JSON.stringify({timestamp,type:'session_meta',payload:{id:'commands-review',cwd:root}})];
  for(let n=0;n<71;n++){
    const command=n===70?'echo '+('complete-input '.repeat(500))+'END_OF_CAPTURED_COMMAND':`echo ledger-command-${n}`;
    rows.push(JSON.stringify({timestamp,type:'response_item',payload:{type:'function_call',name:'exec_command',call_id:`ledger-${n}`,arguments:JSON.stringify({cmd:command})}}));
    rows.push(JSON.stringify({timestamp,type:'response_item',payload:{type:'function_call_output',call_id:`ledger-${n}`,output:JSON.stringify({output:`ledger output ${n}`,metadata:{exit_code:n%2}})}}));
  }
  writeFileSync(journal,rows.join('\n')+'\n');const {recordingId}=await app.ingest.importSource('codex',journal);
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${recordingId}`);
  await expect(page.locator('.history')).toBeVisible();
  await page.keyboard.press('Control+k');const nav=page.getByRole('dialog',{name:'Navigate workspace',exact:true});await nav.getByRole('combobox').fill('Find commands');
  await nav.getByRole('option').filter({hasText:'Find commands'}).click();
  const dialog=page.getByRole('dialog',{name:'Commands',exact:true});await expect(dialog).toContainText('71 matching commands');
  const cards=dialog.locator('.captured-command');await expect(cards).toHaveCount(25);
  const first=cards.first();await expect(first.locator('.commands-limit')).toContainText('Preview');
  await expect(first.getByRole('button',{name:'Copy command',exact:true})).toHaveCount(0);
  await first.locator('.command-full-input>summary').click();await expect(first).toContainText('END_OF_CAPTURED_COMMAND');
  await dialog.getByRole('button',{name:'Older',exact:true}).click();await expect(cards.first()).toContainText('ledger-command-45');
  await cards.first().getByRole('button',{name:'Copy command',exact:true}).click();expect(await page.evaluate(()=>(window as unknown as {copiedCommand:string}).copiedCommand)).toBe('echo ledger-command-45');
  await dialog.getByRole('button',{name:'Older',exact:true}).click();await expect(cards).toHaveCount(21);await expect(cards.last()).toContainText('ledger-command-0');
  const newerResponse=page.waitForResponse(response=>response.url().includes('/commands?')&&response.url().includes('direction=newer'));
  await dialog.getByRole('button',{name:'Newer',exact:true}).click();expect((await (await newerResponse).json()).items[0].command).toBe('echo ledger-command-45');await expect(cards.first()).toContainText('ledger-command-45');
  await dialog.getByRole('searchbox',{name:'Filter command previews',exact:true}).fill('ledger-command-1');await expect(dialog).toContainText('11 matching commands');
  await dialog.getByRole('combobox',{name:'Command outcome',exact:true}).selectOption('error');await expect(dialog.locator('.command-outcome').first()).toHaveText('Failed');
  await page.setViewportSize({width:390,height:844});expect(await dialog.evaluate(n=>n.scrollWidth-n.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:resolve('.local/captured-commands-phone.png')});
  await cards.first().getByRole('button',{name:'Open activity',exact:false}).click();await expect(dialog).toHaveCount(0);await expect(page.getByRole('region',{name:'Operation detail'})).toBeVisible();
  await page.keyboard.press('Escape');await openSessionReview(page);
  const review=page.getByRole('dialog',{name:'Session review',exact:true});await review.locator('.review-tools>summary').click();await review.getByRole('button',{name:'Commands',exact:true}).click();await expect(review).toHaveCount(0);await expect(dialog).toContainText('71 matching commands');

});


test('Review tools show factual findings, all prompt windows and a redacted downloadable packet',async({page})=>{
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async(text:string)=>{(window as unknown as {packetCopy:string}).packetCopy=text;}}}));
  const journal=join(dir,'review-insights.jsonl'),timestamp='2026-10-18T00:00:00Z';
  const rows=[JSON.stringify({timestamp,type:'session_meta',payload:{id:'review-insights',cwd:root}})];
  for(let n=0;n<45;n++){
    rows.push(JSON.stringify({timestamp,type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:`PROMPT_OVERVIEW_${n} — inspect the check`}]}}));
    rows.push(JSON.stringify({timestamp,type:'response_item',payload:{type:'function_call',name:'exec_command',call_id:`overview-${n}`,arguments:JSON.stringify({cmd:'npm test'})}}));
    rows.push(JSON.stringify({timestamp,type:'response_item',payload:{type:'function_call_output',call_id:`overview-${n}`,output:JSON.stringify({output:n%7?'1 passed':'1 failed',metadata:{exit_code:n%7?0:1}})}}));
  }
  writeFileSync(journal,rows.join('\n')+'\n');const {recordingId}=await app.ingest.importSource('codex',journal);
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${recordingId}`);await expect(page.locator('.history')).toBeVisible();
  const launch=async(name:string)=>{await page.keyboard.press('Control+k');const nav=page.getByRole('dialog',{name:'Navigate workspace',exact:true});await nav.getByRole('combobox').fill(name);await nav.getByRole('option').filter({hasText:name}).click();};
  await launch('Review findings');let dialog=page.getByRole('dialog',{name:'Review findings',exact:true});await expect(dialog).toContainText('Same command failed 7 of 45 runs');await expect(dialog).toContainText('npm test');
  await dialog.getByRole('button',{name:'Close Review findings',exact:true}).click();await launch('Prompt overview');dialog=page.getByRole('dialog',{name:'Prompt overview',exact:true});await expect(dialog.locator('.insights-intro p')).toHaveText('The work recorded between each prompt and the next, with its latest outcomes.');await expect(dialog.locator('.insights-intro p')).not.toContainText(/led to|started/);await expect(dialog.locator('.prompt-overview-row')).toHaveCount(20);await expect(dialog.locator('.prompt-overview-row').first()).toContainText('PROMPT_OVERVIEW_44');
  await dialog.getByRole('button',{name:'Next',exact:true}).click();await expect(dialog.locator('.prompt-overview-row').first()).toContainText('PROMPT_OVERVIEW_24');await dialog.locator('.prompt-overview-row').first().getByRole('button',{name:'Open prompt',exact:false}).click();await expect(dialog).toHaveCount(0);await expect(page.locator('.history')).toContainText('PROMPT_OVERVIEW_24');
  await page.evaluate(({recordingId})=>localStorage.setItem(`drishya-review-questions-v1:daemon:${recordingId}`,JSON.stringify([{id:'note',operationId:'captured-review-op',sequence:1,title:'Review note',question:'Check the edge condition. sk-proj-abcdefghijklmnopqrstuvw0123456789',owner:'Reviewer',status:'open',createdAt:'',updatedAt:''}])),{recordingId});
  await openSessionReview(page);const review=page.getByRole('dialog',{name:'Session review',exact:true});await review.locator('.review-tools>summary').click();await review.getByRole('button',{name:'Prepare review packet',exact:true}).click();
  dialog=page.getByRole('dialog',{name:'Review packet',exact:true});await dialog.getByRole('button',{name:'Prepare packet preview',exact:true}).click();const preview=dialog.getByRole('textbox',{name:'Review packet preview',exact:true}),text=await preview.inputValue();expect(text).toContain('45 test runs');expect(text).toContain('Open reviewer questions (1)');expect(text).not.toContain('abcdefghijklmnop');
  await dialog.getByRole('button',{name:'Copy packet',exact:true}).click();expect(await page.evaluate(()=>(window as unknown as {packetCopy:string}).packetCopy)).toBe(text);
  const download=page.waitForEvent('download');await dialog.getByRole('button',{name:'Download Markdown',exact:true}).click();const file=await download;expect(readFileSync((await file.path())!,'utf8')).toBe(text);
  for(const width of [1440,390]){await page.setViewportSize({width,height:900});expect(await dialog.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);await page.screenshot({path:resolve(`.local/review-packet-${width}.png`)});}
});


test('captured changes lead to typed map connections, current reading and a persistent change scope',async({page})=>{
  await page.route('**/controller',route=>route.fulfill({status:503,json:{error:'Synthetic native runtime unavailable'}}));
  const id=ids['claude-code']!;
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);await expect(page.locator('.history')).toBeVisible();
  await openSessionReview(page);
  const review=page.getByRole('dialog',{name:'Session review',exact:true}),map=review.locator('.review-file-map').first();await expect(map).toBeVisible();const path=(await map.getAttribute('aria-label'))!.replace('Show map connections for ','');await map.click();await expect(review).toHaveCount(0);
  const approve=page.getByRole('button',{name:'Map the whole repository',exact:true});if(await approve.isVisible())await approve.click();
  const connections=page.getByRole('region',{name:'Direct import connections',exact:true});await expect(connections.locator('.map-connection-root')).toHaveText(path);
  await expect(connections).toContainText('static relationships');await connections.getByRole('button',{name:/^(Read current file|Approve reading & open file)$/}).click();
  const current=page.locator('.current-file-reader');await expect(current).toBeVisible();await expect(current.locator('.current-file-code')).toBeVisible();await current.locator(':scope>header button[aria-label^="Close "]').click();
  await connections.getByRole('button',{name:'Show full map',exact:true}).click();const changes=page.getByRole('button',{name:/^Changes /});await changes.click();await expect(changes).toHaveAttribute('aria-pressed','true');await expect(page.locator('.map-scope-note')).toContainText('Change locations');
  const toggle=page.getByRole('switch',{name:'Import paths',exact:true});if(await toggle.getAttribute('aria-checked')==='true')await toggle.click();
  await page.getByRole('button',{name:'Back to work',exact:true}).click();await page.getByRole('button',{name:'Explore repository map',exact:true}).click();await expect(changes).toHaveAttribute('aria-pressed','true');
  await page.getByRole('textbox',{name:'Find a file on the map',exact:true}).fill(path);await page.locator('.map-matches').getByRole('button',{name:path,exact:true}).click();if(await toggle.getAttribute('aria-checked')!=='true')await toggle.click();
  for(const width of [1440,390]){await page.setViewportSize({width,height:900});await expect(connections).toBeVisible();expect(await page.locator('.map-tools button:visible').evaluateAll(nodes=>nodes.every(node=>{const r=node.getBoundingClientRect();return node.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));}))).toBe(true);const tools=(await page.locator('.map-tools').boundingBox())!,reader=(await connections.boundingBox())!;for(const control of await page.getByRole('navigation',{name:'Workspace views'}).locator('button:visible').all()){const b=(await control.boundingBox())!;expect(tools.y).toBeGreaterThanOrEqual(b.y+b.height);}if(width===390)expect(reader.y).toBeGreaterThanOrEqual(tools.y+tools.height);expect(reader.x+reader.width).toBeLessThanOrEqual(width+1);await page.screenshot({path:resolve(`.local/map-investigation-${width}.png`)});}
});


test('saved file selections recover as references and unavailable selections do not crash',async({page})=>{
  const id=ids['claude-code']!;
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);await expect(page.locator('.history')).toBeVisible();
  await openSessionReview(page);await page.locator('.review-file-entry>button').first().click();
  const reader=page.locator('dialog.file-workspace'),choice=reader.getByRole('combobox',{name:'First step',exact:true});await expect(choice.locator('option').first()).toBeAttached();
  const key=(await choice.locator('option').last().getAttribute('value'))!;await choice.selectOption(key);
  await expect.poll(async()=>{const response=await page.request.get(`${server.url}/v1/working-locations`);return JSON.stringify(await response.json());}).toContain(key);
  await page.reload();await expect(reader).toBeVisible();await expect(choice).toHaveValue(key);await expect(page.getByText('This view could not be displayed',{exact:true})).toHaveCount(0);
  await page.route('**/v1/working-locations',route=>route.request().method()==='GET'?route.fulfill({json:{version:1,sessions:[{id,entries:[['location',{filePanel:'src/checkout/guard.ts'}],['evidence/trail',{cursor:0,visits:[{id:0,location:{filePanel:'src/checkout/guard.ts'},memory:[['file/left','missing/read']]}]}]]}]}}):route.continue());
  await page.reload();await expect(reader).toBeVisible();await expect(reader.getByRole('status').filter({hasText:'This saved item is unavailable'})).toBeVisible();await expect(page.getByText('This view could not be displayed',{exact:true})).toHaveCount(0);
});


test('a failed reader screen can recover by navigating to a healthy session',async({page})=>{
  const id=ids['claude-code']!;
  let failedReads=0;
  await page.route(`**/v1/recordings/${id}/file-operations?*`,route=>{failedReads++;return route.fulfill({json:{operations:[null],total:1}});});
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);await expect(page.locator('.history')).toBeVisible();
  await openSessionReview(page);await page.locator('.review-file-entry>button').first().click();
  const fallback=page.getByText('This view could not be displayed',{exact:true});
  await expect(fallback).toBeVisible();
  const failedBefore=failedReads;
  // Hold bootstrap to prove recovery never remounts the old failed reader while loading.
  let resume=()=>{};const pending=new Promise<void>(resolve=>{resume=resolve;});
  await page.route('**/v1/recordings',async route=>{await pending;await route.continue();});
  await page.evaluate(id=>{location.hash=`/r/${id}`;},ids.codex!);
  try {await expect(page.getByText('Starting…',{exact:true})).toBeVisible();expect(failedReads).toBe(failedBefore);} finally {resume();}
  await expect(page.locator('.history')).toBeVisible();await expect(fallback).toHaveCount(0);
  expect(failedReads).toBe(failedBefore);
  // Going Home from the same failed reader must also clear retained viewer state.
  await page.evaluate(id=>{location.hash=`/r/${id}`;},id);
  await expect(fallback).toBeVisible();
  await page.evaluate(()=>{location.hash='';});
  await expect(page.locator('.home')).toBeVisible();await expect(fallback).toHaveCount(0);
});


test('finding membership shows distinguishing evidence and reaches every exact operation',async({page})=>{
  const journal=join(dir,'finding-members.jsonl'),rows:unknown[]=[{type:'session_meta',payload:{id:'finding-members',cwd:root}}];
  const command=`npm test -- stable-command ${'x'.repeat(520)} tail-marker`;
  for(let n=0;n<70;n++){rows.push({type:'response_item',payload:{type:'function_call',name:'exec_command',call_id:`member-${n}`,arguments:JSON.stringify({cmd:command})}});rows.push({type:'response_item',payload:{type:'function_call_output',call_id:`member-${n}`,output:JSON.stringify({output:n?'1 passed':'1 failed',metadata:{exit_code:n?0:1}})}});}
  const path='src/shared/config.ts';
  const editTimes=['2026-10-18T12:00:01Z','2026-10-18T12:00:02Z'];
  for(const [n,timestamp] of editTimes.entries()){
    const call_id=`member-edit-${n}`;
    rows.push({timestamp,type:'response_item',payload:{type:'custom_tool_call',name:'apply_patch',call_id,input:`*** Begin Patch\n*** Update File: ${path}\n@@\n-prior\n+change ${n}\n*** End Patch`}});
    rows.push({timestamp,type:'response_item',payload:{type:'custom_tool_call_output',call_id,output:n?'Error: patch did not apply':`Success. Updated the following files:\nM ${path}`}});
  }
  writeFileSync(journal,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');const {recordingId:id}=await app.ingest.importSource('codex',journal);
  const findings=await app.history.reviewInsights(id),finding=findings.findings.find(item=>item.kind==='repeated-command')!;
  const changes=await app.history.findingMembers(id,'missing-change');expect(changes.total).toBe(2);
  const endpoint=`${server.url}/v1/recordings/${id}/finding-members?key=${encodeURIComponent(finding.key)}`;
  expect((await page.request.get(endpoint)).status()).toBe(401);
  const headers={authorization:`Bearer ${server.token}`};expect((await page.request.get(endpoint+'&page=-1',{headers})).status()).toBe(400);expect((await page.request.get(endpoint+'&page=0.5',{headers})).status()).toBe(400);expect((await page.request.get(endpoint+'&q='+encodeURIComponent('x'.repeat(201)),{headers})).status()).toBe(400);
  expect((await (await page.request.get(endpoint+'&page=2',{headers})).json()).items).toHaveLength(20);
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);await expect(page.locator('.history')).toBeVisible();
  await page.keyboard.press('Control+k');const nav=page.getByRole('dialog',{name:'Navigate workspace',exact:true});await nav.getByRole('combobox').fill('Review findings');await nav.getByRole('option').filter({hasText:'Review findings'}).click();
  const dialog=page.getByRole('dialog',{name:'Review findings',exact:true});await dialog.getByRole('button',{name:'Inspect all 70 operations',exact:true}).click();const members=dialog.locator('.finding-member');await expect(members).toHaveCount(25);
  await expect(dialog.getByText(command,{exact:true})).toHaveCount(1);
  await expect(members.first()).not.toContainText('stable-command');
  await expect(members.first()).toContainText('Failed tool outcome');
  await expect(members.nth(1)).toContainText('Tool returned');
  await dialog.getByRole('button',{name:'Next members',exact:true}).click();await expect(dialog.getByText('Page 2 of 3 · up to 25 per page',{exact:true})).toBeVisible();await dialog.getByRole('button',{name:'Next members',exact:true}).click();await expect(dialog.locator('.finding-member')).toHaveCount(20);
  const filter=dialog.getByRole('searchbox',{name:'Filter finding members',exact:true});await filter.fill('no such member');await expect(dialog.locator('.finding-member')).toHaveCount(0);await filter.fill('tail-marker');await expect(dialog.locator('.finding-member')).toHaveCount(25);await filter.fill('');await expect(filter).toHaveValue('');
  for(const width of [1440,600]){await page.setViewportSize({width,height:900});expect(await dialog.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);await page.screenshot({path:resolve(`.local/finding-members-${width}.png`)});}
  await dialog.getByRole('button',{name:'← Findings',exact:true}).click();await expect(dialog.getByRole('button',{name:'Inspect all 70 operations',exact:true})).toBeFocused();
  await dialog.getByLabel('Finding category').selectOption('missing-change');
  const inspectChanges=dialog.getByRole('button',{name:'Inspect all 2 operations',exact:true});
  await expect(inspectChanges).toBeVisible();await inspectChanges.click();
  await expect(members).toHaveCount(2);
  for(const [n,timestamp] of editTimes.entries()){
    const row=members.nth(n);
    expect((await row.innerText()).split(path)).toHaveLength(2);
    await expect(row.getByText(`Observation ${changes.items[n]!.sequence}`,{exact:true})).toBeVisible();
    await expect(row.locator('time')).toHaveAttribute('datetime',timestamp);
    await expect(row).toContainText(n ? 'Failed tool outcome' : 'Tool returned');
  }
  await members.last().getByRole('button',{name:'Open action ↗',exact:true}).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(`article.selected[data-op-id="${changes.items[1]!.operationId}"]`).getByRole('region',{name:'Operation detail',exact:true})).toBeVisible();
});


test('Files Markdown has document source recovery and a complete large-file fallback',async({page})=>{
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  await page.getByRole('button',{name:'Open developer workspace',exact:true}).click();const desk=page.getByRole('region',{name:'Developer workspace',exact:true}),grant=desk.getByRole('button',{name:'Approve workspace reading',exact:true});await expect(grant.or(desk.getByRole('tablist'))).toBeVisible();if(await grant.isVisible())await grant.click();await desk.getByRole('button',{name:'Back to agent',exact:true}).click();
  const files=page.getByRole('textbox',{name:'Find repository files',exact:true});await files.fill('README.md');await page.locator('[data-spine-path="README.md"]').click();
  const reader=page.locator('.current-file-reader');await expect(reader.getByRole('heading',{name:'Workspace guide',exact:true})).toBeVisible();await expect(reader.getByRole('cell',{name:'Ready',exact:true})).toBeVisible();await expect(reader.locator('.desk-markdown strong')).toHaveText('readable');for(const width of [1440,390]){await page.setViewportSize({width,height:900});await page.screenshot({path:resolve(`.local/current-document-${width}.png`)});}await page.setViewportSize({width:1440,height:900});
  const modes=reader.getByRole('group',{name:'Markdown presentation',exact:true});await modes.getByRole('button',{name:'Source',exact:true}).click();await expect(reader.locator('.whole-source')).toContainText('# Workspace guide');await reader.getByRole('searchbox',{name:'Find in current source file',exact:true}).fill('readable');await expect(reader).toContainText('1 matching line');await modes.getByRole('button',{name:'Document',exact:true}).click();await expect(reader.getByRole('heading',{name:'Workspace guide',exact:true})).toBeVisible();await modes.getByRole('button',{name:'Source',exact:true}).click();await expect(reader.getByRole('searchbox',{name:'Find in current source file',exact:true})).toHaveValue('readable');
  await expect.poll(async()=>JSON.stringify(await (await page.request.get(`${server.url}/v1/working-locations`)).json())).toContain('disk/formatted');await page.reload();await expect(reader).toBeVisible();await expect(reader.getByRole('group',{name:'Markdown presentation',exact:true}).getByRole('button',{name:'Source',exact:true})).toHaveAttribute('aria-pressed','true');
  await reader.locator(':scope>header button[aria-label^="Close "]').click();await files.fill('large-document.md');await page.locator('[data-spine-path="large-document.md"]').click();await expect(reader.getByRole('status').filter({hasText:'Rendered documents support'})).toBeVisible();await reader.getByRole('group',{name:'Markdown presentation',exact:true}).getByRole('button',{name:'Source',exact:true}).click();await reader.getByRole('textbox',{name:'Go to current source line',exact:true}).fill('6000');await reader.getByRole('button',{name:'Go to line',exact:true}).click();await expect(reader.locator('[data-source-line="6000"]')).toContainText('Markdown source line 6000');
  for(const width of [1440,390]){await page.setViewportSize({width,height:900});expect(await reader.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);await page.screenshot({path:resolve(`.local/current-markdown-${width}.png`)});}
});


test('the largest rendered document is a setting: a 6,000-line Markdown file stays Source by default and renders as a document with the larger limit',async({page})=>{
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  await page.getByRole('button',{name:'Open developer workspace',exact:true}).click();const desk=page.getByRole('region',{name:'Developer workspace',exact:true}),grant=desk.getByRole('button',{name:'Approve workspace reading',exact:true});await expect(grant.or(desk.getByRole('tablist'))).toBeVisible();if(await grant.isVisible())await grant.click();await desk.getByRole('button',{name:'Back to agent',exact:true}).click();
  const files=page.getByRole('textbox',{name:'Find repository files',exact:true});await files.fill('large-document.md');await page.locator('[data-spine-path="large-document.md"]').click();
  const reader=page.locator('.current-file-reader');const note=reader.getByRole('status').filter({hasText:'Rendered documents support'});
  await expect(note).toContainText('5,000 lines · 256 KiB');await expect(note).toContainText('larger limit is in Settings');
  await page.getByRole('button',{name:'Workspace settings',exact:true}).click();const settings=page.getByRole('dialog',{name:'Workspace settings'});
  await settings.getByRole('tab',{name:'Reading',exact:true}).click();
  await settings.getByRole('combobox',{name:'Largest rendered document',exact:true}).selectOption('large');
  await page.getByRole('button',{name:'Close Workspace settings'}).click();
  await expect(note).toHaveCount(0);await expect(reader.locator('.desk-markdown, .current-document').first()).toContainText('Markdown source line 6000');
  expect(await page.evaluate(()=>localStorage.getItem('drishya.documentSize'))).toBe('large');
});


test('a restored current reader requests fresh consent and keeps inspector navigation reachable',async({page})=>{
  const path=join(dir,'reading-consent.jsonl');writeFileSync(path,[{type:'session_meta',payload:{id:'reading-consent',cwd:root}},{type:'response_item',payload:{type:'function_call',name:'exec_command',call_id:'reader-origin',arguments:JSON.stringify({cmd:'echo recorded input'})}}].map(row=>JSON.stringify(row)).join('\n')+'\n');const {recordingId:id}=await app.ingest.importSource('codex',path),operation=app.projection(id).operations[0]!;
  await page.route('**/v1/working-locations',route=>route.request().method()==='GET'?route.fulfill({json:{version:1,sessions:[{id,entries:[['location',{currentFile:'README.md',filePanel:'src/cart/total.ts',selectedOp:operation.id}]]}]}}):route.continue());
  let reads=0;page.on('request',request=>{if(request.url().includes(`/v1/recordings/${id}/workspace/document?`))reads++;});
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);
  const reader=page.locator('.current-file-reader');await expect(reader.getByRole('region',{name:'Current file access',exact:true})).toBeVisible();expect(reads).toBe(0);await expect(page.locator('dialog[open]')).toHaveCount(1);
  await reader.getByRole('button',{name:'Approve current-file reading',exact:true}).click();await expect(reader.getByRole('heading',{name:'Workspace guide',exact:true})).toBeVisible();expect(reads).toBeGreaterThan(0);await expect(reader.getByRole('alert')).toHaveCount(0);
  await reader.locator(':scope>header button[aria-label^="Close "]').click();const inspector=page.getByRole('region',{name:'Operation detail',exact:true});await expect(inspector).toBeVisible();const workspace=page.getByRole('button',{name:'Open developer workspace',exact:true}),button=(await workspace.boundingBox())!,panel=(await inspector.boundingBox())!;expect(panel.y).toBeGreaterThanOrEqual(button.y+button.height);
  await workspace.click();await expect(inspector).toHaveCount(0);const desk=page.getByRole('region',{name:'Developer workspace',exact:true});await expect(desk.getByRole('tablist')).toBeVisible();await desk.getByRole('button',{name:'Back to agent',exact:true}).click();await expect(inspector).toBeVisible();
});

test('captured excerpt comparison uses current reader consent, exact positions and phone-safe diff',async({page})=>{
  const file=join(root,'comparison.ts'),journal=join(dir,'comparison.jsonl'),timestamp='2026-10-18T00:00:00Z';
  writeFileSync(file,'export const untouched=1;\nexport const current=2;\n');
  const rows=[{type:'user',uuid:'compare-user',sessionId:'compare',cwd:root,message:{role:'user',content:'Read comparison.ts'},timestamp},{type:'assistant',uuid:'compare-call',cwd:root,timestamp,message:{role:'assistant',content:[{type:'tool_use',id:'compare-read',name:'Read',input:{file_path:file,offset:2,limit:1}}]}},{type:'user',uuid:'compare-result',cwd:root,timestamp,toolUseResult:{file:{filePath:file,content:'export const captured=1;',startLine:2,numLines:1,totalLines:2}},message:{role:'user',content:[{type:'tool_result',tool_use_id:'compare-read',content:'2→export const captured=1;'}]}}];
  writeFileSync(journal,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');const id=(await app.ingest.importSource('claude-code',journal)).recordingId;
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);
  await expect(page.locator('.history')).toBeVisible();
  const grant=page.getByRole('button',{name:/^Enable workspace reading/});await expect(grant).toBeVisible();await grant.click();await expect(grant).toHaveCount(0);
  await page.getByRole('treeitem',{name:'comparison.ts',exact:true}).click();
  const current=page.locator('.current-file-reader');await expect(current).toBeVisible();await current.getByRole('button',{name:'Agent work on this file',exact:true}).click();
  const history=page.getByRole('dialog',{name:'Work on comparison.ts',exact:true});await expect(history).toBeVisible();await history.getByRole('button',{name:'Compare with disk',exact:true}).click();
  const comparison=page.getByRole('dialog',{name:'Source versions · comparison.ts',exact:true});await expect(comparison).toContainText('Lines 2–2');await expect(comparison).toContainText('current=2');await expect(comparison).toContainText('captured=1');await expect(comparison).toContainText('placed by matching its lines');
  expect(await comparison.locator('.diff-scroll').textContent()).not.toContain('untouched');
  await page.setViewportSize({width:390,height:844});expect(await comparison.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:resolve('.local/captured-disk-comparison-phone.png')});
});

test('Git timeline scrolls into older history without commit-range pages and keeps compact controls reachable',async({page})=>{
  const git=(args:string[],input?:string)=>execFileSync('git',['-c','core.fsmonitor=false',...args],{cwd:root,encoding:'utf8',windowsHide:true,input}).trim();
  const tree=git(['rev-parse','HEAD^{tree}']);let tip=git(['rev-parse','HEAD']);for(let index=0;index<82;index++)tip=git(['commit-tree',tree,'-p',tip],`Continuous fixture ${index}\n`);git(['update-ref','refs/heads/main',tip]);
  await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
  await expect(page.locator('.modern-composer-identity')).toHaveText('');await expect(page.locator('.modern-composer-intro')).toHaveCount(0);await expect(page.locator('.modern-composer-location code')).toHaveCount(0);await expect(page.locator('.modern-composer-identity>svg')).toHaveCount(1);await expect(page.locator('.modern-composer-location')).not.toBeEmpty();
  for(const width of [600,1440]){await page.setViewportSize({width,height:960});await expect.poll(async()=>{const boxes=await page.getByRole('navigation',{name:'Workspace views',exact:true}).locator('button:visible').evaluateAll(elements=>elements.map(el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y,right:r.right,bottom:r.bottom};}));return boxes.every((a,index)=>a.x>=0&&a.right<=width&&boxes.slice(index+1).every(b=>a.right<=b.x||b.right<=a.x||a.bottom<=b.y||b.bottom<=a.y));}).toBe(true);}
  await openGitDestination(page, 'Git graph');
  const atlas = page.getByRole('dialog', { name: 'Git graph', exact: true });
  const grant = atlas.getByRole('button', { name: 'Approve read-only Git', exact: true });
  // Git checks access asynchronously before showing the consent prompt.
  await expect(grant.or(atlas.locator('.atlas-layout'))).toBeVisible();
  if (await grant.isVisible()) await grant.click();
  await expect(atlas.locator('.atlas-commit')).toHaveCount(50);await expect(atlas.getByRole('navigation',{name:'Commit pages'})).toHaveCount(0);
  const graph=atlas.getByLabel('Commits, oldest on the left; drag to pan, pinch or Ctrl + wheel to zoom',{exact:true});await graph.focus();await page.keyboard.press('PageUp');await expect.poll(()=>atlas.locator('.atlas-commit').count()).toBeGreaterThan(50);
  await atlas.getByLabel('Choose Git commit',{exact:true}).selectOption(tip);await expect(atlas.locator('.atlas-message')).toContainText('Continuous fixture 81');await atlas.getByRole('button',{name:'Back to Git graph',exact:true}).click();
  await atlas.getByRole('button',{name:'Fit graph',exact:true}).click();await settled(graph);await page.screenshot({path:resolve('.local/git-network-continuous.png')});
  // Ctrl + wheel zooms about the pointer: the commit under it stays where it was.
  const anchor=atlas.locator(`[data-commit-hash="${tip}"]`),centre=async()=>{const b=(await anchor.boundingBox())!;return b.x+b.width/2;},zoomLabel=atlas.getByRole('group',{name:'Git graph view'}).locator('output');
  await anchor.scrollIntoViewIfNeeded();const x0=await centre(),box=(await graph.boundingBox())!,label0=await zoomLabel.textContent();await page.mouse.move(x0,box.y+box.height/2);
  await page.keyboard.down('Control');await page.mouse.wheel(0,-240);await page.keyboard.up('Control');await expect(zoomLabel).not.toHaveText(label0!);await settled(graph);
  expect(Math.abs(await centre()-x0)).toBeLessThan(12);expect(await page.evaluate(()=>devicePixelRatio)).toBe(1);
});


test('prompt symbol and workspace name stay on one compact line for both harnesses',async({page})=>{
 await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
 for(const harness of ['codex','claude-code']){
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids[harness]}`);
  await openComposer(page);
  const target=page.locator('.modern-composer-target'),symbol=target.locator('svg'),name=target.locator('.modern-composer-location');
  await expect(symbol).toBeVisible();await expect(name).toHaveText('shop');await expect(target).not.toContainText(/Codex|Claude/);
  for(const width of [320,390,1440]){
   await page.setViewportSize({width,height:900});
   for(const text of ['shop','extremely-long-workspace-name-for-a-large-monorepo-'.repeat(4)]){
    await name.locator('span').evaluate((node,text)=>node.textContent=text,text);await settled(target);
    const icon=(await symbol.boundingBox())!,label=(await name.boundingBox())!,row=(await target.boundingBox())!;
    expect(Math.abs(icon.y+icon.height/2-label.y-label.height/2)).toBeLessThan(1.5);
    expect(label.x-icon.x-icon.width).toBeGreaterThanOrEqual(7);expect(label.x-icon.x-icon.width).toBeLessThanOrEqual(11);
    expect(row.height).toBeLessThanOrEqual(24);expect(label.x+label.width).toBeLessThanOrEqual(width);
   }
   await page.screenshot({path:resolve(`.local/prompt-inline-${harness}-${width}.png`)});
  }
 }
});


test('file peek keeps tabs beside agent, replaces preview and anchors all four resize edges',async({page})=>{
 await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
 await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
 await expect(page.locator('.modern-session-header .studio-session')).toHaveCount(0);
 const grant=page.getByRole('button',{name:/Enable workspace reading/});await expect(grant.or(page.locator('[data-spine-path="README.md"]'))).toBeVisible();if(await grant.isVisible())await grant.click();
 const open=async(path:string,pin=false)=>page.evaluate(({path,pin})=>window.dispatchEvent(new CustomEvent('drishya-preview-file',{detail:{path,pin}})),{path,pin});
 await open('src/cart/total.ts');const reader=page.locator('.file-peek-reader');await expect(reader).toBeVisible();
 await expect(reader.locator('.current-file-code')).toContainText('total = 42');
 await expect(reader.getByRole('tab')).toHaveCount(1);
 await reader.getByRole('tab').dblclick();
 await open('src/cart/reading.ts');await expect(reader.getByRole('tab')).toHaveCount(2);
 await reader.getByRole('searchbox',{name:'Find in current source file'}).fill('reviewLine449');
 await open('README.md');await expect(reader.getByRole('tab')).toHaveCount(2);await expect(reader.getByRole('tab',{name:/reading.ts/})).toHaveCount(0);
 await reader.getByRole('tab',{name:/README.md/}).dblclick();await open('src/cart/reading.ts');await expect(reader.getByRole('searchbox',{name:'Find in current source file'})).toHaveValue('reviewLine449');
 await expect(reader.getByRole('tab')).toHaveCount(3);
 await reader.getByRole('tab',{name:/reading.ts/}).focus();await page.keyboard.press('Home');await expect(reader.getByRole('tab',{name:/total.ts/})).toBeFocused();
 const initial=(await reader.boundingBox())!,history=(await page.locator('.history').boundingBox())!;
 expect(history.x+history.width).toBeLessThanOrEqual(initial.x+1);
 const composer=(await page.locator('.prompt-composer').boundingBox())!;expect(initial.y+initial.height).toBeLessThanOrEqual(composer.y-8);

 for(const [edge,dx,dy] of [['left',-35,0],['right',-25,0],['top',0,-10],['bottom',0,-20]] as const){
  const before=(await reader.boundingBox())!,handle=reader.locator(`.edge-${edge}`),box=(await handle.boundingBox())!;
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2);await page.mouse.down();await page.mouse.move(box.x+box.width/2+dx,box.y+box.height/2+dy,{steps:5});await page.mouse.up();
  const after=(await reader.boundingBox())!;
  if(edge==='left'){expect(Math.abs(after.x-before.x-dx)).toBeLessThan(2);expect(Math.abs(after.x+after.width-before.x-before.width)).toBeLessThan(2);}
  if(edge==='right'){expect(Math.abs(after.x-before.x)).toBeLessThan(2);expect(Math.abs(after.width-before.width-dx)).toBeLessThan(2);}
  if(edge==='top'){expect(Math.abs(after.y-before.y-dy)).toBeLessThan(2);expect(Math.abs(after.y+after.height-before.y-before.height)).toBeLessThan(2);}
  if(edge==='bottom'){expect(Math.abs(after.y-before.y)).toBeLessThan(2);expect(Math.abs(after.height-before.height-dy)).toBeLessThan(2);}
 }
 const before=(await reader.boundingBox())!,title=reader.locator('header h2'),titleBox=(await title.boundingBox())!;
 await page.mouse.move(titleBox.x+titleBox.width/2,titleBox.y+titleBox.height/2);await page.mouse.down();await page.mouse.move(titleBox.x+titleBox.width/2-45,titleBox.y+titleBox.height/2+20,{steps:5});await page.mouse.up();
 const moved=(await reader.boundingBox())!;expect(Math.abs(moved.x-Math.max(page.viewportSize()!.width*.48,before.x-45))).toBeLessThan(2);expect(Math.abs(moved.y-before.y-20)).toBeLessThan(2);
 await page.screenshot({path:resolve('.local/tabbed-file-peek.png')});
 await reader.getByRole('button',{name:'Close preview tab src/cart/total.ts'}).click();await expect(reader.getByRole('tab')).toHaveCount(2);
 await reader.getByRole('button',{name:'Reset File reader window layout'}).click();
 await page.setViewportSize({width:600,height:844});
 await expect(async () => {
  const bounds = (await reader.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x+bounds.width).toBeLessThanOrEqual(600);
  expect(bounds.height).toBeGreaterThan(150);
  expect(await reader.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
 }).toPass({timeout:5000});
 await page.screenshot({path:resolve('.local/tabbed-file-peek-600.png')});
 await page.setViewportSize({width:1440,height:900});
 await expect.poll(async()=>JSON.stringify(await (await page.request.get(`${server.url}/v1/working-locations`)).json())).toContain('peek/tabs');
 await page.route('**/workspace',route=>route.fulfill({json:{approved:false,root,scope:'current-workspace'}}));
 let reads=0;await page.route('**/workspace/document?**',route=>{reads++;return route.continue();});
 await page.reload();await expect(reader).toBeVisible();await expect(reader.getByRole('tab')).toHaveCount(2);
 await expect(reader.getByRole('region',{name:'Current file access'})).toBeVisible();expect(reads).toBe(0);
});


test('last material clears the prompt without an oversized gap',async({page})=>{
 await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
 for(const width of [1440,390]){
  await page.setViewportSize({width,height:960});
  for(const collapsed of [false,true]){
   await openComposer(page);
   const composer=page.locator('.prompt-composer');
   if(collapsed)await composer.getByRole('button',{name:'Minimize prompt',exact:true}).click();
   const history=page.locator('.history');await history.evaluate(node=>node.scrollTop=node.scrollHeight);
   await expect.poll(async()=>history.evaluate(node=>Math.abs(node.scrollHeight-node.clientHeight-node.scrollTop))).toBeLessThan(2);
   await expect.poll(async()=>{const prompt=(await composer.boundingBox())!;const last=await history.locator('.passage-slot').last().boundingBox();return last?prompt.y-last.y-last.height:-999;}).toBeGreaterThanOrEqual(6);
   const prompt=(await composer.boundingBox())!,last=(await history.locator('.passage-slot').last().boundingBox())!;expect(prompt.y-last.y-last.height).toBeLessThan(collapsed?260:100); // UI-28c: the reserved space does not shrink when the box collapses
   await page.screenshot({path:resolve(`.local/prompt-gap-${width}-${collapsed}.png`)});
  }
  await page.locator('.prompt-composer').getByRole('button',{name:'Expand prompt',exact:true}).click();
 }
});


test('Files single click replaces preview and double click keeps a file without entering Workspace',async({page})=>{
 await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
 const files=page.getByRole('complementary',{name:'Repository files'});
 const grant=files.getByRole('button',{name:/Enable workspace reading/});
 // A cold fixture has no prior grant: wait for the permission phase before choosing.
 await expect(grant.or(files.locator('[data-spine-path="README.md"]'))).toBeVisible();
 if(await grant.isVisible())await grant.click();
 await files.locator('[data-spine-path="README.md"]').click();const reader=page.locator('.file-peek-reader');await expect(reader.getByRole('tab')).toHaveCount(1);await expect(reader.locator('.file-peek-tab.preview')).toHaveCount(1);
 await files.locator('[data-spine-path="package.json"]').click();await expect(reader.getByRole('tab')).toHaveCount(1);await expect(reader.getByRole('tab')).toContainText('package.json');
 await files.locator('[data-spine-path="package.json"]').dblclick();await expect(reader.locator('.file-peek-tab.preview')).toHaveCount(0);
 await files.locator('[data-spine-path="README.md"]').click();await expect(reader.getByRole('tab')).toHaveCount(2);await expect(page.locator('.developer-workspace')).toHaveCount(0);
 await reader.getByRole('button',{name:'Close README.md',exact:true}).click();await expect(reader).toHaveCount(0);await expect(page.locator('.history')).toBeVisible();
 await files.locator('[data-spine-path="package.json"]').click();await expect(reader.getByRole('tab')).toHaveCount(2);
 await page.setViewportSize({width:600,height:844});const show=page.getByRole('button',{name:'Show files',exact:true});await expect(show).toBeVisible();await expect(show.or(files)).not.toHaveCount(0);if(!await files.isVisible())await show.click();await files.locator('[data-spine-path="README.md"]').click();await expect(reader.locator('header h2')).toHaveText('README.md');await expect(files).toHaveCount(0);
 await page.setViewportSize({width:1440,height:900});await reader.getByRole('button',{name:'Open in Workspace',exact:true}).click();
 const desk=page.getByRole('region',{name:'Developer workspace',exact:true});await expect(desk).toBeVisible();
 await expect(page.getByRole('button',{name:'Open developer workspace',exact:true})).toHaveAttribute('aria-pressed','true');
 const leading=(await page.locator('.workspace-leading').boundingBox())!,deskBox=(await desk.boundingBox())!;expect(deskBox.y).toBeLessThanOrEqual(leading.y+leading.height+16);await expect(page.locator('.modern-tool-station')).toBeHidden();
 await page.screenshot({path:resolve('.local/workspace-right-stack.png')});

});

test('restored Explorer preview stays beside history and above prompt across window changes',async({page})=>{
 await page.route('**/v1/working-locations',route=>route.request().method()==='GET'?route.fulfill({json:{version:1,sessions:[{id:ids.codex,entries:[['location',{currentFile:'README.md'}],['surface/File reader',{x:400,y:64,width:850,height:1000}]]}]}}):route.continue());
 await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
 const grant=page.getByRole('button',{name:/Enable workspace reading/});if(await grant.isVisible())await grant.click();
 const reader=page.locator('.file-peek-reader');await expect(reader).toBeVisible();
 for(const width of [1920,1440,1000]){
  await page.setViewportSize({width,height:900});
  for(const collapsed of [false,true]){
   await openComposer(page);
   if(collapsed)await page.locator('.prompt-composer').getByRole('button',{name:'Minimize prompt',exact:true}).click();
   await expect.poll(async()=>{const r=(await reader.boundingBox())!,p=(await page.locator('.prompt-composer').boundingBox())!;return r.y+r.height-p.y;}).toBeLessThanOrEqual(-8);
   const r=(await reader.boundingBox())!,controls=(await page.locator('.studio-actions').boundingBox())!,h=(await page.locator('.history').boundingBox())!;
   expect(r.x).toBeGreaterThanOrEqual(width*.48-1);expect(r.x+r.width).toBeLessThanOrEqual(width-47);expect(r.y).toBeGreaterThanOrEqual(controls.y+controls.height+8);expect(h.x+h.width).toBeLessThanOrEqual(r.x+1);
   if(collapsed)await page.locator('.prompt-composer').getByRole('button',{name:'Expand prompt',exact:true}).click();
  }
 }
 await page.screenshot({path:resolve('.local/explorer-preview-safe.png')});
 // 600 px is the narrowest supported window (the 390 px case was a phone width). The reader refits in its resize handler, so
 // wait for the refit instead of reading the old layout (macOS runner, 18 Nov).
 await page.setViewportSize({width:600,height:844});await expect.poll(async()=>(await reader.boundingBox())!.width).toBeLessThanOrEqual(600);
 await page.setViewportSize({width:1440,height:900});await page.reload();await expect(reader).toBeVisible();
 await expect.poll(async()=>{const r=(await reader.boundingBox())!,p=(await page.locator('.prompt-composer').boundingBox())!;return r.y+r.height-p.y;}).toBeLessThanOrEqual(-8);
});

test('Explorer preview defaults to a compact right reader with title-bar keyboard movement',async({page})=>{
 await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${ids.codex}`);
 const grant=page.getByRole('button',{name:/Enable workspace reading/});await expect(grant.or(page.locator('[data-spine-path="README.md"]'))).toBeVisible();if(await grant.isVisible())await grant.click();await page.evaluate(()=>window.dispatchEvent(new CustomEvent('drishya-preview-file',{detail:{path:'README.md'}})));
 const reader=page.locator('.file-peek-reader');await expect(reader).toBeVisible();await expect(reader.getByRole('button',{name:'Move File reader window',exact:true})).toHaveCount(0);
 for(const width of [1920,1440]){
  await page.setViewportSize({width,height:960});await reader.getByRole('button',{name:'Reset File reader window layout',exact:true}).click();
  await expect.poll(async()=>Math.abs((await reader.boundingBox())!.width-width*.28)).toBeLessThan(2);
  const box=(await reader.boundingBox())!,prompt=(await page.locator('.prompt-composer').boundingBox())!,controls=(await page.locator('.studio-actions').boundingBox())!;
  const scale=await page.evaluate(()=>parseFloat(getComputedStyle(document.documentElement).fontSize)/16);
  expect(box.x+box.width).toBeCloseTo(width-48*scale,0);expect(box.height).toBeGreaterThan(450);expect(box.y).toBeGreaterThan(controls.y+controls.height);expect(box.y+box.height).toBeLessThan(prompt.y-8);
  expect(await page.locator('.history .passage').first().evaluate(node=>getComputedStyle(node).zoom)).toBe('0.9');
 }
 const title=reader.locator(':scope>header'),before=(await reader.boundingBox())!;await title.focus();await page.keyboard.press('ArrowLeft');await expect.poll(async()=>Math.abs((await reader.boundingBox())!.x-before.x+16)).toBeLessThan(2);await page.keyboard.press('Home');
 await expect.poll(async()=>Math.abs((await reader.boundingBox())!.x-before.x)).toBeLessThan(2);
 const strip=(await reader.locator('.file-peek-tabs').boundingBox())!;await page.mouse.move(strip.x+strip.width-24,strip.y+strip.height/2);await page.mouse.down();await page.mouse.move(strip.x+strip.width-44,strip.y+strip.height/2,{steps:4});await page.mouse.up();expect(Math.abs((await reader.boundingBox())!.x-before.x+20)).toBeLessThan(2);
 await page.screenshot({path:resolve('.local/compact-preview-desktop.png')});
 // The reader refits in its resize handler; read its bounds once it has (it measured the 1440 px layout on macOS, 18 Nov).
 await page.setViewportSize({width:600,height:900});await expect.poll(()=>page.locator('.history .passage').first().evaluate(node=>getComputedStyle(node).zoom)).toBe('1');await expect.poll(async()=>{const box=(await reader.boundingBox())!;return box.x>=0&&box.x+box.width<=600;}).toBe(true);
 await page.setViewportSize({width:1440,height:960});await reader.getByRole('button',{name:'Close README.md',exact:true}).click();await expect(reader).toHaveCount(0);expect(await page.locator('.history .passage').first().evaluate(node=>getComputedStyle(node).zoom)).toBe('1');
});
