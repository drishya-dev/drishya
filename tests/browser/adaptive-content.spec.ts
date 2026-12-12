import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {test,expect} from './legacy-test.ts';
import {pointAtHistory} from './history-gestures.ts';
import {App} from '../../apps/daemon/src/app.ts';
import {startServer,type RunningServer} from './browser-server.ts';
let dir:string,app:App,server:RunningServer;
test.beforeAll(async()=>{dir=mkdtempSync(join(tmpdir(),'drishya-adaptive-'));app=new App(dir);server=await startServer({app,port:0,token:'synthetic-adaptive'});});
test.afterAll(async()=>{await server.close();await app.close();if(!resolve(dir).startsWith(resolve(tmpdir())+sep))throw Error('unsafe temporary path');rmSync(dir,{recursive:true,force:true});});
const body='{"id":9007199254740993,"n":-0,"d":1.2300}';
async function visibleExcerpt(card:import('@playwright/test').Locator){
 await expect.poll(()=>card.locator('.output').last().evaluate(element=>{
  const walker=document.createTreeWalker(element,NodeFilter.SHOW_TEXT);let node:Node|null;
  while(node=walker.nextNode()){const start=node.textContent?.indexOf('Sibling remains')??-1;if(start<0)continue;const range=document.createRange();range.setStart(node,start);range.setEnd(node,start+15);const rect=range.getBoundingClientRect();let top=rect.top,bottom=rect.bottom;for(let parent=element.parentElement;parent;parent=parent.parentElement){const style=getComputedStyle(parent);if(/auto|scroll|hidden|clip/.test(style.overflowY)){const box=parent.getBoundingClientRect();top=Math.max(top,box.top);bottom=Math.min(bottom,box.bottom);}if(parent.matches('article[data-op-id]'))break;}return Math.max(0,bottom-top);}return 0;
 })).toBeGreaterThan(8);
}
const mixed=()=>`{"content":[{"type":"text","text":"Sibling remains"},{"type":"text","mimeType":"application/json","text":${JSON.stringify(body)}},{"type":"text","mimeType":"text/csv","text":"name,value\\nfirst,2"},{"type":"resource_link","name":"PDF","uri":"https://example.invalid/report.pdf","mimeType":"application/pdf"}],"structuredContent":${body}}`;
for(const kind of ['mcp','native','wrapped'] as const)test(`${kind} shared selector preserves exact siblings, nested data and resource references`,async({page})=>{
 const sample=JSON.parse(readFileSync(resolve('apps/ui/public/demo/bundle.json'),'utf8')),op=sample.projection.operations.find((item:{kind:string})=>item.kind==='mcp');op.artifactIds=[];
 const raw=kind==='wrapped'?JSON.stringify([{status:'fulfilled',value:{output:mixed(),exit_code:0}}]):mixed();
 if(kind==='mcp')op.detail={kind:'mcp',server:'unknown',tool:'arbitrary',input:{},resultPreview:raw};else{op.kind='shell';op.origin={type:'native',tool:'shell_command'};op.detail={kind:'shell',command:'unknown command',outputPreview:raw,exitCode:0};}
 let remote=0;await page.route('https://example.invalid/**',route=>{remote++;return route.abort();});
 await page.route('**/demo/bundle.json',route=>route.fulfill({json:sample}));await page.goto(new URL(`/?demo&experience=modern&motion=0&at=${(op.endSequence??op.startSequence)+1}`,server.launchUrl).href);await expect(page.locator('.history')).toBeVisible();
 const reading=()=>card.getByRole('button',{name:/^(Open larger|Inspect data)$/}),card=page.locator(`article[data-op-id="${op.id}"]`);await card.scrollIntoViewIfNeeded();const views=card.getByRole('group',{name:'Result views',exact:true});await expect(views).toHaveCount(1);await reading().hover();await visibleExcerpt(card);
 await views.locator('.captured-data-sources summary').click();await views.getByRole('combobox',{name:'Content',exact:true}).selectOption('Whole result');await reading().click();let dialog=page.getByRole('dialog',{name:'Data',exact:true});await dialog.getByRole('button',{name:'Original',exact:true}).click();await expect(dialog.locator('.data-original')).toHaveText(raw);await page.keyboard.press('Escape');
 const choices=views.getByRole('combobox',{name:'Content',exact:true}),options=await choices.locator('option').allTextContents(),nested=options.find(field=>field.endsWith('/content/1/text'))!;expect(nested).toBeTruthy();await choices.selectOption(nested);await reading().click();dialog=page.getByRole('dialog',{name:'Data',exact:true});await expect(dialog).toContainText('9007199254740993');await dialog.getByRole('button',{name:'Original',exact:true}).click();await expect(dialog.locator('.data-original')).toHaveText(body);await page.keyboard.press('Escape');
 await choices.selectOption(options.find(field=>field.endsWith('/structuredContent'))!);await expect(views).toContainText('formatted by Drishya');await reading().click();dialog=page.getByRole('dialog',{name:'Data',exact:true});await expect(dialog).toContainText('formatted by Drishya');await dialog.getByRole('button',{name:'Formatted field',exact:true}).click();await expect(dialog.locator('.data-original')).toHaveText(body);await expect(dialog.getByRole('button',{name:'Copy formatted field',exact:true})).toBeVisible();await expect(dialog.getByRole('button',{name:'Copy original',exact:true})).toHaveCount(0);await page.keyboard.press('Escape');
 await views.locator('.captured-data-sources summary').click();await views.getByRole('button',{name:'Inspect delimited text',exact:true}).click();dialog=page.getByRole('dialog',{name:'Delimited text',exact:true});await expect(dialog.locator('.data-original')).toHaveText('name,value\nfirst,2');await page.keyboard.press('Escape');
 await views.getByRole('button',{name:'Inspect resources · 1',exact:true}).click();dialog=page.getByRole('dialog',{name:'Resources',exact:true});await expect(dialog).toContainText('No text body');expect(remote).toBe(0);await page.keyboard.press('Escape');
 await views.getByRole('button',{name:'Inspect documents · 3',exact:true}).click();dialog=page.getByRole('dialog',{name:'Documents',exact:true});await dialog.getByRole('button',{name:'Original',exact:true}).click();await expect(dialog.locator('.resource-source')).toHaveText(raw);await page.keyboard.press('Escape');
 for(const width of [1440,600]){await page.setViewportSize({width,height:900});await card.scrollIntoViewIfNeeded();await card.hover();expect(await views.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);}
 await visibleExcerpt(card);await page.screenshot({path:resolve(`.local/adaptive-${kind}-600.png`)});
});
test('raw Markdown is an explicit reading choice and unavailable JSON stays literal',async({page})=>{
 const sample=JSON.parse(readFileSync(resolve('apps/ui/public/demo/bundle.json'),'utf8')),op=sample.projection.operations.find((item:{kind:string})=>item.kind==='mcp');op.artifactIds=[];const raw='# Captured guide\n\nText with <img src="https://example.invalid/never">.';op.detail={kind:'mcp',server:'unknown',tool:'unknown',input:{},resultPreview:raw};
 await page.addInitScript(()=>{
  let copied='';
  Object.defineProperty(navigator,'clipboard',{value:{writeText:async(text:string)=>{copied=text;},readText:async()=>copied}});
 });
 let remote=0;await page.route('https://example.invalid/**',route=>{remote++;return route.abort();});await page.route('**/demo/bundle.json',route=>route.fulfill({json:sample}));await page.goto(new URL('/?demo&experience=modern&motion=0',server.launchUrl).href);await expect(page.locator('.history')).toBeVisible();await pointAtHistory(page);await page.mouse.wheel(0,-100000);const card=page.locator(`article[data-op-id="${op.id}"]`);await card.scrollIntoViewIfNeeded();const views=card.getByRole('group',{name:'Result views',exact:true});await views.locator('summary').click();await views.getByRole('button',{name:'Inspect documents · 1',exact:true}).click();let dialog=page.getByRole('dialog',{name:'Documents',exact:true});await expect(dialog.locator('.resource-source')).toHaveText(raw);await dialog.getByRole('button',{name:'Read as Markdown',exact:true}).click();await expect(dialog.getByRole('heading',{name:'Captured guide',exact:true})).toBeVisible();expect(remote).toBe(0);await page.keyboard.press('Escape');
 await views.getByRole('button',{name:'Read as JSON',exact:true}).press('Enter');
 dialog=page.getByRole('dialog',{name:'Data',exact:true});
 await expect(dialog.locator('.data-reader-body > :first-child')).toHaveText('The supplied text is not valid JSON.');
 await expect(dialog.getByText('Reader limits',{exact:true})).toHaveCount(0);
 await expect(dialog.getByRole('button',{name:'Tree',exact:true})).toHaveCount(0);
 await expect(dialog.getByRole('button',{name:'Original',exact:true})).toHaveAttribute('aria-pressed','true');
 expect(await dialog.locator('.data-original').textContent()).toBe(raw);
 await dialog.getByRole('button',{name:'Copy original',exact:true}).press('Enter');
 expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(raw);
 await page.keyboard.press('Escape');
 await expect(views.getByRole('button',{name:'Read as JSON',exact:true})).toBeFocused();
});

