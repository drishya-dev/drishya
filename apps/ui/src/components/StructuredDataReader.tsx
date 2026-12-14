import {DelimitedInspection} from './DelimitedDataReader.tsx';
import {useLayoutEffect,useMemo,useRef,useState} from 'react';
import {ReadingDialog} from './ProductShell.tsx';
import {dataLabel,dataText,inspectStructuredData,pointerKey,visibleDataNodes,type StructuredDataFailure} from '../lib/structured-data.ts';
import './structured-data.css';

const readingFailures:Record<StructuredDataFailure,{message:string;details?:string}>={
 'invalid-json':{message:'The supplied text is not valid JSON.'},
 scalar:{message:'This JSON value has no fields or items to show in a tree.'},
 'size-limit':{message:'The supplied text is too large for the JSON reader.',details:'The JSON reader accepts up to 256 KiB of text.'},
 'depth-limit':{message:'This JSON is nested too deeply to read as a tree.',details:'The JSON tree supports up to 80 levels of nesting.'},
 'value-limit':{message:'This JSON has too many values to read as a tree.',details:'The JSON tree supports up to 25,000 values, including the root.'},
 'number-source-unavailable':{message:'This browser cannot preserve the original form of the JSON numbers.'},
 'parse-failed':{message:'The browser could not read the supplied text as JSON.'},
};

