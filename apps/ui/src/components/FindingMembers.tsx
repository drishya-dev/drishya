import {useEffect,useRef,useState} from 'react';
import {findingMembers,type FindingMember,type FindingMembers as Members,type ReviewFinding} from '../../../../packages/scene/src/review-insights.ts';
import {useApp} from '../state.ts';
import {CapturedTime} from './common.tsx';

const outcomes: Record<NonNullable<FindingMember['status']>, string> = {
  ok: 'Tool returned',
  error: 'Failed tool outcome',
  unknown: 'Outcome not recorded',
  running: 'Running',
};

function memberDetail(item: FindingMember) {
  if (item.detail === item.title) return '';
  if ((item.kind === 'shell' || item.kind === 'test') && item.title.replace(/^(?:Run |Test · )/, '') === item.detail) return '';
  if (item.kind === 'read' || item.kind === 'edit' || item.kind === 'write') {
    const location = item.title.replace(/^(?:Read|Edit|Write|Create|Delete) /, '');
    if (location === item.detail || (item.kind === 'read' && location.replace(/ \d+–\d+$/, '') === item.detail)) return '';
  }
  return item.detail;
}

function MemberRow({item,kind,open}:{item:FindingMember;kind:ReviewFinding['kind'];open:(id:string)=>void}) {
  const position = `${item.sequenceBasis === 'timeline-position' ? 'Timeline position' : 'Observation'} ${item.sequence}`;
  const repeated = kind === 'repeated-command';
  const detail = repeated ? '' : memberDetail(item);
  const operationId = item.operationId;

  return <article className="insight-row finding-member">
    <div>
      <h3>{repeated ? position : item.title}</h3>
      {detail && <p>{detail}</p>}
      <div className="finding-member-meta">
        {!repeated && <span>{position}</span>}
        {item.time && <CapturedTime iso={item.time}/>}
        {item.status && <span className={item.status === 'error' ? 'finding-member-failed' : undefined}>{outcomes[item.status]}</span>}
        {item.tool && <span>{item.kind} · {item.tool}</span>}
      </div>
    </div>
    {operationId && <button className="btn ghost" onClick={()=>open(operationId)}>{kind === 'capture-gap' ? 'Next activity' : 'Open action'} ↗</button>}
  </article>;
}

export function FindingMembers({finding,back,open}:{finding:ReviewFinding;back:()=>void;open:(id:string)=>void}) {
  const source=useApp(s=>s.source),id=useApp(s=>s.recordingId)!,projection=useApp(s=>s.projection);
  const heading=useRef<HTMLHeadingElement>(null),[input,setInput]=useState(''),[query,setQuery]=useState(''),[page,setPage]=useState(0),[retry,setRetry]=useState(0);
  const [value,setValue]=useState<{key:string;data:Members}>(),[error,setError]=useState('');
  const key=JSON.stringify([query,page,retry]),data=value?.key===key?value.data:undefined;
  useEffect(()=>{heading.current?.focus();},[]);
  useEffect(()=>{const timer=setTimeout(()=>{if(input!==query){setQuery(input);setPage(0);}},200);return()=>clearTimeout(timer);},[input,query]);
  useEffect(()=>{
    let active=true;setError('');
    const request=source?.findingMembers?source.findingMembers(id,finding.key,page,query):source?.kind==='bundle'&&projection?Promise.resolve(findingMembers(projection,finding.key,page,query)):Promise.reject(new Error('Finding membership is unavailable for this source.'));
    void request.then(data=>{if(active){const last=Math.max(0,Math.ceil(data.matching/25)-1);if(page>last)setPage(last);else setValue({key,data});}}).catch(error=>{if(active)setError(error.message);});return()=>{active=false;};
  },[source,id,finding.key,key]);
  const pages=Math.max(1,Math.ceil((data?.matching??0)/25));
  const sharedCommand=finding.kind==='repeated-command' ? data?.items[0]?.detail || finding.detail : undefined;
  return <>
    <div className="insights-intro finding-member-intro"><button className="btn ghost" onClick={back}>← Findings</button><h3 ref={heading} tabIndex={-1}>{finding.title}</h3>{sharedCommand&&<p className="finding-member-command">{sharedCommand}</p>}<label>Filter titles, paths and command previews<input type="search" aria-label="Filter finding members" maxLength={200} placeholder="Path, tool or text…" value={input} onChange={event=>setInput(event.target.value)}/></label><span>{data?`${data.matching} matching · ${data.total} total`:'Reading exact finding membership…'}</span><button className="btn ghost finding-refresh" aria-label="Refresh members" title="Refresh members" onClick={()=>setRetry(n=>n+1)}>↻</button></div>
    <div className="insights-content" aria-label="Finding members">
      {error?<p role="alert" className="insights-error">{error}</p>:!data?<p role="status" className="insights-empty">Loading members…</p>:!data.available?<p className="insights-empty">This finding is no longer available. Return and refresh findings.</p>:<>{data.items.map(item=><MemberRow key={item.id} item={item} kind={finding.kind} open={open}/>)}{!data.items.length&&<p className="insights-empty">No matching members on this page.{query?' Change or clear the filter.':''}</p>}</>}
    </div>
    <nav className="commands-pages" aria-label="Finding member pages"><button className="btn" disabled={!page} onClick={()=>setPage(n=>n-1)}>Previous members</button><span>Page {page+1} of {pages} · up to 25 per page</span><button className="btn" disabled={!data||page+1>=pages} onClick={()=>setPage(n=>n+1)}>Next members</button></nav>
  </>;
}
