import {Worker} from 'node:worker_threads';
import {opendir} from 'node:fs/promises';
import {join} from 'node:path';
import type {DiscoveredSource} from '@drishya/contracts';
import type {Adapter} from '../../../packages/capture-core/src/index.ts';
import {claudeAdapter,claudeHome} from '../../../packages/adapter-claude/src/index.ts';
import {codexAdapter,codexHome} from '../../../packages/adapter-codex/src/index.ts';
import {sanitize} from '@drishya/privacy';
import {errorFields,reportDiagnostic} from '@drishya/contracts';

export interface DiscoveryResult {
  id:string;
  sources?:DiscoveredSource[];
  error?:{code?:string;message:string};
}
interface Pending {resolve:(sources:DiscoveredSource[])=>void;reject:(error:Error)=>void}
const stock=new Map([[claudeAdapter,claudeAdapter.discover],[codexAdapter,codexAdapter.discover]]);

/** Journal parsing has a short lifetime. Releasing its isolate keeps discovery's
 * temporary strings/heap capacity out of capture and later checkpoint writes.
 * Stateful Antigravity inspection and caller-supplied adapters keep their owner. */
export class DiscoveryService {
  readonly adapters:Adapter[];
  private active=new Map<string,Promise<DiscoveredSource[]>>();
  private queued=new Map<string,Pending>();
  private running:Promise<void>|undefined;
  private closed=false;
  /** What each journal said when it was last read. Home looks every few seconds, and hardly any of hundreds of journals has changed. */
  private readonly read=new Map<string,DiscoveredSource[]>();

  constructor(adapters:Adapter[]){
    this.adapters=adapters.map(adapter=>stock.get(adapter)===adapter.discover
      ? {...adapter,discover:()=>this.discover(adapter.descriptor.id)}
      : adapter);
  }

  private discover(id:string):Promise<DiscoveredSource[]>{
    if(this.closed)return Promise.reject(Error('Discovery service is closed'));
    const current=this.active.get(id);
    if(current)return current;
    const promise=new Promise<DiscoveredSource[]>((resolve,reject)=>{this.queued.set(id,{resolve,reject});});
    this.active.set(id,promise);
    const clear=()=>{if(this.active.get(id)===promise)this.active.delete(id);};
    void promise.then(clear,clear);
    if(this.queued.size===1)queueMicrotask(()=>this.flush());
    return promise;
  }

  private flush():void{
    if(!this.queued.size || this.running)return;
    const batch=this.queued;this.queued=new Map();
    const job=this.run([...batch.keys()]).then(results=>{
      for(const [id,pending] of batch){
        const result=results.find(result=>result.id===id);
        if(result?.error)pending.reject(Object.assign(Error(result.error.message),{code:result.error.code}));
        else if(result?.sources)pending.resolve(result.sources);
        else pending.reject(Error('Discovery worker returned no result'));
      }
    },error=>{for(const pending of batch.values())pending.reject(error);});
    this.running=job;
    // #603: settle, then start the next batch; a failure there is logged, never left as an unhandled rejection.
    void job.then(()=>{this.running=undefined;this.flush();}).catch((error:unknown)=>{this.running=undefined;reportDiagnostic('task-failed',{task:'discovery',...errorFields(error)});});
  }

  private async run(ids:string[]):Promise<DiscoveryResult[]>{
    const empty:DiscoveryResult[]=[],admitted:string[]=[];
    for(const id of ids){
      const root=id==='claude-code'?join(claudeHome(),'projects'):join(codexHome(),'sessions');
      let missing=false;
      try{
        const directory=await opendir(root);
        try{missing=await directory.read()===null;}finally{await directory.close();}
      }catch(error){missing=(error as NodeJS.ErrnoException).code==='ENOENT';}
      // No journal can be parsed in an absent/empty directory. Recheck on every
      // request so a newly recorded session is discovered without a restart.
      // Other errors still go through the adapter's normal diagnostic boundary.
      if(missing)empty.push({id,sources:[]});else admitted.push(id);
    }
    if(!admitted.length)return empty;
    const extension=import.meta.url.endsWith('.mjs')?'mjs':'ts';
    const worker=new Worker(new URL(`./discovery-worker.${extension}`,import.meta.url),{workerData:{ids:admitted,known:Object.fromEntries(admitted.map(id=>[id,this.read.get(id)??[]]))}});
    try{
      const results=await new Promise<DiscoveryResult[]>((resolve,reject)=>{
        // Only an end before the answer is a failure worth logging; terminate() below ends every worker.
        let answered=false;
        worker.once('message',value=>{answered=true;resolve(value);});
        worker.once('error',error=>{if(answered)return;answered=true;reportDiagnostic('worker-exit',{worker:'discovery',...errorFields(error)});reject(Error(sanitize(error.message).value));});
        worker.once('exit',code=>{if(answered)return;answered=true;reportDiagnostic('worker-exit',{worker:'discovery',code});reject(Error(`Discovery worker exited before returning sources (${code})`));});
      });
      // Callers add to what they receive, so they get copies.
      for(const result of results)if(result.sources){this.read.set(result.id,result.sources);result.sources=structuredClone(result.sources);}
      return [...empty,...results];
    }finally{
      // Resolve callers only after the worker's heap and read handles are gone.
      await worker.terminate();
    }
  }

  async close():Promise<void>{
    this.closed=true;
    this.flush();
    while(this.running)await this.running;
  }
}