test('JSON that exceeds the tree depth limit puts the reason above the exact original',async({page})=>{
 const sample=JSON.parse(readFileSync(resolve('apps/ui/public/demo/bundle.json'),'utf8'));
 const op=sample.projection.operations.find((item:{kind:string})=>item.kind==='mcp');
 const raw=` ${'{"child":'.repeat(81)}null${'}'.repeat(81)}\n`;
 op.artifactIds=[];
 op.detail={kind:'mcp',server:'records',tool:'arbitrary',input:{},resultPreview:raw};
 await page.route('**/demo/bundle.json',route=>route.fulfill({json:sample}));
 await page.goto(new URL('/?demo&experience=modern&motion=0',server.launchUrl).href);
 await expect(page.locator('.history')).toBeVisible();
 await pointAtHistory(page);
 await page.mouse.wheel(0,-100000);
 const card=page.locator(`article[data-op-id="${op.id}"]`);
 for(const width of [600,1440]){
  await page.setViewportSize({width,height:900});
  await card.scrollIntoViewIfNeeded();
  await card.getByRole('button',{name:'Inspect data',exact:true}).press('Enter');
  const dialog=page.getByRole('dialog',{name:'Data',exact:true});
  const notice=dialog.locator('.data-reader-body > :first-child');
  await expect(notice.getByRole('status')).toHaveText('This JSON is nested too deeply to read as a tree.');
  const rule=notice.getByText('The JSON tree supports up to 80 levels of nesting.',{exact:true});
  await expect(rule).toBeHidden();
  const limits=notice.getByText('Reader limits',{exact:true});
  await limits.press('Enter');
  await expect(rule).toBeVisible();
  await limits.press('Enter');
  await expect(rule).toBeHidden();
  expect(await dialog.locator('.data-original').textContent()).toBe(raw);
  await page.keyboard.press('Escape');
 }
});


