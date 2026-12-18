import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {expect,test,type Locator,type Page} from '@playwright/test';
import {App} from '../../apps/daemon/src/app.ts';
import {startServer,type RunningServer} from './browser-server.ts';

// #631: a coloured line keeps its colour for the whole sideways scroll. Rows were as wide as the visible area, so the
// wash ended there while the text ran on. Every row is now as wide as the widest line, in the shared row styles.
const git=(root:string,...args:string[])=>execFileSync('git',args,{cwd:root,windowsHide:true,encoding:'utf8',stdio:['pipe','pipe','pipe']}).trim();
const long=(tag:string)=>`export const ${tag} = '${Array.from({length:40},(_,i)=>`${tag}${i}`).join(' ')}'; // end`;
const REPLY=['Here is the change:','','```diff','@@ -1,2 +1,3 @@',' export const first = 1;',"-export const short = 'old';",`+${long('added')}`,'+export const tail = 3;','```'].join('\n');

let dir:string,app:App,server:RunningServer,id:string;
test.beforeAll(async()=>{
  dir=mkdtempSync(join(tmpdir(),'drishya-line-colour-'));const root=join(dir,'repo');mkdirSync(root);
  git(root,'init','-b','main');git(root,'config','user.name','Synthetic');git(root,'config','user.email','synthetic@example.invalid');git(root,'config','core.autocrlf','false');
  writeFileSync(join(root,'long.ts'),`export const first = 1;\n${long('removed')}\n`);git(root,'add','.');git(root,'commit','-m','Base');
  git(root,'switch','-c','topic');writeFileSync(join(root,'long.ts'),`export const first = 1;\n${long('added')}\nexport const tail = 3;\n`);git(root,'add','.');git(root,'commit','-m','Long lines');
  const base={cwd:root,sessionId:'c0ffee00-0000-4000-8000-000000000631',version:'2.1.0',userType:'external',entrypoint:'cli',isSidechain:false,gitBranch:'topic'};
  let n=0,parent:string|null=null;const rows:string[]=[];
  const push=(type:'user'|'assistant',message:object)=>{const uuid=`00000000-0000-4000-8000-${String(++n).padStart(12,'0')}`;rows.push(JSON.stringify({...base,parentUuid:parent,type,message,uuid,timestamp:`2026-12-17T10:00:${String(n).padStart(2,'0')}.000Z`}));parent=uuid;};
  push('user',{role:'user',content:'Lengthen the line.'});
  push('assistant',{id:'msg_edit',type:'message',role:'assistant',model:'claude-opus-5',content:[{type:'tool_use',id:'toolu_edit',name:'Edit',input:{file_path:join(root,'long.ts'),old_string:long('removed'),new_string:long('added')}}],stop_reason:'tool_use'});
  push('user',{role:'user',content:[{type:'tool_result',tool_use_id:'toolu_edit',content:'The file has been edited.',is_error:false}]});
  push('assistant',{id:'msg_reply',type:'message',role:'assistant',model:'claude-opus-5',content:[{type:'text',text:REPLY}],stop_reason:'end_turn'});
  const journal=join(dir,'session.jsonl');writeFileSync(journal,rows.join('\n')+'\n');
  app=new App(join(dir,'store'));id=(await app.ingest.importSource('claude-code',journal)).recordingId;server=await startServer({app,port:0,token:'synthetic-line-colour'});
});
test.afterAll(async()=>{await server?.close();await app?.close();if(dir){if(!resolve(dir).startsWith(resolve(tmpdir())+sep))throw new Error('Unsafe scratch directory');rmSync(dir,{recursive:true,force:true});}});

async function open(page:Page,width:number){
  await page.setViewportSize({width,height:900});await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();
  await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);
  await expect(page.locator('.history')).toBeVisible();
}

/** Scrolls the block to its far right, then reports how far each coloured row falls short of the last character. */
const shortfall=(scroller:Locator,colored:string)=>scroller.evaluate((el,selector)=>{
  el.scrollLeft=el.scrollWidth;
  let end=0;const walk=document.createTreeWalker(el,NodeFilter.SHOW_TEXT),range=document.createRange();
  for(let node=walk.nextNode();node;node=walk.nextNode()){range.selectNodeContents(node);for(const box of range.getClientRects())end=Math.max(end,box.right);}
  return {scrolled:el.scrollLeft,rows:[...el.querySelectorAll(selector)].map(row=>Math.max(0,Math.round(end-row.getBoundingClientRect().right)))};
},colored);

for(const width of [1440,600]){
  test(`added and removed lines stay coloured across the sideways scroll at ${width}px`,async({page})=>{
    await open(page,width);
    // The conversation's own fenced diff block.
    const fenced=page.locator('pre.md-code-diff').first();await fenced.scrollIntoViewIfNeeded();
    await fenced.locator('..').getByRole('button',{name:'Wrap'}).waitFor();
    if(await fenced.evaluate(el=>el.classList.contains('code-wrap')))await fenced.locator('..').getByRole('button',{name:'Wrap'}).click();
    const prose=await shortfall(fenced,'.fenced-diff-add, .fenced-diff-del');
    expect(prose.scrolled,'the block really scrolls sideways').toBeGreaterThan(200);
    expect(prose.rows).toEqual([0,0,0]);

    // Changes: the shared patch reader, which every diff surface mounts.
    await page.locator('.modern-session-header').getByRole('button',{name:'Changes',exact:true}).click();
    const compare=page.getByRole('region',{name:'Changes',exact:true});await expect(compare).toBeVisible();
    const approve=compare.getByRole('button',{name:'Approve read-only Git',exact:true});
    await expect(approve.or(compare.locator('.compare-body'))).toBeVisible();if(await approve.isVisible())await approve.click();
    const patch=compare.locator('.diff-scroll').first();await expect(patch.locator('.ln.add').first()).toBeVisible();
    const unified=await shortfall(patch,'.ln.add, .ln.del');
    expect(unified.scrolled,'the patch really scrolls sideways').toBeGreaterThan(200);
    expect(unified.rows).toEqual([0,0,0]);

    // Wrapping is untouched: with it on nothing scrolls sideways.
    await compare.getByRole('button',{name:'Wrap lines'}).first().click();
    await expect.poll(()=>patch.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  });
}
