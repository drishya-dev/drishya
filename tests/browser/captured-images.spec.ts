import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,join,sep} from 'node:path';
import {crc32,deflateSync} from 'node:zlib';
import {test,expect} from '@playwright/test';
import {App} from '../../apps/daemon/src/app.ts';
import {startServer,type RunningServer} from './browser-server.ts';
let dir:string,app:App,server:RunningServer;
test.beforeAll(async()=>{dir=mkdtempSync(join(tmpdir(),'drishya-images-'));app=new App(join(dir,'data'));server=await startServer({app,port:0});});
test.afterAll(async()=>{await server?.close();await app?.close();if(dir){if(!resolve(dir).startsWith(resolve(tmpdir())+sep))throw new Error('Unsafe temporary path');rmSync(dir,{recursive:true,force:true});}});

// A real 2×1 PNG (one red, one blue pixel).
const PNG='iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAEElEQVR4nGP4z8DA8B9IAAAc+gT8Xdw8fQAAAABJRU5ErkJggg==';

test('an image the agent read shows as a lazy thumbnail and opens whole; a refused one says why',async({page})=>{
 const session='images',base={timestamp:'2026-10-21T00:00:00Z',cwd:dir,sessionId:session},source=join(dir,session+'.jsonl');
 const image=(data:string)=>({type:'image',source:{type:'base64',media_type:'image/png',data}});
 const rows=[
  {...base,type:'user',uuid:'p',message:{role:'user',content:[image(PNG),{type:'text',text:'Look at the diagram'}]}},
  {...base,type:'assistant',uuid:'a1',message:{id:'m1',role:'assistant',content:[{type:'tool_use',id:'read1',name:'Read',input:{file_path:join(dir,'diagram.png')}},{type:'tool_use',id:'read2',name:'Read',input:{file_path:join(dir,'notes.png')}}]}},
  {...base,type:'user',uuid:'r1',toolUseResult:{type:'image',file:{base64:PNG,type:'image/png',originalSize:75,dimensions:{originalWidth:2,originalHeight:1,displayWidth:2,displayHeight:1}}},message:{role:'user',content:[{type:'tool_result',tool_use_id:'read1',content:[image(PNG)]}]}},
  {...base,type:'user',uuid:'r2',message:{role:'user',content:[{type:'tool_result',tool_use_id:'read2',content:[image(Buffer.from('plain text pretending to be a picture').toString('base64'))]}]}},
 ];
 writeFileSync(source,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');const id=(await app.ingest.importSource('claude-code',source)).recordingId;
 await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);
 // The image pasted into the prompt sits under the prompt text.
 await expect(page.locator('.turn .turn-images .op-image')).toHaveCount(1);
 if(process.env.IMG_SHOT)await page.locator('.turn').first().screenshot({path:resolve('.local/turn-image.png')});
 const card=page.locator('article.op').filter({hasText:'diagram.png'}).first();
 const thumb=card.locator('.op-image');await expect(thumb).toHaveCount(1);
 const img=thumb.locator('img');await expect(img).toHaveAttribute('loading','lazy');
 await expect.poll(()=>img.evaluate((el:HTMLImageElement)=>el.naturalWidth)).toBe(2);
 const box=(await thumb.boundingBox())!;expect(box.height).toBeGreaterThan(40);expect(box.width).toBeGreaterThan(box.height);
 await expect(page.locator('article.op').filter({hasText:'notes.png'}).first().locator('.op-image-missing')).toContainText('not a recognised image type');
 if(process.env.IMG_SHOT)await card.screenshot({path:resolve('.local/image-card.png')});
 await thumb.click();
 const reader=page.locator('dialog.image-reader');await expect(reader).toBeVisible();await expect(reader).toContainText('2×1');
 await page.keyboard.press('Escape');await expect(reader).toHaveCount(0);
 // Served with the type the bytes carry, cacheable, never sniffed by the browser.
 const response=await page.request.get(await img.evaluate((el:HTMLImageElement)=>el.src));
 expect(response.headers()['content-type']).toBe('image/png');expect(response.headers()['x-content-type-options']).toBe('nosniff');
});

// A plain grey PNG of a given size.
function png(width:number,height:number){
 const chunk=(type:string,data:Buffer)=>{const body=Buffer.concat([Buffer.from(type),data]),out=Buffer.alloc(body.length+8);out.writeUInt32BE(data.length);body.copy(out,4);out.writeUInt32BE(crc32(body),body.length+4);return out;};
 const head=Buffer.alloc(13);head.writeUInt32BE(width,0);head.writeUInt32BE(height,4);head[8]=8;
 return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',head),chunk('IDAT',deflateSync(Buffer.alloc((width+1)*height,128))),chunk('IEND',Buffer.alloc(0))]).toString('base64');
}

for(const width of [600,1440])test(`a screenshot card shows the whole picture with no empty frame around it at ${width}`,async({page})=>{
 await page.setViewportSize({width,height:900});
 const session=`shots-${width}`,base={timestamp:'2026-10-21T00:00:00Z',cwd:dir,sessionId:session},source=join(dir,session+'.jsonl'),shots={wide:[1280,800],tall:[400,800]} as const;
 const rows=[{...base,type:'user',uuid:'p',message:{role:'user',content:'Check the page'}},...Object.entries(shots).flatMap(([name,[w,h]])=>[
  {...base,type:'assistant',uuid:`a-${name}`,message:{id:`m-${name}`,role:'assistant',content:[{type:'tool_use',id:name,name:`mcp__pages__${name}_screenshot`,input:{file:`${name}.png`}}]}},
  {...base,type:'user',uuid:`r-${name}`,message:{role:'user',content:[{type:'tool_result',tool_use_id:name,content:[{type:'text',text:'Screenshot taken'},{type:'image',source:{type:'base64',media_type:'image/png',data:png(w,h)}}]}]}},
 ])];
 writeFileSync(source,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');const id=(await app.ingest.importSource('claude-code',source)).recordingId;
 await page.goto(server.launchUrl);await expect(page.locator('.home')).toBeVisible();await page.goto(`${server.url}/?experience=modern&motion=0#/r/${id}`);
 for(const [name,[w,h]] of Object.entries(shots)){
  const card=page.locator('article.op').filter({hasText:`${name}_screenshot`}).first();await card.scrollIntoViewIfNeeded();
  await expect.poll(()=>card.locator('.op-image img').evaluate((el:HTMLImageElement)=>el.naturalWidth)).toBe(w);
  const fits=()=>expect.poll(()=>card.evaluate((el,ratio)=>{
   const frame=el.querySelector('.op-image')!,body=el.querySelector('.op-body')!.getBoundingClientRect(),box=frame.getBoundingClientRect();
   return {shape:Math.abs(frame.clientWidth/frame.clientHeight/ratio-1)<.02,whole:box.bottom<=body.bottom&&box.top>=body.top,large:box.height>100};
  },w/h)).toEqual({shape:true,whole:true,large:true});
  await fits();
  // Hover reading, which narrow windows leave off, enlarges the card; the picture still fits it.
  if(width===1440){await page.mouse.move(5,5);await card.locator('.op-head').first().hover();await expect(card).toHaveAttribute('data-hover-reading','focused');await fits();if(process.env.IMG_SHOT)await page.screenshot({path:resolve(`.local/hover-${name}.png`)});await page.keyboard.press('Escape');}
 }
});
