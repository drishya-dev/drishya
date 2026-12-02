import {mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve, sep} from 'node:path';
import {test, expect, type Page} from '@playwright/test';
import {App} from '../../apps/daemon/src/app.ts';
import {startServer, type RunningServer} from './browser-server.ts';

let dir:string, home:string, app:App, server:RunningServer;
let roots:string[], ids:string[], journals:string[], counts:number[];
const scratchRoot=realpathSync.native(tmpdir());
test.beforeEach(async({page})=>{
  dir=mkdtempSync(join(scratchRoot,'drishya-checkout-settings-'));home=join(dir,'data');
  roots=['first','second'].map(name=>join(dir,name,'project'));
  for(const root of roots){mkdirSync(root,{recursive:true});writeFileSync(join(root,'file.ts'),'export const local = true;\n');}
  journals=roots.map((root,index)=>{
    const path=join(dir,`session-${index}.jsonl`);
    writeFileSync(path,JSON.stringify({type:'user',uuid:`user-${index}`,sessionId:`checkout-settings-${index}`,cwd:root,message:{role:'user',content:`Synthetic checkout ${index}`}})+'\n');
    return path;
  });
  app=new App(home);ids=[];
  for(const journal of journals)ids.push((await app.ingest.importSource('claude-code',journal)).recordingId);
  counts=ids.map(id=>app.store.countObservations(id));
  server=await startServer({app,port:0,watchRoots:[]});
  await page.route('**/v1/sources',route=>route.fulfill({json:{sources:[],errors:[]}}));
  await signIn(page);
  for(const id of ids){const result=await page.request.post(`${server.url}/v1/recordings/${id}/workspace/approve`,{data:{remember:true}});expect(result.ok()).toBe(true);}
});
test.afterEach(async()=>{
  await server?.close();await app?.close();
  if(dir){if(!resolve(dir).startsWith(resolve(scratchRoot)+sep))throw Error('Scratch path escaped');rmSync(dir,{recursive:true,force:true});}
});
async function signIn(page:Page){await page.goto(`${server.url}/?experience=modern#token=${server.token}`);await expect(page.getByRole('button',{name:'Workspace settings',exact:true})).toBeVisible();}
async function privacy(page:Page){await page.getByRole('button',{name:'Workspace settings',exact:true}).click();await page.getByRole('tab',{name:'Privacy',exact:true}).click();return page.locator('.checkout-access-settings');}
for(const width of [600,1440])test(`keyboard revoke targets the exact checkout and survives restart at ${width}px`,async({page})=>{
  await page.setViewportSize({width,height:900});
  const original=journals.map(path=>readFileSync(path));
  const panel=await privacy(page);
  await expect(panel.getByRole('heading',{name:'Remembered checkout access'})).toBeVisible();
  await expect(panel.getByRole('listitem')).toHaveCount(2);
  for(const root of roots)await expect(panel).toContainText(root);
  const row=panel.getByRole('listitem').filter({hasText:roots[0]!});
  await row.getByRole('button').focus();await page.keyboard.press('Enter');
  await expect(panel.getByRole('listitem')).toHaveCount(1);
  await expect(panel).toContainText(roots[1]!);
  await expect(panel.getByRole('button',{name:'Refresh checkout access',exact:true})).toBeFocused();
  const revoked=await page.request.get(`${server.url}/v1/recordings/${ids[0]}/workspace/file?path=file.ts`);
  expect(revoked.status()).toBe(403);
  const retained=await page.request.get(`${server.url}/v1/recordings/${ids[1]}/workspace/file?path=file.ts`);
  expect(retained.status()).toBe(200);
  expect(ids.map(id=>app.store.countObservations(id))).toEqual(counts);
  await server.close();await app.close();app=new App(home);server=await startServer({app,port:0,watchRoots:[]});
  await signIn(page);const restored=await privacy(page);
  await expect(restored.getByRole('listitem')).toHaveCount(1);await expect(restored).toContainText(roots[1]!);
  const status=await page.request.get(`${server.url}/v1/recordings/${ids[0]}/workspace`);expect((await status.json()).approved).toBe(false);
  const other=await page.request.get(`${server.url}/v1/recordings/${ids[1]}/workspace`);expect((await other.json()).approved).toBe(true);
  expect(ids.map(id=>app.store.countObservations(id))).toEqual(counts);
  expect(journals.map(path=>readFileSync(path))).toEqual(original);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('loading and failed revoke retain the exact grant and allow retry',async({page})=>{
  let release!:()=>void;const waiting=new Promise<void>(r=>{release=r;});
  await page.route('**/v1/checkout-grants',async route=>{await waiting;await route.continue();});
  try{
    const panel=await privacy(page);await expect(panel).toContainText('Loading remembered checkout');release();
    await expect(panel.getByRole('listitem')).toHaveCount(2);
    let fail=true;
    await page.route('**/v1/checkout-grants/*',route=>fail?route.fulfill({status:500,json:{error:'Synthetic revoke failure'}}):route.continue());
    const row=panel.getByRole('listitem').filter({hasText:roots[0]!});await row.getByRole('button').click();
    await expect(panel.getByRole('alert')).toContainText('Synthetic revoke failure');await expect(panel.getByRole('listitem')).toHaveCount(2);
    fail=false;await row.getByRole('button').click();await expect(panel.getByRole('listitem')).toHaveCount(1);
  }finally{release();}
});

test('pending revoke stays disabled and empty state follows the last grant',async({page})=>{
  const panel=await privacy(page);await expect(panel.getByRole('listitem')).toHaveCount(2);
  let release!:()=>void;const waiting=new Promise<void>(r=>{release=r;});let deletes=0;
  await page.route('**/v1/checkout-grants/*',async route=>{deletes++;await waiting;await route.continue();});
  try{
    const row=panel.getByRole('listitem').filter({hasText:roots[0]!});await row.getByRole('button').click();
    await expect(row.getByRole('button')).toBeDisabled();await expect(panel.getByRole('button',{name:'Refresh checkout access',exact:true})).toBeDisabled();
    expect(deletes).toBe(1);release();await expect(panel.getByRole('listitem')).toHaveCount(1);
    await panel.getByRole('listitem').getByRole('button').click();await expect(panel.getByRole('listitem')).toHaveCount(0);
    await expect(panel).toContainText('No remembered checkout access');await expect(panel.getByRole('button',{name:'Refresh checkout access',exact:true})).toBeFocused();
  }finally{release();}
});

test('a failed list is explicit and refresh retries without changing grants',async({page})=>{
  let fail=true;
  await page.route('**/v1/checkout-grants',route=>fail?route.fulfill({status:500,json:{error:'Synthetic grant list failure'}}):route.continue());
  const panel=await privacy(page);await expect(panel.getByRole('alert')).toContainText('Synthetic grant list failure');
  fail=false;await panel.getByRole('button',{name:'Refresh checkout access',exact:true}).click();
  await expect(panel.getByRole('listitem')).toHaveCount(2);await expect(panel.getByRole('alert')).toHaveCount(0);
});

test('refresh shows a legitimately re-approved grant with the same identity',async({page})=>{
  const panel=await privacy(page);await expect(panel.getByRole('listitem')).toHaveCount(2);
  await panel.getByRole('listitem').filter({hasText:roots[0]!}).getByRole('button').click();
  await expect(panel.getByRole('listitem')).toHaveCount(1);
  const reapproved=await page.request.post(`${server.url}/v1/recordings/${ids[0]}/workspace/approve`,{data:{remember:true}});expect(reapproved.ok()).toBe(true);
  await panel.getByRole('button',{name:'Refresh checkout access',exact:true}).click();await expect(panel.getByRole('listitem')).toHaveCount(2);
});

test('offline sample never reads or revokes daemon grants',async({page})=>{
  let requests=0;await page.route('**/v1/checkout-grants**',route=>{requests++;return route.abort();});
  await page.goto(`${server.url}/?demo&experience=modern`);const panel=await privacy(page);
  await expect(panel).toContainText('local Drishya daemon');await expect(panel.getByRole('listitem')).toHaveCount(0);
  expect(requests).toBe(0);
});

test('revoking the open checkout refreshes its read permission and keeps captured history',async({page})=>{
  await page.goto(`${server.url}/?experience=modern#/r/${ids[0]}`);
  await expect(page.locator('.modern-session-header')).toBeVisible();
  await page.getByRole('region',{name:'Harness prompt'}).getByRole('button',{name:'Expand prompt',exact:true}).click();
  const rail=page.locator('.folder-explorer');
  await expect(rail.getByRole('button',{name:'Enable workspace reading',exact:false})).toHaveCount(0);
  const panel=await privacy(page);await expect(panel.getByRole('listitem')).toHaveCount(2);
  await panel.getByRole('listitem').filter({hasText:roots[0]!}).getByRole('button').click();
  await expect(panel.getByRole('listitem')).toHaveCount(1);
  await page.getByRole('button',{name:'Close Workspace settings',exact:true}).click();
  await expect(rail.getByRole('button',{name:'Enable workspace reading',exact:false})).toBeVisible();
  expect(ids.map(id=>app.store.countObservations(id))).toEqual(counts);
});

test('a revoke completed after Settings closes invalidates a held approved status',async({page})=>{
  await page.goto(`${server.url}/?experience=modern#/r/${ids[0]}`);
  await expect(page.locator('.modern-session-header')).toBeVisible();
  await page.getByRole('region',{name:'Harness prompt'}).getByRole('button',{name:'Expand prompt',exact:true}).click();
  const rail=page.locator('.folder-explorer');
  let releaseStatus!:()=>void,releaseDelete!:()=>void,heldStatus!:()=>void;
  const oldStatus=new Promise<void>(r=>{releaseStatus=r;}),deleting=new Promise<void>(r=>{releaseDelete=r;}),statusStarted=new Promise<void>(r=>{heldStatus=r;});
  let intercepted=false;
  await page.route(`**/v1/recordings/${ids[0]}/workspace`,async route=>{
    if(intercepted||route.request().method()!=='GET')return route.continue();
    intercepted=true;const response=await route.fetch();heldStatus();await oldStatus;await route.fulfill({response});
  });
  await page.route('**/v1/checkout-grants/*',async route=>{await deleting;await route.continue();});
  try{
    await statusStarted;
    const panel=await privacy(page);await expect(panel.getByRole('listitem')).toHaveCount(2);
    await panel.getByRole('listitem').filter({hasText:roots[0]!}).getByRole('button').click();
    await page.getByRole('button',{name:'Close Workspace settings',exact:true}).click();
    await expect(page.getByRole('dialog',{name:'Workspace settings'})).toHaveCount(0);releaseDelete();
    // The polling request is deliberately still held: successful revocation
    // must independently invalidate access even though Settings unmounted.
    await expect(rail.getByRole('button',{name:'Enable workspace reading',exact:false})).toBeVisible();
    releaseStatus();
    const permission=await page.request.get(`${server.url}/v1/recordings/${ids[0]}/workspace`);expect((await permission.json()).approved).toBe(false);
    await expect(rail.getByRole('button',{name:'Enable workspace reading',exact:false})).toBeVisible();
    expect(ids.map(id=>app.store.countObservations(id))).toEqual(counts);
  }finally{releaseStatus();releaseDelete();}
});
