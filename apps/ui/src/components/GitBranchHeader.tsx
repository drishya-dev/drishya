import type {GitHistoryPage,GitBranchComparison} from '../../../daemon/src/git-types.ts';
import './git-branches.css';

function Comparison({subject,label,value}:{subject:string;label:string;value?:GitBranchComparison}) {
  if(!value)return <span>{label} · unknown locally</span>;
  const result=value.state==='known'
    ? value.ahead||value.behind?`${value.ahead} ahead · ${value.behind} behind`:'same commit'
    : value.state==='shallow'?'unavailable in shallow history':value.state==='unrelated'?'no merge-base':'comparison unavailable';
  return <span>{subject} vs {value.name} ({label.toLowerCase()}{value.basis==='conventional-name'?', local convention':''}) · {result}</span>;
}

/** Selection only changes the read request. Checked-out state always remains explicit. */
export function GitBranchHeader({data,reference,choose,loading}:{data?:GitHistoryPage;reference:string;choose:(id:string)=>void;loading:boolean}) {
  const branches=[...(data?.localBranches??data?.references.filter(ref=>ref.kind==='branch')??[])];
  if(data?.selectedReference&&!branches.some(ref=>ref.id===data.selectedReference!.id))branches.push(data.selectedReference);
  const selected=data?.selectedReference??branches.find(ref=>ref.current);
  return <div className="atlas-branch-control">
    <label><span className="atlas-eyebrow">Read branch</span><select aria-label="Read local Git branch" value={reference} disabled={!data||loading} onChange={event=>choose(event.target.value)}>
      {branches.map(ref=><option key={ref.id} value={ref.id}>{ref.kind==='branch'?'':`${ref.kind} · `}{ref.name}{ref.current?' · checked out':''}</option>)}
      <option value="all">All local history</option>
    </select></label>
    {data ? <div className="atlas-branch-facts" aria-label="Local branch details">
      <span>Checked out · {data.branch}</span>
      {selected&&<><span>{selected.kind!=='branch'?`Reading ${selected.kind} · ${selected.name}`:selected.upstream?`Upstream · ${selected.upstream} (local state)`:'No upstream configured'}</span>{selected.lastCommit&&<span>Last commit · <time dateTime={selected.lastCommit}>{new Date(selected.lastCommit).toLocaleString()}</time></span>}</>}
      {data.branchComparison&&<>
        <Comparison subject={selected?.name??data.branch} label="Current" value={data.branchComparison.current}/>
        <Comparison subject={selected?.name??data.branch} label="Default" value={data.branchComparison.default}/>
      </>}
      {(data.localBranchTotal??data.referenceTotal)>Math.min(data.localBranches?.length??data.references.length,100)&&<span>More refs available in Branches &amp; tags</span>}
    </div> : <div className="atlas-branch-facts" aria-hidden="true">
      <span style={{ display: 'inline-flex', alignItems: 'center', height: 18, minWidth: 200 }}>
        <span className="wc-bar wc-bar-xs" style={{ width: 200, height: 8 }} />
      </span>
      <span style={{ display: 'inline-flex', alignItems: 'center', height: 18, minWidth: 170 }}>
        <span className="wc-bar wc-bar-xs" style={{ width: 170, height: 8 }} />
      </span>
      <span style={{ display: 'inline-flex', alignItems: 'center', height: 18, minWidth: 140 }}>
        <span className="wc-bar wc-bar-xs" style={{ width: 140, height: 8 }} />
      </span>
    </div>}
  </div>;
}