/** Parsing and indexing happen only after an explicit reading request. */
export function DataInspection({text,available,label='Inspect data',context,sourceLabel='Original'}:{text:string;available?:boolean;label?:string;context?:string;sourceLabel?:string}){
 const [opened,setOpened]=useState<{text:string;context?:string;sourceLabel:string}>();
 const eligible=available??(text.length<=262144&&/^\s*[\[{]/.test(text));
 if(!eligible&&opened===undefined)return null;
 return <div className="data-inspection" onClick={event=>event.stopPropagation()}>
  {eligible&&<button type="button" onClick={()=>setOpened({text,context,sourceLabel})}>{label}</button>}
  {opened!==undefined&&<DataReader text={opened.text} context={opened.context} sourceLabel={opened.sourceLabel} close={()=>setOpened(undefined)}/>}
 </div>;
}
/** CONTENT-10: complete JSON is unambiguous, so its reading is shown in the card itself (no Inspect row); the dialog stays one click away. */
export function InlineData({text,context,sourceLabel}:{text:string;context?:string;sourceLabel?:string}){
 const [larger,setLarger]=useState(false);
 return <div className="data-inline" onClick={event=>event.stopPropagation()}>
  <DataReader text={text} context={context} sourceLabel={sourceLabel??'Original'} inline close={()=>setLarger(true)}/>
  {larger&&<DataReader text={text} context={context} sourceLabel={sourceLabel??'Original'} close={()=>setLarger(false)}/>}
 </div>;
}
function DataReader({text,context,sourceLabel,close,inline=false}:{text:string;context?:string;sourceLabel:string;close:()=>void;inline?:boolean}){
 const {data,reason}=useMemo(()=>inspectStructuredData(text),[text]);
 const failure=reason&&readingFailures[reason];
 const [mode,setMode]=useState<'tree'|'table'|'original'>(data?.table?'table':data?'tree':'original');
 const [expanded,setExpanded]=useState(new Set([''])),[query,setQuery]=useState(''),[top,setTop]=useState(0),[selected,setSelected]=useState(''),[copied,setCopied]=useState('');
 const viewport=useRef<HTMLDivElement>(null),treeFocus=useRef<string|undefined>(undefined);
 const nodes=useMemo(()=>data?visibleDataNodes(data.nodes,expanded,query):[],[data,expanded,query]);
 const current=data?.nodes.find(node=>node.pointer===selected);
 const start=Math.max(0,Math.floor(top/32)-4),end=start+28;
 // An explicit table-to-tree handoff must focus the destination after virtualization mounts it.
 useLayoutEffect(()=>{
  if(mode!=='tree'||treeFocus.current===undefined||!viewport.current)return;
  const index=nodes.findIndex(node=>node.pointer===treeFocus.current),host=viewport.current;
  if(index<0){treeFocus.current=undefined;return;}
  host.scrollTop=Math.max(0,index*32-32);
  if(host.scrollTop!==top){setTop(host.scrollTop);return;}
  const row=host.querySelector<HTMLElement>(`[data-tree-index="${index}"]`);
  if(row){row.focus({preventScroll:true});treeFocus.current=undefined;}
 },[mode,nodes,top]);
 const reset=()=>{setTop(0);if(viewport.current)viewport.current.scrollTop=0;};
 const copy=async(value:string)=>{try{await navigator.clipboard.writeText(value);setCopied('Copied');}catch{setCopied('Copy unavailable · select the text instead');}};
 const toggle=(pointer:string)=>setExpanded(previous=>{const next=new Set(previous);if(next.has(pointer))next.delete(pointer);else next.add(pointer);return next;});
 const views=data?.table?['table','tree','original'] as const:data?['tree','original'] as const:['original'] as const;
 const body=<div className={inline?'data-reader-body data-reader-inline':'data-reader-body'}>
   {failure&&<div className="data-reader-failure">
    <p role="status">{failure.message}</p>
    {failure.details&&<details className="data-reader-limits"><summary>Reader limits</summary><p>{failure.details}</p></details>}
   </div>}
   {context&&<p className="material-context">{context}</p>}
   <div className="data-reader-toolbar"><div role="group" aria-label="Data view">{views.map(view=><button key={view} type="button" aria-pressed={(data?mode:'original')===view} onClick={()=>{setMode(view);reset();}}>{view==='tree'?'Tree':view==='table'?'Table':sourceLabel}</button>)}</div><span>{inline&&<button type="button" onClick={close}>Open larger</button>}<button type="button" onClick={()=>void copy(text)}>Copy {sourceLabel.toLowerCase()}</button></span></div>
   {data&&mode==='tree'&&<label className="data-find">Find key or value<input value={query} onChange={event=>{setQuery(event.target.value);reset();}} placeholder="Search data…"/></label>}
   {(mode==='original'||!data)?<pre className="data-original" tabIndex={0}>{text}</pre>:<div ref={viewport} className="data-viewport" tabIndex={0} onScroll={event=>setTop(event.currentTarget.scrollTop)}>
    {mode==='tree'?<div role="tree" aria-label="JSON tree" onKeyDown={event=>{
     if(!['ArrowDown','ArrowUp','ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
     const row=(event.target as HTMLElement).closest<HTMLElement>('[data-tree-index]');if(!row)return;
     event.preventDefault();const index=Number(row.dataset.treeIndex),node=nodes[index]!;
     if(event.key==='ArrowRight'&&node.container&&!expanded.has(node.pointer)){toggle(node.pointer);return;}
     if(event.key==='ArrowLeft'&&node.container&&expanded.has(node.pointer)){toggle(node.pointer);return;}
     const next=event.key==='Home'?0:event.key==='End'?nodes.length-1:event.key==='ArrowLeft'?Math.max(0,nodes.findIndex(item=>item.pointer===node.parent)):event.key==='ArrowRight'?node.container&&nodes[index+1]?.depth===node.depth+1?index+1:index:Math.max(0,Math.min(nodes.length-1,index+(event.key==='ArrowUp'?-1:1)));
     setSelected(nodes[next]!.pointer);const host=viewport.current;if(host){if(next*32<host.scrollTop)host.scrollTop=next*32;else if((next+1)*32>host.scrollTop+host.clientHeight)host.scrollTop=(next+1)*32-host.clientHeight;setTop(host.scrollTop);requestAnimationFrame(()=>host.querySelector<HTMLElement>(`[data-tree-index="${next}"]`)?.focus({preventScroll:true}));}
    }} style={{height:nodes.length*32,position:'relative'}}>{nodes.slice(start,end).map((node,index)=><div key={node.pointer} role="treeitem" data-tree-index={start+index} tabIndex={selected===node.pointer?0:-1} aria-level={node.depth+1} aria-expanded={node.container?expanded.has(node.pointer):undefined} aria-selected={selected===node.pointer} style={{position:'absolute',top:(start+index)*32,height:32,width:'100%',paddingInlineStart:Math.min(node.depth,8)*14}} className="data-tree-row">
     {node.container?<button type="button" aria-label={`${expanded.has(node.pointer)?'Collapse':'Expand'} ${node.key}`} onClick={()=>toggle(node.pointer)}>{expanded.has(node.pointer)?'⌄':'›'}</button>:<span className="data-leaf"/>}
     <button type="button" className="data-value" onClick={()=>setSelected(node.pointer)} title={node.pointer||'Root'}><strong>{node.key}</strong><span>{dataLabel(node.value)}</span></button>
    </div>)}</div>:data.table&&<div role="table" aria-label="Records" aria-rowcount={data.table.rows.length+1} aria-colcount={data.table.columns.length} style={{minWidth:data.table.columns.length*150}}>
     <div role="row" className="data-table-header" style={{gridTemplateColumns:`repeat(${data.table.columns.length},minmax(150px,1fr))`}}>{data.table.columns.map(key=><div role="columnheader" key={key} title={key}>{key}</div>)}</div>
     <div style={{height:data.table.rows.length*32,position:'relative'}}>{data.table.rows.slice(start,end).map((row,index)=><div role="row" aria-rowindex={start+index+2} key={start+index} className="data-table-row" style={{position:'absolute',top:(start+index)*32,width:'100%',gridTemplateColumns:`repeat(${data.table!.columns.length},minmax(150px,1fr))`}}>{data.table!.columns.map(key=><div role="cell" key={key}>{Object.hasOwn(row,key)?<button type="button" onClick={()=>setSelected(`${data.table!.pointer}/${start+index}/${pointerKey(key)}`)}>{dataLabel(row[key])}</button>:<span className="muted">not present</span>}</div>)}</div>)}</div>
    </div>}
   </div>}
   {data&&mode!=='original'&&<div className="material-context">{mode==='tree'?`${nodes.length} visible values${query?' · search shows up to 500 matches':''}`:`${data.table?.rows.length} records · ${data.table?.columns.length} fields`} · scroll to inspect</div>}
   {data&&mode!=='original'&&current&&(!inline||selected!=='')&&<section className="data-selection" aria-label="Selected data value"><div><code>{current.pointer||'Root'}</code><button type="button" onClick={()=>void copy(typeof current.value==='string'?current.value:dataText(current.value))}>Copy value</button></div><pre tabIndex={0}>{current.container?dataLabel(current.value):typeof current.value==='string'?current.value:dataText(current.value)}</pre>{typeof current.value==='string'&&<DelimitedInspection text={current.value} context={context}/>} {current.container&&<button type="button" onClick={()=>{const ancestors=data.nodes.filter(node=>node.container&&(current.pointer===node.pointer||current.pointer.startsWith(`${node.pointer}/`)));const next=new Set([...expanded,...ancestors.map(node=>node.pointer)]);treeFocus.current=current.pointer;setExpanded(next);setMode('tree');setQuery('');reset();}}>Explore in tree</button>}</section>}
   <div role="status" className="material-context">{copied}</div>
  </div>;
 return inline?<section aria-label="Data reading">{body}</section>:<ReadingDialog title="Data" className="structured-data-dialog" close={close}>{body}</ReadingDialog>;
}
