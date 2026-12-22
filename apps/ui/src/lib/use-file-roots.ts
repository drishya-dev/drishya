import {useEffect,useState} from 'react';
import {workspaceApi} from '../api.ts';
import {useApp} from '../state.ts';
import type {RecordedFileRoot} from './worktree-files.ts';

const reading=new Map<string,ReturnType<typeof workspaceApi.fileRoots>>();
/** Several parts of the page need the same roots at the same moment, on opening and after every live step: they share one request.
 * Only a request still on its way is shared, so nothing older than the revision asked for is ever used. */
function readRoots(id:string,revision:string) {
  const key=`${id} ${revision}`,shared=reading.get(key);
  if(shared)return shared;
  const request=workspaceApi.fileRoots(id).finally(()=>{reading.delete(key);});
  reading.set(key,request);
  return request;
}

/** `refresh` counts the times the roots themselves may have changed (a folder was approved), as opposed to the session. */
export function useFileRoots(steps:number,refresh=0) {
  const revision=`${steps} ${refresh}`;
  const source=useApp(s=>s.source),id=useApp(s=>s.recordingId);
  const [loaded,setLoaded]=useState<{source:typeof source;id:typeof id;roots:RecordedFileRoot[]}>();
  useEffect(()=>{
    if(source?.kind!=='daemon'||!id)return;
    let active=true;
    void readRoots(id,revision).then(value=>{if(active)setLoaded({source,id,roots:value.roots});}).catch(()=>{});
    return()=>{active=false;};
  },[source,id,revision]);
  return loaded&&loaded.source===source&&loaded.id===id?loaded.roots:[];
}