test('live result arrival shares readers and replay keeps future content unavailable',async({page})=>{
 const {writeFileSync,appendFileSync}=await import('node:fs');const journal=join(dir,'adaptive-live.jsonl'),base={sessionId:'adaptive-live-fixture',timestamp:'2026-10-27T05:00:00Z',cwd:dir};
 const prompt={...base,type:'user',uuid:'adaptive-prompt',message:{role:'user',content:'Synthetic adaptive result'}};
 const call={...base,type:'assistant',uuid:'adaptive-call',message:{role:'assistant',content:[{type:'tool_use',id:'adaptive-tool',name:'mcp__records__arbitrary',input:{query:'fixture'}}]}};
 writeFileSync(journal,[prompt,call].map(row=>JSON.stringify(row)).join('\n')+'\n');const id=(await app.ingest.importSource('claude-code',journal)).recordingId;
 await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);await expect(page.locator('.history')).toBeVisible();const op=app.projection(id).operations.find(op=>op.kind==='mcp')!,card=page.locator(`article[data-op-id="${op.id}"]`);await expect(card).toBeVisible();await expect(card.getByRole('group',{name:'Result views',exact:true})).toHaveCount(0);
 appendFileSync(journal,JSON.stringify({...base,type:'user',uuid:'adaptive-result',message:{role:'user',content:[{type:'tool_result',tool_use_id:'adaptive-tool',content:mixed()}]}})+'\n');await app.ingest.sync(id);
 const views=card.getByRole('group',{name:'Result views',exact:true});await expect(views).toBeVisible();await expect(views.locator('select[aria-label="Content"]')).toHaveValue('/structuredContent');await card.getByRole('button',{name:/^(Open larger|Inspect data)$/}).click();const dialog=page.getByRole('dialog',{name:'Data',exact:true});await expect(dialog).toContainText('9007199254740993');
 appendFileSync(journal,JSON.stringify({...base,type:'assistant',uuid:'adaptive-prose',message:{role:'assistant',content:[{type:'text',text:'Another response'}]}})+'\n');await app.ingest.sync(id);await expect(dialog).toBeVisible();await expect(dialog).toContainText('9007199254740993');await page.keyboard.press('Escape');
 await page.evaluate(()=>localStorage.setItem('drishya-dev-tools','1'));await page.getByLabel('More workspace options',{exact:true}).click();await page.getByRole('button',{name:'Replay this session',exact:true}).click();const controls=page.getByRole('contentinfo',{name:'Replay controls'});await controls.getByRole('button',{name:'Pause',exact:true}).click();const slider=controls.getByRole('slider',{name:'Timeline'});await slider.press('Home');await expect(card.getByRole('group',{name:'Result views',exact:true})).toHaveCount(0);await slider.press('End');await expect(card.getByRole('button',{name:/^(Open larger|Inspect data)$/})).toBeVisible();await card.getByRole('button',{name:/^(Open larger|Inspect data)$/}).click();await expect(page.getByRole('dialog',{name:'Data',exact:true})).toContainText('9007199254740993');
});

test('tiny plain output keeps format chrome absent until there is substantive reading material',async({page})=>{
 const sample=JSON.parse(readFileSync(resolve('apps/ui/public/demo/bundle.json'),'utf8')),op=sample.projection.operations.find((item:{kind:string})=>item.kind==='mcp');op.artifactIds=[];op.detail={kind:'mcp',server:'unknown',tool:'unknown',input:{},resultPreview:'ok'};await page.route('**/demo/bundle.json',route=>route.fulfill({json:sample}));await page.goto(new URL('/?demo&experience=modern&motion=0',server.launchUrl).href);await expect(page.locator('.history')).toBeVisible();await pointAtHistory(page);await page.mouse.wheel(0,-100000);const card=page.locator(`article[data-op-id="${op.id}"]`);await card.scrollIntoViewIfNeeded();const views=card.getByRole('group',{name:'Result views',exact:true});await expect(views.getByRole('button')).toHaveCount(0);await expect(views.locator('summary')).toBeHidden();await expect(card.getByRole('button',{name:'Inspect argument data',exact:true})).toHaveCount(0);
});
