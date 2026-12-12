import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {test,expect} from '@playwright/test';
import {App} from '../../apps/daemon/src/app.ts';
import {startServer,type RunningServer} from './browser-server.ts';
let dir:string,id:string,root:string,app:App,server:RunningServer;
test.beforeAll(async()=>{
 dir=mkdtempSync(join(tmpdir(),'drishya-file-roles-'));root=join(dir,'repo');mkdirSync(root);writeFileSync(join(root,'README.md'),'# Current document\n\nRead beside the agent.');writeFileSync(join(root,'other.txt'),'Current second file\n');
 const base={timestamp:'2026-10-26T00:00:00Z',sessionId:'file-roles',cwd:root},journal=join(dir,'session.jsonl');writeFileSync(journal,[{...base,type:'user',uuid:'u',message:{role:'user',content:'Inspect README.md'}},{...base,type:'assistant',uuid:'a',message:{id:'m',role:'assistant',content:[{type:'tool_use',id:'read',name:'Read',input:{file_path:join(root,'README.md')}}]}},{...base,type:'user',uuid:'r',message:{role:'user',content:[{type:'tool_result',tool_use_id:'read',content:'Older document.'}]}}].map(x=>JSON.stringify(x)).join('\n')+'\n');app=new App(join(dir,'data'));id=(await app.ingest.importSource('claude-code',journal)).recordingId;server=await startServer({app,port:0});
});
test.afterAll(async()=>{await server?.close();await app?.close();if(!resolve(dir).startsWith(resolve(tmpdir())+sep))throw Error('Unsafe temporary path');rmSync(dir,{recursive:true,force:true});});

for (const width of [600, 1440]) test(`Escape from agent file history restores a file focus target at ${width}px`, async ({ page }) => {
 await page.setViewportSize({ width, height: 900 });
 await page.route('**/v1/working-locations', route => route.request().method() === 'GET' ? route.fulfill({ json: { version: 1, sessions: [] } }) : route.continue());
 await page.goto(server.launchUrl);
 await expect(page.locator('.home')).toBeVisible();
 await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);
 const desk = page.getByRole('region', { name: 'Developer workspace' });
 await page.getByRole('button', { name: 'Open developer workspace' }).click();
 const approve = desk.getByRole('button', { name: 'Approve workspace reading' });
 await expect(approve.or(desk.getByRole('tablist'))).toBeVisible();
 if (await approve.isVisible()) await approve.click();
 await expect(desk.getByRole('tablist')).toBeVisible();
 await desk.getByRole('button', { name: 'Back to agent' }).click();

 const files = page.getByRole('button', { name: 'Show files', exact: true });
 if (await files.getAttribute('aria-pressed') !== 'true') await files.click();
 const row = page.locator('[data-spine-path="README.md"]');
 await row.press('Enter');
 const reader = page.locator('.file-peek-reader');
 await expect(reader.getByRole('tabpanel')).toContainText('Read beside the agent.');
 if (width === 600) {
  if (await files.getAttribute('aria-pressed') === 'true') await files.press('Enter');
  await reader.locator('summary[aria-label="Reading options"]').press('Enter');
 }
 await reader.getByRole('button', { name: 'Agent work on this file' }).press('Enter');
 const captured = page.getByRole('dialog', { name: 'Work on README.md' });
 await expect(captured).toBeVisible();
 await expect(reader).toHaveCount(0);
 await page.keyboard.press('Escape');
 await expect(captured).toHaveCount(0);
 await expect(width === 600 ? files : row).toBeFocused();
});

for(const width of [1440,390])test(`Files → beside-agent reader → Workspace → return preserves the same current file at ${width}px`,async({page})=>{
 await page.setViewportSize({width,height:900});await page.route('**/v1/working-locations',route=>route.request().method()==='GET'?route.fulfill({json:{version:1,sessions:[]}}):route.continue());await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);
 const workspace=page.getByRole('button',{name:'Open developer workspace',exact:true}),desk=page.getByRole('region',{name:'Developer workspace',exact:true}),reader=page.locator('.file-peek-reader');await workspace.click();const approve=desk.getByRole('button',{name:'Approve workspace reading',exact:true});await expect(approve.or(desk.getByRole('tablist'))).toBeVisible();if(await approve.isVisible())await approve.click();await expect(desk.getByRole('tablist')).toBeVisible();await desk.getByRole('button',{name:'Back to agent',exact:true}).click();await expect(reader).toHaveCount(0);
 const files=page.getByRole('button',{name:'Show files',exact:true});if(await files.getAttribute('aria-pressed')!=='true')await files.click();const row=page.locator('[data-spine-path="README.md"]');await row.click();await expect(reader).toBeVisible();await expect(reader.getByRole('tabpanel')).toContainText('Read beside the agent.');
 if(width<821)await reader.getByLabel('Reading options',{exact:true}).press('Enter');await reader.getByRole('button',{name:'Open in Workspace',exact:true}).press('Enter');await expect(desk).toBeVisible();await expect(reader).toHaveCount(0);await expect(desk.getByRole('region',{name:'Workspace file README.md',exact:true})).toContainText('Read beside the agent.');await desk.getByRole('button',{name:'Back to agent',exact:true}).click();
 await expect(reader).toBeVisible();await expect(reader.getByRole('tab',{name:'README.md',exact:true})).toHaveAttribute('aria-selected','true');await expect(reader.getByRole('tabpanel')).toContainText('Read beside the agent.');await expect(workspace).toHaveAttribute('aria-pressed','false');
 await expect(files).toHaveAttribute('title',/current files/);await expect(page.getByRole('button',{name:'Explore repository map',exact:true})).toHaveAttribute('title',/map/);await expect(workspace).toHaveAttribute('title',/local drafts/);
 const repository=page.getByRole('button',{name:'Explore repository map',exact:true});await repository.press('Enter');await expect(repository).toHaveAttribute('aria-pressed','true');await files.press('Enter');await expect(repository).toHaveAttribute('aria-pressed','false');await expect(reader).toBeVisible();await page.screenshot({path:resolve(`.local/files3-route-${width}.png`)});
 if(width<821)await reader.getByLabel('Reading options',{exact:true}).press('Enter');await reader.getByRole('button',{name:'Agent work on this file',exact:true}).press('Enter');const captured=page.getByRole('dialog',{name:'Work on README.md',exact:true});await expect(captured).toBeVisible();await expect(captured).toContainText('Older document.');if(!await captured.getByRole('button',{name:'Read file on disk',exact:true}).isVisible())await captured.getByLabel('File actions',{exact:true}).click();await captured.getByRole('button',{name:'Read file on disk',exact:true}).press('Enter');await expect(captured).toHaveCount(0);await expect(reader.getByRole('tabpanel')).toContainText('Read beside the agent.');
 await reader.getByRole('button',{name:'Close README.md',exact:true}).click();await expect(reader).toHaveCount(0);await workspace.click();await desk.getByRole('button',{name:'Back to agent',exact:true}).click();await expect(reader).toHaveCount(0);expect(readFileSync(join(root,'README.md'),'utf8')).toBe('# Current document\n\nRead beside the agent.');
});
