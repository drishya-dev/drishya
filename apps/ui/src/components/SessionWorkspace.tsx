import {useSurfacePresence} from '../lib/surface-motion.ts';
import {isEmbedded} from '../lib/embed.ts';
import {setCheckoutContext} from '../api.ts'; import {plural} from '../lib/plural.ts';
import './worktree-evidence.css';
import {useInterfaceScale} from '../lib/interface-scale.ts';
import {ProseFilesProvider} from './ProseFiles.tsx';
import {QueuedInputs} from './QueuedInputs.tsx';
import {currentReadingTarget,currentReadingFailure} from '../lib/file-reading.ts';
import {CapturedFileFallback} from './FileHistory.tsx';
import {FileReadingActions} from './FileReadingActions.tsx';
import {useFileRoots} from '../lib/use-file-roots.ts';
import { documentFits, documentLimitMessage } from '../lib/document-limit.ts';
import {FileRowName} from './FileRowName.tsx';
import {NOT_ON_DISK_GROUP, ancestorsOf, appendMissing, diskRows, evidenceLocation, evidenceView, missingItems, pathRows, placeEvidence, relativeTo, rowDescription, touchedRows, type ExplorerRow} from '../lib/folder-explorer.ts';
import {useFolderFind, useFolderListings, usePresentPaths} from '../lib/use-folder-listing.ts';
import {currentWorkspacePath} from '../lib/worktree-files.ts';
import {buildCheckoutPickerModel, filterCheckoutOptions, type CheckoutPickerOption} from '../lib/checkout-picker.ts';
import {workspaceDrafts} from '../lib/workspace-drafts.ts';
import {rememberCurrentFileOrigin,currentFileOrigin} from '../lib/current-file-origin.ts';
import { FileEvidenceMarks, fileEvidenceDescription, useFileEvidence } from './FileEvidenceMarks.tsx';
import {FilePeekTabs} from './FilePeekTabs.tsx';
import {filePeekState,openFilePeek,closeFilePeek,type FilePeekState} from '../lib/file-peek.ts';
import {useSurfaceReflow} from '../lib/use-surface-reflow.ts';
import {Markdown} from '../lib/markdown.tsx';
import { acceptInvestigation } from '../lib/native-return.ts';
import { NativeApproval } from './NativeApproval.tsx';
import { NativeQuestions } from './NativeQuestions.tsx';
import { useQuestionPresence } from '../lib/question-presence.tsx';
import { useCurrentSource } from '../lib/use-current-source.ts';
import { useWaitNotice } from '../lib/use-wait-notice.ts';
import { FilesWaitCard, ReaderWaitCard } from './WaitCard.tsx';
import { SourceVersionNotice } from './SourceVersions.tsx';
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { EvidenceNavigation, useEvidenceState, useEvidenceScroll } from './EvidenceNavigation.tsx';
import { workspaceApi, type WorkspaceStatus, type ControllerStatus, type PromptAttachment, type TurnOptions } from '../api.ts';
import { pastedFiles, promptFiles, promptSizeNote, PROMPT_BYTES, utf8Bytes, attachmentBytes } from '../lib/prompt-files.ts';
import { promptDrafts } from '../lib/prompt-drafts.ts';
import {workspaceMemory} from '../lib/workspace-memory.ts';
import { useWorkspaceMemory, useWorkspaceState } from '../lib/workspace-memory-react.ts';
import { useNowText } from './NowWatcher.tsx';
import { ComposerMenu } from './ComposerMenu.tsx';

/**
 * UI-43: plain words for the permission modes each harness offers (the ids are the harness's own). Bypass and full access are
 * marked as dangerous wherever they show; Drishya passes the chosen id through the harness's own protocol and nothing else.
 */
const PERMISSION_LABELS: Record<string, { label: string; hint: string; danger?: boolean }> = {
  default: { label: 'Default', hint: 'Asks before edits and commands' },
  acceptEdits: { label: 'Accept edits', hint: 'Edits files without asking; asks before commands' },
  plan: { label: 'Plan', hint: 'Reads and plans; changes nothing' },
  bypassPermissions: { label: 'Bypass permissions', hint: 'Never asks · every edit and command runs', danger: true },
  ':read-only': { label: 'Read only', hint: 'Reads files; asks before any change' },
  ':workspace': { label: 'Workspace', hint: 'Edits in this workspace; asks beyond it' },
  ':danger-full-access': { label: 'Full access', hint: 'No sandbox · edits and runs anything', danger: true },
};
const permissionLabel = (id: string) => PERMISSION_LABELS[id] ?? { label: id, hint: '' };
/** The mode the next prompt runs with when nothing is chosen: Claude Code is always launched in its default mode; Codex reports its sandbox. */
function nativeCurrentPermission(harness: string | undefined, sandbox: string | undefined) {
  if (harness === 'claude-code') return 'default';
  return ({ 'read-only': ':read-only', readOnly: ':read-only', 'workspace-write': ':workspace', workspaceWrite: ':workspace', 'danger-full-access': ':danger-full-access', dangerFullAccess: ':danger-full-access' } as Record<string, string>)[sandbox ?? ''];
}
import { RememberCheckbox } from './RememberCheckbox.tsx';
import { useApp } from '../state.ts';
import { CodeView } from './common.tsx';
import { ReadingDialog } from './ProductShell.tsx';
import type { Projection } from '@drishya/contracts';
import type { Scene } from '@drishya/scene';
import { FileIcon } from './FileIcon.tsx';
import { SourceFind } from './SourceFind.tsx';
import { WholeSource } from './WholeSource.tsx';
import { ReadingResize } from './ReadingResize.tsx';
import { ImportContext } from './ImportContext.tsx';
import { useNarrowWorkspace } from '../lib/responsive-workspace.ts';
import { sendWaitReason } from '../lib/send-wait.ts';
import { openChanges } from '../lib/open-changes.ts';
import { isQuestionTool } from '../lib/ask-question.ts';

interface Connection {
  accessRevision?: number;
  submitting?: boolean; submit: (prompt: string, exclusive: boolean, attachments?: PromptAttachment[], options?: TurnOptions) => Promise<void>;
  workspace?: WorkspaceStatus; controller?: ControllerStatus; error?: string;
  acknowledged?:boolean; acknowledge?:(value:boolean)=>void;
  refresh: () => Promise<void>; approve: (remember?:boolean) => Promise<void>; inspect?: () => Promise<void>;
}
const SessionContext = createContext<Connection>({ refresh: async () => {}, approve: async () => {}, submit: async () => {} });
export const useSessionWorkspace = () => useContext(SessionContext);
const ReadingContext=createContext<Pick<Connection,'workspace'|'approve'|'accessRevision'>&{accessEpoch?:{current:number}}>({approve:async()=>{}});
export const useReadingWorkspace=()=>useContext(ReadingContext);


export function SessionWorkspaceProvider({ children }: { children: ReactNode }) {
  const id = useApp(s => s.recordingId);
  const source = useApp(s => s.source);
  const recordedRoot = useApp(s => s.recording?.id === s.recordingId ? s.recording?.workspaceRoot : undefined);
  const checkoutId=useApp(s=>s.checkoutId);
  const developerWorkspace=useApp(s=>s.developerWorkspace);
  const [readingWorkspace,setReadingWorkspace]=useState<WorkspaceStatus&{checkoutId:string}>();
  const [readingRevision,setReadingRevision]=useState(0);
  const [accessRevision,setAccessRevision]=useState(0),accessEpoch=useRef(0);
  useEffect(()=>{const refresh=()=>setReadingRevision(value=>value+1);window.addEventListener('drishya-checkout-changed',refresh);return()=>window.removeEventListener('drishya-checkout-changed',refresh);},[]);
  useEffect(()=>{
    setReadingWorkspace(undefined);
    if(!checkoutId||source?.kind!=='daemon')return;
    let active=true;
    const epoch=accessEpoch.current;
    void workspaceApi.status(checkoutId).then(value=>{if(active&&epoch===accessEpoch.current)setReadingWorkspace({...value,checkoutId});}).catch(()=>{});
    return()=>{active=false;};
  },[checkoutId,source,readingRevision]);
  useEffect(()=>{
    // Workspace editing remains attached to the native session's real working root.
    if(developerWorkspace&&checkoutId){if(id)setCheckoutContext(id);useApp.setState({checkoutId:undefined,checkoutRoot:undefined,checkoutPrefix:undefined,graph:undefined,currentFile:undefined});}
  },[developerWorkspace,checkoutId]);
  const connection=useApp(s=>s.connection),screen=useApp(s=>s.screen);
  const [acknowledged,acknowledge]=useState(false);
  const [workspace, setWorkspace] = useState<WorkspaceStatus>();
  const [controller, setController] = useState<ControllerStatus>();
  const [workspaceError, setWorkspaceError] = useState<string>();
  const [controllerError, setControllerError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const currentController = useRef(controller); currentController.current = controller;
  const revision = useRef(0);
  const workspaceRevision = useRef(0);
  const wake = useRef<(() => void) | undefined>(undefined);
  const eligible = source?.kind === 'daemon' && !!id && !id.includes('+');
  const refreshWorkspace = async () => {
    if (!eligible) return;
    const request = ++workspaceRevision.current;
    const current = () => useApp.getState().source === source && useApp.getState().recordingId === id && request === workspaceRevision.current;
    try {
      const value = await workspaceApi.status(id!);
      if (current()) { setWorkspace(value); setWorkspaceError(undefined); }
    } catch (error) {
      if (current()) { acknowledge(false); setWorkspaceError(`Workspace: ${(error as Error).message}`); }
    }
  };
  const refreshController = async () => {
    if (!eligible) return;
    const request = ++revision.current;
    const current = () => useApp.getState().source === source && useApp.getState().recordingId === id && request === revision.current;
    try {
      const value = await workspaceApi.controller(id!);
      if (current()) { setController(value); setControllerError(undefined); }
    } catch (error) {
      if (current()) { acknowledge(false); setControllerError(`Native runtime: ${(error as Error).message}`); }
    }
  };
  const refresh = async () => {
    await Promise.all([refreshWorkspace(), refreshController()]);
  };
  useEffect(()=>{
    if(source?.kind!=='daemon')return;
    const changed=()=>{
      // Revalidate from the server; paths and repository groups are not grant identities.
      accessEpoch.current++; workspaceRevision.current++;
      setWorkspace(undefined); setReadingWorkspace(undefined);
      setAccessRevision(value=>value+1); setReadingRevision(value=>value+1);
      useApp.setState({graph:undefined});
      void refreshWorkspace();
    };
    window.addEventListener('drishya-checkout-access-changed',changed);
    return()=>window.removeEventListener('drishya-checkout-access-changed',changed);
  },[id,source]);
  useEffect(() => {
    setWorkspace(undefined); setController(undefined); setWorkspaceError(undefined); setControllerError(undefined); setSubmitting(false); acknowledge(false);
    let active = true; let busy = false; let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      if (!active || busy) return;
      busy = true;
      try { if (document.visibilityState !== 'hidden') await refresh(); } finally {
        busy = false;
        const running = ['connecting', 'running', 'approval'].includes(currentController.current?.state ?? '');
        if (active) timer = setTimeout(() => void load(), running ? 500 : 1800);
      }
    };
    wake.current = () => { clearTimeout(timer); void load(); };
    void load();
    return () => { active = false; clearTimeout(timer); revision.current++; workspaceRevision.current++; wake.current = undefined; };
  }, [id, source]);
  useEffect(() => {
    if (!eligible || !recordedRoot) return;
    // Metadata can arrive while the native readiness probe is still pending.
    if (workspace?.root !== recordedRoot) void refreshWorkspace();
    const { graph } = useApp.getState();
    if (!checkoutId && graph?.temporal === 'recording-files-only' && graph.approvalNeeded?.root !== recordedRoot) {
      useApp.setState({ graph: undefined });
    }
  }, [id, source, eligible, recordedRoot, checkoutId]);
  // Consent belongs to this selected-session connection, never to a saved checkout or turn.
  useEffect(()=>{if(connection!=='connected'||screen!=='viewer'||controller?.state==='failed'||controller?.available===false||workspace?.approved===false)acknowledge(false);},[connection,screen,controller?.state,controller?.available,workspace?.approved]);
  useEffect(()=>{
    if (!eligible || !workspace?.approved || !recordedRoot || workspace.root !== recordedRoot || checkoutId) return;
    let active = true;
    const epoch=accessEpoch.current;
    void source!.graph(id!).then(graph => {
      const state = useApp.getState();
      if (active && epoch===accessEpoch.current && state.source === source && state.recordingId === id && state.recording?.workspaceRoot === recordedRoot && !state.checkoutId) useApp.setState({ graph });
    }).catch(() => {});
    return () => { active = false; };
  }, [id, source, workspace?.approved, workspace?.root, recordedRoot, checkoutId, accessRevision]);
  useEffect(() => { if (['connecting', 'running', 'approval'].includes(controller?.state ?? '')) wake.current?.(); }, [controller?.state]);
  const approve = async (remember=false) => {
    if (!eligible) return;
    const epoch=accessEpoch.current;
    ++revision.current;
    ++workspaceRevision.current;
    const w = await workspaceApi.approve(id!,remember);
    const graph = await source!.graph(id!);
    if (epoch!==accessEpoch.current || useApp.getState().source !== source || useApp.getState().recordingId !== id) return;
    ++revision.current;
    ++workspaceRevision.current;
    setWorkspace(w); setWorkspaceError(undefined); if(!useApp.getState().checkoutId)useApp.setState({ graph });
  };
  const inspect = async () => {
    if (!eligible) return;
    const state = await workspaceApi.settings(id!);
    if (useApp.getState().source === source && useApp.getState().recordingId === id) { ++revision.current; setController(state); }
  };
  const submit = async (prompt: string, exclusive: boolean, attachments?: PromptAttachment[], options?: TurnOptions) => {
    if (!eligible) return;
    setSubmitting(true);
    ++revision.current;
    try { const state = await workspaceApi.prompt(id!, prompt, exclusive, attachments, options); if (useApp.getState().source === source && useApp.getState().recordingId === id) { acceptInvestigation(source!,id!,state,prompt); ++revision.current; setController(state); } }
    catch(error){acknowledge(false);throw error;}
    finally { if (useApp.getState().source === source && useApp.getState().recordingId === id) setSubmitting(false); }
  };
  const approveReading=async(remember=false)=>{
    if(!checkoutId)return approve(remember);
    const target=checkoutId;
    const epoch=accessEpoch.current;
    const value=await workspaceApi.approve(target,remember);
    const graph=await source!.graph(target);
    if(epoch===accessEpoch.current&&useApp.getState().source===source&&useApp.getState().checkoutId===target){setReadingWorkspace({...value,checkoutId:target});useApp.setState({graph});}
  };
  const error = [workspaceError, controllerError].filter(Boolean).join(' · ') || undefined;
  return <SessionContext.Provider value={{ workspace, controller, submitting, submit, error, refresh, approve, inspect, acknowledged, acknowledge }}><ReadingContext.Provider value={{workspace:checkoutId?readingWorkspace?.checkoutId===checkoutId?readingWorkspace:undefined:workspace,approve:approveReading,accessRevision,accessEpoch}}><ProseFilesProvider approved={!!(checkoutId?readingWorkspace?.checkoutId===checkoutId?readingWorkspace:undefined:workspace)?.approved}>{children}</ProseFilesProvider></ReadingContext.Provider></SessionContext.Provider>;
}

/** Native live receipt is separate from persisted evidence and disappears on capture. */
export function NativeTurn({ projection }: { projection: Projection }) {
  const { controller, submitting, error } = useSessionWorkspace();
  const connection = useApp(s => s.connection);
  const connected = connection === 'connected' && !error;
  const mode = useApp(s => s.mode);
  const detail = useApp(s => s.reasoningDetail);
  if (mode !== 'history') return null;
  const running = controller && ['connecting', 'running', 'approval'].includes(controller.state);
  const preview = controller?.preview;
  // Prose.sequence is a timeline step; receipt boundaries use observation order.
  const capturedIds = new Set(projection.timeline.flatMap(item => item.type === 'prose' && item.sequence > (controller?.afterSequence ?? 0) ? [item.proseId] : []));
  const captured = preview && projection.prose.some(p => capturedIds.has(p.id) && p.text.trim() === preview.text.trim());
  const prompt = controller?.submittedPrompt;
  const promptCaptured = prompt && projection.timeline.some(p => p.type === 'turn' && p.sequence > (controller?.afterSequence ?? 0) && (p.prompt?.trim() === prompt.trim() || !!controller?.attachments?.length && p.prompt?.startsWith(prompt + '\n\n[Attached file: ')));
  const visible = preview && !captured && (preview.role !== 'reasoning' || detail !== 'hidden');
  if (!submitting && !running && !visible && (!prompt || promptCaptured)) return null;
  const phase = submitting ? 'Sending prompt…' : controller?.state === 'connecting' ? 'Connecting to native session…' : controller?.inputRequests?.length ? 'Needs an answer' : controller?.state === 'approval' ? 'Waiting for your approval' : controller?.phase === 'thinking' ? 'Thinking…' : controller?.phase === 'responding' ? 'Receiving response…' : controller?.phase === 'tool' ? 'Working with tools…' : 'Waiting for the agent…';
  return <section className="native-live-work" aria-label="Native turn progress">
    {prompt && !promptCaptured && (typeof document !== 'undefined' && document.documentElement.dataset.uiVersion === 'modern'
      ? <div className="turn"><span className="turn-who">You</span><div className="turn-capsule"><div className="turn-text">{prompt}</div></div><div className="turn-mode">Submitted here{controller?.attachments?.length ? ` · ${controller.attachments.map(a => a.name).join(' · ')}` : ''}</div></div>
      : <div className="turn"><div className="turn-text"><small className="muted">Submitted here</small><p>{prompt}</p>{!!controller?.attachments?.length && <small>{controller.attachments.map(a => a.name).join(' · ')}</small>}</div></div>)}
    {(submitting || running) && <p className="native-phase" role="status">{connected ? phase : 'Connection unavailable · native turn state may have changed'}</p>}
    {visible && <div className="prose" data-native-preview={preview.id}><small className="muted">{connected ? 'Live from harness' : 'Last received from harness'} · {preview.role === 'reasoning' ? preview.exposure === 'summary' ? 'reasoning summary' : 'exposed thinking' : 'response'}</small>{preview.role === 'reasoning' && detail === 'collapsed' ? <details><summary>Read exposed reasoning</summary><pre>{preview.text}</pre></details> : <pre>{preview.text}</pre>}</div>}
  </section>;
}

const subscribeWorkspaceFiles=(notify:()=>void)=>{
  window.addEventListener('drishya-location-change',notify);
  window.addEventListener('drishya-unsaved-change',notify);
  return()=>{window.removeEventListener('drishya-location-change',notify);window.removeEventListener('drishya-unsaved-change',notify);};
};

/**
 * FILES (#602): the folder on disk, listed as it is opened, with the session's work marked on its rows. Without reading
 * access (or in a bundle) it is honest about it and lists what the session touched instead.
 */
export function FolderExplorer({ scene, projection }: { scene: Scene; projection: Projection }) {
  const source = useApp(s => s.source);
  const id = useApp(s => s.recordingId);
  const graph = useApp(s => s.graph);
  // PERF-4: the files of the whole session are not known while only its latest work is folded: no marks rather than wrong ones.
  const files = useApp(s => s.historyPage?.partial ? undefined : s.projection?.files);
  const capturedRoot=useApp(s=>s.checkoutRoot??s.recording?.workspaceRoot);
  const sessionRoot=useApp(s=>s.recording?.workspaceRoot);
  const harness = useApp(s => s.recording?.harness);
  const checkoutPrefix=useApp(s=>s.checkoutPrefix);
  const checkoutId=useApp(s=>s.checkoutId),readingId=checkoutId??id;
  const [switching,setSwitching]=useState(false);
  const [pickerOpen,setPickerOpen]=useState(false);
  const [pickerQuery,setPickerQuery]=useState('');
  const pickerRef=useRef<HTMLDetailsElement>(null);
  const pickerSearchRef=useRef<HTMLInputElement>(null);
  const pickerListRef=useRef<HTMLDivElement>(null);
  const [touchedOnly, setTouchedOnly] = useState(false);
  const [rootRefresh,setRootRefresh]=useState(0);
  const fileRoots=useFileRoots(projection.observationCount+rootRefresh);
  useEffect(() => { setTouchedOnly(false); setPickerOpen(false); setPickerQuery(''); if (pickerRef.current) pickerRef.current.open = false; }, [id]);
  const hidden = useApp(s => s.foldersHidden);
  const narrow = useNarrowWorkspace(), developerWorkspace = useApp(s => s.developerWorkspace);
  const memory=useWorkspaceMemory(readingId);
  // Primitive snapshots stay stable during unrelated document/scroll writes. The
  // state hook is owner-local; a second copy would miss Workspace tab changes.
  const workspaceSnapshot=useSyncExternalStore(subscribeWorkspaceFiles,()=>{
    const path=(memory.get(memory.get('desk/pane')===1&&memory.get('desk/split')?'desk/secondary':'desk/primary') as string|undefined)??'';
    const drafts=source&&id?workspaceDrafts(source):undefined;
    return JSON.stringify([
      path, source&&id?currentFileOrigin(source,id,path,fileRoots,capturedRoot??projection.workspaceRoot)??path:path,
      drafts?.entries().filter(item=>item.id===id&&drafts.get(item.id,item.path)?.creation).map(item=>item.path)??[],
    ]);
  });
  const [activeFile,,draftFiles]=useMemo(()=>JSON.parse(workspaceSnapshot) as [string,string,string[]],[workspaceSnapshot]);
  const workspaceFile=developerWorkspace?activeFile:'';
  const modern = document.documentElement.dataset.uiVersion === 'modern';
  const interfaceScale = useInterfaceScale();
  const [width, setWidth] = useWorkspaceState('folders/width', 260);
  const [viewport, setViewport] = useState(() => innerWidth);
  useEffect(() => { const resize = () => setViewport(innerWidth); window.addEventListener('resize', resize); return () => window.removeEventListener('resize', resize); }, []);
  const maximumWidth = Math.max(220*interfaceScale, Math.min(420*interfaceScale, Math.floor(viewport * .32)));
  const readingWidth = Math.max(220*interfaceScale, Math.min(maximumWidth, width*interfaceScale));

  const shown = !hidden && (!narrow || hidden === false);
  const overlay = modern && shown && !developerWorkspace && narrow;
  const explorer = useRef<HTMLElement>(null);
  const present=useSurfacePresence(shown?true:undefined,explorer,'panel',id);
  const closeExplorer = (returnFocus = false) => {
    useApp.setState({ foldersHidden: true });
    if (returnFocus && narrow) document.querySelector<HTMLElement>(developerWorkspace ? '.developer-workspace [data-workspace-files-trigger]' : '.workspace-bar [data-workspace-files-trigger]')?.focus({ preventScroll: true });
  };
  const { workspace, approve, accessRevision, accessEpoch } = useReadingWorkspace();
  const antigravityWorkspaceUnavailable = harness === 'antigravity' && workspace && !workspace.root && !capturedRoot && !projection.workspaceRoot;
  const [query, setQuery] = useWorkspaceState('folders/query', '',readingId);
  const [approving,setApproving] = useState(false);
  const [remember,setRemember]=useState(true);
  const [opened, setOpened] = useWorkspaceState('folders/open', () => new Set<string>(['']),readingId);
  const openPaths=(paths:string[])=>setOpened(previous=>{const required=new Set(['',...paths]);return new Set([...Array.from(previous).filter(path=>!required.has(path)).slice(-(256-required.size)),...required]);});
  const treeElement = useRef<HTMLDivElement>(null);
  const [treeScroll, setTreeScroll] = useWorkspaceState('folders/top', 0,readingId);
  const [treeHeight, setTreeHeight] = useState(600);
  const folderAnchor = useRef<{ path: string; offset: number } | undefined>(undefined);
  const [error, setError] = useState<string>();
  const [graphRetry, setGraphRetry] = useState(0);

  // The folder this tree lists: the session's checkout, or the checkout chosen in the picker.
  const browsingRoot = workspace?.root;
  // An embed pane reads captured sessions only (a returning tab is refused the listing): it shows what the session touched.
  const diskMode = source?.kind === 'daemon' && !isEmbedded() && !!readingId && !readingId.includes('+') && !!workspace?.approved && !!browsingRoot;
  const [focusRefresh,setFocusRefresh]=useState(0);
  useEffect(()=>{const focus=()=>setFocusRefresh(value=>value+1);window.addEventListener('focus',focus);return()=>window.removeEventListener('focus',focus);},[]);
  const listingRefresh=projection.observationCount+focusRefresh+rootRefresh+(accessRevision??0);
  const listings=useFolderListings(readingId,diskMode,opened,listingRefresh);
  const placed=useMemo(()=>placeEvidence(files??[],fileRoots,sessionRoot??projection.workspaceRoot),[files,fileRoots,sessionRoot,projection.workspaceRoot]);
  const view=useMemo(()=>evidenceView(placed,diskMode?browsingRoot:undefined),[placed,diskMode,browsingRoot]);
  const presentOnDisk=usePresentPaths(readingId,diskMode,view.local,listingRefresh);
  const missing=useMemo(()=>missingItems(view,presentOnDisk),[view,presentOnDisk]);
  const find=useFolderFind(readingId,diskMode&&!touchedOnly,query);
  const qualify=(path:string)=>checkoutId&&checkoutPrefix?`${checkoutPrefix}/${path}`:path;
  // A bundle has no folder to list; its captured repository index is what it has.
  const bundleIndex=source?.kind!=='daemon'&&graph&&graph.temporal!=='recording-files-only'?graph.nodes.map(node=>node.path):undefined;

  const isGraphLoading = !graph && !error && source?.kind === 'daemon' && !diskMode;
  const rootListing=listings.get('');
  const isListing=diskMode&&(!rootListing||rootListing.state==='loading'&&!rootListing.entries.length);
  const graphWait = useWaitNotice({
    waiting: isGraphLoading||isListing,
    firstTime: true,
    quietMessage: 'Reading repository files…',
    longMessage: 'Reading this folder for the first time. This can take a moment; leave the window open.',
  });
  useLayoutEffect(() => {
    const viewer = document.querySelector<HTMLElement>('.viewer');
    if (!viewer || !modern || narrow) return;
    // Minimised, Files gives its width to the stage (Yash, 3 Nov: a small screen can give the work the whole width).
    viewer.style.setProperty('--files-rail', shown ? `${readingWidth + 34*interfaceScale}px` : `${24*interfaceScale}px`);
    return () => { viewer.style.removeProperty('--files-rail'); };
  }, [modern, narrow, readingWidth, shown, interfaceScale]);
  useEffect(() => {
    // The map still needs its own index; Files no longer builds from it.
    if (graph || !source || !id) return;
    let active = true; setError(undefined);
    const epoch=accessEpoch?.current;
    void source.graph(readingId!).then(g => {
      const state = useApp.getState();
      if (active && epoch===accessEpoch?.current && !state.graph && state.source === source && state.recordingId === id && (state.checkoutId ?? id) === readingId && state.recording?.workspaceRoot === sessionRoot) useApp.setState({ graph: g });
    }).catch(e => { if (active && !diskMode) setError(e.message); });
    return () => { active = false; };
  }, [source, id, readingId, sessionRoot, graph, graphRetry, accessRevision]);

  const tree = useMemo((): ExplorerRow[] => {
    const q = query.trim().toLowerCase();
    const missingMatches = () => missing.filter(item => item.label.toLowerCase().includes(q) || item.evidence.toLowerCase().includes(q)).map((item): ExplorerRow => ({ path: item.path, name: item.label, depth: 0, parent: '', folder: false, kind: 'file', evidence: item.evidence, missing: true, metadata: 'Not on disk', description: item.description }));
    if (diskMode) {
      if (q && !touchedOnly) {
        const rows = find.paths.map((path): ExplorerRow => ({ path, name: path, depth: 0, parent: '', folder: false, kind: 'file', evidence: view.marks.get(path) }));
        if (find.pending && find.query === query.trim() && !rows.length) rows.push({ path: '\u0000searching', name: 'Searching…', depth: 0, parent: '', folder: false, note: 'loading' });
        if (!find.pending && (find.partial || find.limited)) rows.push({ path: '\u0000partial', name: find.limited ? `First ${rows.length} matches · refine the search` : 'Search stopped early · open folders to browse the rest', depth: 0, parent: '', folder: false, note: 'truncated' });
        // Files this session touched in other checkouts still answer a search, under their branch.
        const marked = new Set(view.marks.values());
        const elsewhere = placed.filter(file => file.group.onDisk === 'present' && !marked.has(file.evidence) && `${file.relative} ${file.evidence}`.toLowerCase().includes(q)).map((file): ExplorerRow => ({ path: `\u0000elsewhere/${file.evidence}`, name: file.relative, depth: 0, parent: '', folder: false, kind: 'file', evidence: file.evidence, elsewhere: true, metadata: file.group.branch ?? file.group.label, description: `${file.relative} · touched in ${file.group.branch ?? file.group.label} · ${file.group.root}` }));
        return [...rows, ...elsewhere, ...missingMatches()];
      }
      if (touchedOnly) {
        const here = view.local.filter(path => presentOnDisk.get(path) !== false && (!q || path.toLowerCase().includes(q)));
        const rows = q ? here.map((path): ExplorerRow => ({ path, name: path, depth: 0, parent: '', folder: false, kind: 'file', evidence: view.marks.get(path) })) : pathRows(here.map(path => ({ path, evidence: view.marks.get(path)! })), opened, { folders: view.folders });
        if (q) return [...rows, ...missingMatches()];
        appendMissing(rows, opened, missing);
        return rows;
      }
      if (isListing) return [];
      return diskRows(listings, opened, { marks: view.marks, folders: view.folders, drafts: developerWorkspace ? draftFiles : [], missing });
    }
    if (bundleIndex) {
      const marks = new Map(placed.filter(file => file.group.session).map(file => [file.relative, file.evidence]));
      const all = [...new Set([...bundleIndex, ...marks.keys()])].filter(path => !touchedOnly || marks.has(path));
      if (q) return all.filter(path => path.toLowerCase().includes(q)).sort().map(path => ({ path, name: path, depth: 0, parent: '', folder: false, kind: 'file' as const, evidence: marks.get(path) }));
      return pathRows(all.map(path => ({ path, evidence: marks.get(path) ?? '' })), opened).map(row => row.evidence === '' ? { ...row, evidence: undefined } : row);
    }
    if (q) return placed.filter(file => (file.group.session || file.group.onDisk === 'present') && `${file.relative} ${file.evidence}`.toLowerCase().includes(q)).map((file): ExplorerRow => ({ path: file.evidence, name: file.relative, depth: 0, parent: '', folder: false, kind: 'file', evidence: file.evidence, metadata: file.group.session ? undefined : file.group.branch ?? file.group.label })).concat(missingMatches());
    return touchedRows(placed, opened);
  }, [diskMode, query, touchedOnly, find, view, presentOnDisk, opened, missing, listings, isListing, developerWorkspace, draftFiles, bundleIndex, placed]);

  // The checkout this session worked in, when it is on disk and is not the one shown.
  const workedIn = useMemo(() => {
    if (checkoutId || source?.kind !== 'daemon' || isEmbedded()) return;
    const counts = new Map<string, { files: number; group: (typeof placed)[number]['group'] }>();
    for (const file of placed) if (file.group.onDisk === 'present') counts.set(file.group.root, { files: (counts.get(file.group.root)?.files ?? 0) + 1, group: file.group });
    const own = [...counts.values()].find(item => item.group.session)?.files ?? 0;
    const best = [...counts.values()].filter(item => !item.group.session).sort((a, b) => b.files - a.files)[0];
    const prefix = best && fileRoots.find(root => root.root === best.group.root)?.prefix;
    return best && prefix && best.files > own ? { ...best, prefix } : undefined;
  }, [checkoutId, source?.kind, placed, fileRoots]);

  const [revealedFolder,setRevealedFolder]=useWorkspaceState<string|undefined>('folders/revealed',undefined);
  const pendingFolder=useRef<string|undefined>(undefined);
  const activeReveal=useMemo(()=>workspaceFile?{path:workspaceFile,ancestors:ancestorsOf(workspaceFile)}:undefined,[workspaceFile]);
  const revealSignature=JSON.stringify([workspaceFile,activeReveal]);
  const lastReveal=useRef(''),lastActive=useRef(''),manuallyCollapsed=useRef(false);
  const pendingFile=useRef<string|undefined>(undefined);
  useLayoutEffect(()=>{
    if(lastActive.current!==activeFile){lastActive.current=activeFile;manuallyCollapsed.current=false;}
    if(lastReveal.current===revealSignature)return;
    lastReveal.current=revealSignature;
    pendingFile.current=undefined;
    if(!workspaceFile||!activeReveal||manuallyCollapsed.current)return;
    pendingFile.current=activeReveal.path;
    setQuery('');setTouchedOnly(false);
    openPaths(activeReveal.ancestors);
  },[revealSignature,activeFile,workspaceFile,activeReveal,setOpened,setQuery]);
  /** A captured path's row in this tree: its place on disk here, its Not on disk row, or nothing. */
  const locate=(path:string)=>{
    const location=evidenceLocation(path,fileRoots,sessionRoot??projection.workspaceRoot);
    const here=location&&diskMode?relativeTo(location,browsingRoot):undefined;
    if(here!==undefined&&presentOnDisk.get(here)!==false)return {kind:'here' as const,path:here};
    const lost=missing.find(item=>item.evidence===path);
    return lost?{kind:'missing' as const,path:lost.path}:undefined;
  };
  useEffect(()=>{
    const reveal=(event:Event)=>{
      const path=(event as CustomEvent).detail;if(typeof path!=='string')return;
      const found=locate(path);
      setTouchedOnly(false);
      if(found?.kind==='here'){setQuery('');pendingFile.current=found.path;openPaths(ancestorsOf(found.path));}
      else if(found?.kind==='missing'){setQuery('');pendingFile.current=found.path;openPaths([NOT_ON_DISK_GROUP]);}
      else setQuery(path);
    };
    window.addEventListener('drishya-reveal-captured-file',reveal);return()=>window.removeEventListener('drishya-reveal-captured-file',reveal);
  });
  useEffect(()=>{
    const reveal=(event:Event)=>{
      const path=(event as CustomEvent).detail;
      if(typeof path!=='string')return;
      const location=evidenceLocation(path,fileRoots,sessionRoot??projection.workspaceRoot);
      const here=location&&diskMode?relativeTo(location,browsingRoot):location&&!diskMode?relativeTo(location,sessionRoot??projection.workspaceRoot):undefined;
      if(here===undefined)return;
      pendingFolder.current=here;setRevealedFolder(here);setQuery('');setTouchedOnly(false);
      openPaths([...ancestorsOf(here),here]);
    };
    window.addEventListener('drishya-reveal-prose-folder',reveal);
    return()=>window.removeEventListener('drishya-reveal-prose-folder',reveal);
  });
  const siblingPositions = useMemo(() => {
    const groups = new Map<string, string[]>();
    for (const row of tree) {
      if (row.note) continue;
      const group = groups.get(row.parent) ?? []; group.push(row.path); groups.set(row.parent, group);
    }
    const positions = new Map<string, { position: number; size: number }>();
    for (const group of groups.values()) group.forEach((path, index) => positions.set(path, { position: index + 1, size: group.length }));
    return positions;
  }, [tree]);
  // One continuous scrollbar; a bounded DOM window keeps large repositories cheap.
  const rowHeight = 32*interfaceScale;
  const previousRowHeight = useRef(rowHeight);
  useLayoutEffect(()=>{
    const ratio=rowHeight/previousRowHeight.current;
    previousRowHeight.current=rowHeight;
    if(ratio===1)return;
    if(folderAnchor.current)folderAnchor.current.offset*=ratio;
    const top=treeScroll*ratio;
    if(treeElement.current)treeElement.current.scrollTop=top;
    setTreeScroll(top);
  },[rowHeight]);
  const firstRow = Math.max(0, Math.floor(treeScroll / rowHeight) - 10);
  const lastRow = Math.min(tree.length, firstRow + Math.ceil(treeHeight / rowHeight) + 24);
  const evidence = useFileEvidence(tree.slice(firstRow, lastRow).flatMap(row => !row.folder && row.evidence ? [row.evidence] : []), projection, shown);
  useLayoutEffect(() => {
    const el = treeElement.current;
    if (!el || !shown) return;
    // Hiding the explorer unmounts its scroller, not its retained window state.
    // Restore the real offset before paint so reopening cannot show a blank spacer.
    el.scrollTop = treeScroll; setTreeScroll(el.scrollTop);
    const measure = () => setTreeHeight(el.clientHeight);
    measure();
    const observer = new ResizeObserver(measure); observer.observe(el);
    return () => observer.disconnect();
  }, [shown]);
  useEffect(() => {
    const element = explorer.current;
    if (!narrow || !shown || !element) return;
    const outside = (event: Event) => {
      if (event.composedPath().includes(element) || event.target instanceof Element && event.target.closest('[data-workspace-files-trigger]')) return;
      closeExplorer();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]') || event.target instanceof Element && event.target.closest('.tree-evidence-filter[open], .checkout-picker[open]') || element.querySelector('.checkout-picker[open]')) return;
      if (!element.contains(event.target as Node) && !(event.target instanceof Element && event.target.closest('[data-workspace-files-trigger]'))) return;
      event.preventDefault(); event.stopPropagation(); closeExplorer(true);
    };
    // Enabling reading removes its grant button. Restore focus if it disappeared,
    // but keep a developer's existing folder/search focus during status updates.
    if (!element.contains(document.activeElement)) element.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true });
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape, true);
    return () => { document.removeEventListener('pointerdown', outside, true); document.removeEventListener('focusin', outside); document.removeEventListener('keydown', escape, true); };
  }, [narrow, shown, developerWorkspace, workspace?.approved]);
  useLayoutEffect(() => { treeElement.current?.scrollTo({ top: 0 }); setTreeScroll(0); }, [query, touchedOnly]);
  const treeRows = useRef(0);
  useLayoutEffect(() => {
    const el = treeElement.current; if (!el) return;
    const anchor = folderAnchor.current; folderAnchor.current = undefined;
    // A live update rebuilds the tree with the same rows; only an anchor or a changed row count can move
    // the scroll, so skip the forced layout otherwise (PERF-2).
    const rows = treeRows.current; treeRows.current = tree.length;
    if (!anchor && rows === tree.length) return;
    const index = anchor ? tree.findIndex(row => row.path === anchor.path) : -1;
    const top = index >= 0 ? index * rowHeight - anchor!.offset : el.scrollTop;
    el.scrollTop = Math.max(0, Math.min(top, tree.length * rowHeight - el.clientHeight));
    setTreeScroll(el.scrollTop);
  }, [tree]);
  useLayoutEffect(()=>{
    const path=pendingFolder.current,element=treeElement.current;
    if(!path||!element||!shown)return;
    const index=tree.findIndex(row=>row.path===path);if(index<0)return;
    pendingFolder.current=undefined;
    element.scrollTop=Math.max(0,index*rowHeight-element.clientHeight/3);setTreeScroll(element.scrollTop);
    requestAnimationFrame(()=>element.querySelector<HTMLElement>(`[data-tree-index="${index}"]`)?.focus({preventScroll:true}));
  },[tree,shown,setTreeScroll]);
  useLayoutEffect(()=>{
    const path=pendingFile.current,element=treeElement.current;
    // Wait for the reveal's filter/ancestor updates before consuming it. A search
    // result can already contain the leaf while its full-tree row is offscreen.
    if(!path||!element||!shown||!element.clientHeight||query||touchedOnly||activeReveal?.ancestors.some(parent=>!opened.has(parent)))return;
    const index=tree.findIndex(row=>row.path===path);if(index<0)return;
    pendingFile.current=undefined;
    // Only this scroller moves; scrollIntoView could move the reader/history too.
    if(index*rowHeight<element.scrollTop)element.scrollTop=index*rowHeight;
    else if((index+1)*rowHeight>element.scrollTop+element.clientHeight)element.scrollTop=(index+1)*rowHeight-element.clientHeight;
    setTreeScroll(element.scrollTop);
  },[tree,shown,treeHeight,query,touchedOnly,opened,activeReveal,setTreeScroll]);
  const choose=async(prefix?:string)=>{
    if(!source||!id||switching)return;
    setSwitching(true);setError(undefined);
    try {
      const choice=await workspaceApi.chooseCheckout(id,prefix);
      if(useApp.getState().source!==source||useApp.getState().recordingId!==id)return;
      memory.set('peek/last',useApp.getState().currentFile);
      const target=workspaceMemory(source).session(choice.id);
      setCheckoutContext(id,choice.id);
      useApp.setState({checkoutId:choice.id===id?undefined:choice.id,checkoutRoot:choice.id===id?undefined:choice.root,checkoutPrefix:choice.prefix,graph:undefined,currentFile:target.get('peek/last') as string|undefined,filePanel:undefined});
      window.dispatchEvent(new Event('drishya-checkout-changed'));
    } catch(error){setError((error as Error).message);}
    finally{setSwitching(false);}
  };
  const pickerModel = useMemo(() => source?.kind === 'daemon' ? buildCheckoutPickerModel({ fileRoots, sessionRoot, checkoutPrefix }) : undefined, [source?.kind, fileRoots, sessionRoot, checkoutPrefix]);
  const filteredPicker = useMemo(() => pickerModel ? filterCheckoutOptions(pickerModel.options, pickerQuery) : undefined, [pickerModel, pickerQuery]);
  useEffect(() => { if (!shown) { setPickerOpen(false); setPickerQuery(''); } }, [shown]);
  useLayoutEffect(() => {
    const details = pickerRef.current;
    if (!pickerOpen || !details || !shown) return;
    const fit = () => {
      const summary = details.querySelector<HTMLElement>(':scope > summary')?.getBoundingClientRect();
      if (!summary) return;
      const deskBottom = details.closest<HTMLElement>('.developer-workspace')?.getBoundingClientRect().bottom;
      const composer = document.querySelector<HTMLElement>('.prompt-composer');
      const composerRect = composer && getComputedStyle(composer).visibility !== 'hidden' ? composer.getBoundingClientRect() : undefined;
      const composerLimit = composerRect && composerRect.height > 0 && composerRect.top > summary.bottom + 84 ? composerRect.top - 12 : undefined;
      const bottomLimit = Math.min(window.innerHeight - 16, ...(deskBottom !== undefined ? [deskBottom - 12] : []), ...(composerLimit !== undefined ? [composerLimit] : []));
      const available = Math.max(120, Math.floor(bottomLimit - summary.bottom - 8));
      details.style.setProperty('--checkout-menu-max', `${Math.min(360, available)}px`);
    };
    fit();
    window.addEventListener('resize', fit);
    const composerNode = document.querySelector<HTMLElement>('.prompt-composer');
    const observer = composerNode ? new ResizeObserver(fit) : undefined;
    if (composerNode) observer?.observe(composerNode);
    return () => { window.removeEventListener('resize', fit); observer?.disconnect(); };
  }, [pickerOpen, shown, narrow, developerWorkspace, pickerModel?.showFilter, filteredPicker?.present.length, filteredPicker?.unavailable.length]);
  const rootName = (workspace?.root??capturedRoot)?.replace(/\\/g, '/').split('/').at(-1) ?? 'Session files';
  const renderCheckoutOption = (option: CheckoutPickerOption) => <button type="button" className="btn ghost checkout-option" key={option.key} title={option.root} data-checkout={option.prefix} aria-label={option.accessibleName} aria-description={option.metadata} aria-pressed={pickerModel?.activeKey === option.key} disabled={switching || developerWorkspace || (option.kind === 'worktree' && option.onDisk !== 'present')} onClick={event => { const details = event.currentTarget.closest('details'); if (details) details.open = false; setPickerOpen(false); setPickerQuery(''); void choose(option.prefix); details?.querySelector<HTMLElement>(':scope > summary')?.focus({ preventScroll: true }); }}><span className="checkout-option-head"><span className="checkout-option-name">{option.title}</span>{option.kind === 'session' && <span className="checkout-option-role">Session checkout</span>}</span><small className="checkout-option-meta">{option.metadata}</small></button>;
  const checkoutPicker = pickerModel && filteredPicker && (<details ref={pickerRef} className="desk-options checkout-picker" onToggle={event => { const open = event.currentTarget.open; setPickerOpen(open); if (!open) setPickerQuery(''); else if (pickerModel.showFilter) requestAnimationFrame(() => pickerSearchRef.current?.focus({ preventScroll: true })); }} onKeyDown={event => { const list = pickerListRef.current; const input = pickerSearchRef.current; if (!list) return; const enabled = [...list.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]; if (event.target === input) { if (event.key === 'ArrowDown' && enabled.length) { event.preventDefault(); event.stopPropagation(); enabled[0]!.focus({ preventScroll: true }); } else if (event.key === 'ArrowUp' && enabled.length) { event.preventDefault(); event.stopPropagation(); enabled.at(-1)!.focus({ preventScroll: true }); } } else if (input && event.key === 'ArrowUp' && event.target === enabled[0]) { event.preventDefault(); event.stopPropagation(); input.focus({ preventScroll: true }); } }}>
    <summary aria-label="Choose browsing checkout"><span className="checkout-picker-label">{switching ? 'Switching…' : pickerModel.summaryTitle}</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5z"/></svg></summary>
    <div className="desk-options-body" role="group" aria-label="Recorded checkouts">
      {pickerModel.showFilter && <div className="checkout-picker-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="6" /><path d="m15 15 5 5" /></svg><input ref={pickerSearchRef} type="text" aria-label="Filter recorded checkouts" placeholder="Filter checkouts…" maxLength={200} value={pickerQuery} onChange={e => setPickerQuery(e.target.value)} />{pickerQuery && <button type="button" aria-label="Clear checkout filter" onClick={() => { setPickerQuery(''); pickerSearchRef.current?.focus({ preventScroll: true }); }}>×</button>}</div>}
      <div ref={pickerListRef} className="checkout-picker-list" onFocusCapture={event => { const list = event.currentTarget; const row = (event.target as HTMLElement).closest<HTMLElement>('button'); if (!row || !list.contains(row)) return; if (row.offsetTop < list.scrollTop) list.scrollTop = Math.max(0, row.offsetTop - 4); else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight + 4; }}>
        {filteredPicker.present.map(renderCheckoutOption)}
        {filteredPicker.present.length > 0 && filteredPicker.unavailable.length > 0 && <div className="checkout-picker-divider" role="separator" aria-label="Removed and unavailable checkouts"><span>Unavailable on disk</span></div>}
        {filteredPicker.unavailable.map(renderCheckoutOption)}
        {!filteredPicker.present.length && !filteredPicker.unavailable.length && <p className="checkout-picker-empty" role="status">No matching checkouts</p>}
      </div>
    </div>
  </details>);
  const openRow=(row:ExplorerRow,pin=false)=>{
    if(row.folder||row.note||row.protected||row.kind==='link'||row.kind==='other')return;
    const state=useApp.getState();
    // Workspace asks for access itself, so a file of this folder opens there even while the tree has not yet learnt of an
    // approval: a click in that window must not land on the captured reader instead.
    const unlisted=!diskMode&&!row.missing&&!row.elsewhere&&state.developerWorkspace&&row.evidence?currentWorkspacePath(row.evidence,fileRoots,workspace?.root??capturedRoot):undefined;
    if(unlisted!==undefined){
      if(source&&id)rememberCurrentFileOrigin(source,id,unlisted,row.evidence!);
      if(!pin)window.dispatchEvent(new CustomEvent('drishya-open-workspace-file',{detail:unlisted}));
      return;
    }
    // Not on disk, or no folder to read: what the agent saw is the only material there is.
    if(row.missing||row.elsewhere||!diskMode){if(!pin)state.set({filePanel:row.evidence??row.path,currentFile:undefined,...(narrow?{foldersHidden:true}:{})});return;}
    const currentPath=row.path;
    if(row.evidence&&source&&id)rememberCurrentFileOrigin(source,id,currentPath,row.evidence);
    if(state.developerWorkspace){if(!pin)window.dispatchEvent(new CustomEvent('drishya-open-workspace-file',{detail:currentPath}));}
    else if(modern&&!state.explore){window.dispatchEvent(new CustomEvent('drishya-preview-file',{detail:{path:currentPath,...(pin?{pin:true}:{})}}));if(!pin&&(narrow||innerWidth<=1100))useApp.setState({foldersHidden:true});}
    else if(!pin)state.set({currentFile:checkoutId?qualify(currentPath):currentPath,...(narrow?{foldersHidden:true}:{})});
  };
  const emptyMessage=query?(diskMode&&!touchedOnly?(find.pending?'':'No matching files outside ignored folders'):'No matching files'):touchedOnly?'No file activity':diskMode?(rootListing?.state==='ready'&&!rootListing.entries.length?'This folder is empty':''):'No files touched yet';
  const sessionGone=placed.some(file=>file.group.session&&file.group.onDisk==='removed');
  const caption=!diskMode&&source?.kind==='daemon'&&!query?sessionGone?'This folder is no longer on disk. Files this session touched':'Files this session touched':undefined;
  if (!present) return null;
  return <>{shown && overlay && <div className="files-scrim" aria-hidden="true" onPointerDown={event => { event.preventDefault(); closeExplorer(true); }} />}<aside ref={explorer} style={{width: modern && !narrow ? `${readingWidth}px` : undefined,top: narrow && developerWorkspace ? 'var(--desk-tools-bottom, calc(var(--workspace-header-h, 62px) + 80px))' : undefined}} className="folder-explorer spine" data-reading-access={workspace?.approved?'current':workspace||source?.kind!=='daemon'?'captured':'checking'} data-files-mode={diskMode?'disk':'touched'} aria-label={modern ? 'Repository files' : 'Session folders'}>
    {modern && !narrow && <ReadingResize value={readingWidth} minimum={220*interfaceScale} maximum={maximumWidth} change={pixels=>setWidth(pixels/interfaceScale)} reset={()=>setWidth(260)} label="Resize Files reading space" />}
    <header><div className="folder-root" title={workspace?.root}>{checkoutPicker||rootName}</div><button className="icon-btn" aria-label={document.documentElement.dataset.uiVersion === 'modern' ? 'Minimize files' : 'Minimize folders'} onClick={() => closeExplorer(true)}>{narrow ? <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg> : '‹'}</button></header>

    <div className="ux-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="6" /><path d="m15 15 5 5" /></svg><input aria-label={modern ? 'Find repository files' : 'Find session files'} placeholder={touchedOnly?'Find touched files…':'Find files…'} maxLength={200} value={query} onChange={e => setQuery(e.target.value)} />{query && <button aria-label="Clear file search" onClick={() => setQuery('')}>×</button>}
      <details className="desk-options tree-evidence-filter" data-touched={touchedOnly} onKeyDown={event=>{if(event.key==='Escape'&&event.currentTarget.open){event.preventDefault();event.stopPropagation();event.currentTarget.open=false;event.currentTarget.querySelector('summary')?.focus();}}}>
        <summary aria-label="File filters" title={touchedOnly?'File filters · Touched':'File filters'}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4h14M5 10h10M8 16h4" strokeWidth="1.5"/></svg></summary>
        <div className="tree-evidence-filter-menu">{[{value:false,label:'All files'},{value:true,label:'Touched'}].map(option=><button key={option.label} type="button" aria-pressed={touchedOnly===option.value} onClick={event=>{setTouchedOnly(option.value);const menu=event.currentTarget.closest('details')!;menu.open=false;menu.querySelector('summary')?.focus();}}>{option.label}</button>)}<small>Activity in this session. Badges describe tool calls, not current Git status.</small></div>
      </details>
    </div>
    {source?.kind === 'daemon' && !isEmbedded() && !id?.includes('+') && workspace?.root && !workspace.approved && <div className="workspace-grant-card"><button className="workspace-grant" disabled={approving} onClick={() => {setApproving(true);void approve(document.documentElement.dataset.uiVersion==='modern'&&remember).catch(e => setError(e.message)).finally(()=>setApproving(false));}}>{approving?'Opening workspace…':'Enable workspace reading'}<small>Allow reading this folder to browse it</small></button>{document.documentElement.dataset.uiVersion==='modern'&&<RememberCheckbox checked={remember} disabled={approving} onChange={setRemember} />}</div>}
    {workedIn && <div className="files-worked-in" role="note"><span><small>This session worked in</small><strong title={workedIn.group.root}>{workedIn.group.branch ?? workedIn.group.label}</strong></span><button type="button" className="btn ghost small" disabled={switching||developerWorkspace} onClick={()=>void choose(workedIn.prefix)}>Browse it</button></div>}
    {antigravityWorkspaceUnavailable && <p className="muted small">Workspace unavailable. No workspace metadata could be read from this Antigravity recording.</p>}
    {error && <p className="bad small" role="alert">{error} <button className="btn small" onClick={() => setGraphRetry(n => n + 1)}>Retry file listing</button></p>}
    {caption && tree.length > 0 && <p className="files-caption">{caption}</p>}
    <div ref={treeElement} className="folder-tree virtual-folder-tree" role="tree" aria-label="Workspace files" aria-busy={isListing||find.pending||undefined} onScroll={e => setTreeScroll(e.currentTarget.scrollTop)} onKeyDown={e => {
      if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
      const target = (e.target as HTMLElement).closest<HTMLElement>('[data-tree-index]');
      if (!target || !tree.length) return;
      e.preventDefault();
      const index = Number(target.dataset.treeIndex);
      const row = tree[index];
      if (!row) return;
      if (e.key === 'ArrowRight' && row.folder && !opened.has(row.path) || e.key === 'ArrowLeft' && row.folder && opened.has(row.path)) { target.click(); return; }
      const parent = row.parent;
      const next = e.key === 'ArrowRight' ? row.folder && tree[index + 1]?.depth === row.depth + 1 ? index + 1 : index : e.key === 'ArrowLeft' ? Math.max(0, tree.findIndex(item => item.folder && item.path === parent)) : e.key === 'Home' ? 0 : e.key === 'End' ? tree.length - 1 : Math.max(0, Math.min(tree.length - 1, index + (e.key === 'ArrowDown' ? 1 : -1)));
      const el = treeElement.current!;
      if (next * rowHeight < el.scrollTop) el.scrollTop = next * rowHeight;
      else if ((next + 1) * rowHeight > el.scrollTop + el.clientHeight) el.scrollTop = (next + 1) * rowHeight - el.clientHeight;
      setTreeScroll(el.scrollTop);
      // A virtualized row can unmount and leave focus on the body while the new row commits; a long jump (Home, End
      // in a 10,000-entry folder) can take more than one frame to mount the target, so try a few frames.
      const focusNext = (frames: number, find: () => HTMLElement | null) => {
        const { activeElement, body } = el.ownerDocument;
        const ownsFocus = el.contains(activeElement) || (!target.isConnected && activeElement === body);
        if (!el.isConnected || !ownsFocus) return;
        const row = find();
        if (row) row.focus({ preventScroll: true }); else if (frames > 0) requestAnimationFrame(() => focusNext(frames - 1, find));
      };
      requestAnimationFrame(() => focusNext(30, () => el.querySelector<HTMLElement>(`[data-tree-index="${next}"]`)));
    }}>
      <div aria-hidden="true" style={{ height: firstRow * rowHeight }} />
      {tree.slice(firstRow, lastRow).map((row, i) => {
        const index = firstRow + i, indent = { paddingLeft: (8 + Math.min(row.depth, 12) * 12)*interfaceScale, height: rowHeight, minHeight: rowHeight };
        if (row.note) return <div key={row.path} className="tree-note" data-note={row.note} role="treeitem" aria-disabled="true" aria-level={row.depth + 1} tabIndex={-1} data-tree-index={index} style={indent}><span className="folder-disclosure" aria-hidden="true" /><span className="tree-note-text">{row.name}</span></div>;
        const spine = row.folder ? undefined : row.evidence ?? (diskMode && !row.missing ? qualify(row.path) : bundleIndex ? row.path : undefined);
        const description = row.draft ? row.description ?? 'Local draft; file not created on disk.' : [rowDescription(row), fileEvidenceDescription(row.evidence ? evidence.get(row.evidence) : undefined, row.folder ? row.activity : undefined)].filter(Boolean).join(' · ') || undefined;
        return <button className={`${row.folder ? 'folder-row' : 'spine-file'}${row.dim ? ' is-dim' : ''}${row.missing ? ' is-missing' : ''}${row.protected || row.kind === 'link' ? ' is-inert' : ''}`} role="treeitem" aria-selected={row.path===(workspaceFile?activeReveal?.path:revealedFolder)} aria-label={row.name} aria-description={description} disabled={approving&&!row.folder} aria-level={row.depth + 1} aria-posinset={siblingPositions.get(row.path)?.position} aria-setsize={siblingPositions.get(row.path)?.size} aria-expanded={row.folder ? opened.has(row.path) : undefined} key={row.path} data-tree-index={index} data-tree-path={row.path} data-spine-path={spine} data-file-location={row.missing ? 'missing' : undefined} data-file-kind={row.kind} style={indent} title={row.description ?? (row.folder || !diskMode ? row.path.startsWith('\u0000') ? row.name : row.path : [row.path, rowDescription(row)].filter(Boolean).join(' · '))} onMouseEnter={() => spine && useApp.setState({ hoveredPath: spine })} onMouseLeave={() => useApp.setState({ hoveredPath: undefined })} onClick={() => {
          if (row.folder) {
            if (row.path.startsWith('\u0000checkout:') && !opened.has(row.path)) setRootRefresh(value => value + 1);
            if(opened.has(row.path)){manuallyCollapsed.current=true;pendingFile.current=undefined;}
            folderAnchor.current = { path: row.path, offset: index * rowHeight - (treeElement.current?.scrollTop ?? 0) };
            setOpened(prev => { const next = new Set(prev); next.has(row.path) ? next.delete(row.path) : next.add(row.path); if (next.size > 256) next.delete([...next].find(path => path !== '')!); return next; });
            return;
          }
          openRow(row);
        }} onDoubleClick={()=>openRow(row,true)}><span className="folder-disclosure" aria-hidden="true">{row.folder ? modern ? '›' : opened.has(row.path) ? '⌄' : '›' : ''}</span><FileIcon path={row.folder ? row.name : row.path} folder={row.folder} open={opened.has(row.path)} />{row.metadata?<span className="worktree-root-text" title={row.description}><FileRowName name={row.name} folder={row.folder}/><small className="muted">{row.metadata}</small></span>:<FileRowName name={row.name} folder={row.folder}/>}{row.kind==='link'&&<small className="tree-row-flag" aria-hidden="true">link</small>}{row.count!==undefined&&<small className="muted" aria-hidden="true">{row.count}</small>}<FileEvidenceMarks evidence={row.folder||!row.evidence?undefined:evidence.get(row.evidence)}/></button>;
      })}
      {!tree.length && !antigravityWorkspaceUnavailable && (
        isGraphLoading || isListing ? (
          graphWait.isImmediate ? null : (
            graphWait.isLong
              ? <><FilesWaitCard /><p className="muted small" role="status">{graphWait.message}</p></>
              : <FilesWaitCard />
          )
        ) : emptyMessage ? <p className="muted small">{emptyMessage}</p> : null
      )}
      <div aria-hidden="true" style={{ height: (tree.length - lastRow) * rowHeight }} />
    </div>
  </aside></>;
}

export function CurrentFileReader() {
  const path=useApp(s=>s.currentFile),id=useApp(s=>s.recordingId),explore=useApp(s=>s.explore),inWorkspace=useApp(s=>s.developerWorkspace);
  const checkoutId=useApp(s=>s.checkoutId),prefix=useApp(s=>s.checkoutPrefix),readingId=checkoutId??id;
  const modern=document.documentElement.dataset.uiVersion==='modern';
  const [saved,setSaved]=useWorkspaceState<FilePeekState>('peek/tabs',{files:[]},readingId),[error,setError]=useState('');
  const tabs=useMemo(()=>filePeekState(saved),[saved]);
  const [pendingClose, setPendingClose] = useState<{readingId: string | undefined; path: string; tabs: FilePeekState}>();
  if (pendingClose && (pendingClose.readingId !== readingId || pendingClose.path !== path || inWorkspace || explore)) setPendingClose(undefined);
  const closingTab = pendingClose?.readingId === readingId && pendingClose?.path === path && !inWorkspace && !explore ? pendingClose : undefined;
  const qualify=(next:string)=>prefix&&!/^worktree-[a-f0-9]{10}\//.test(next)?`${prefix}/${next}`:next;
  const select=(next:string)=>{setPendingClose(undefined);useApp.getState().set({currentFile:qualify(next),filePanel:undefined,selectedOp:undefined});};
  const open=(next:string,pin=false)=>{next=qualify(next);const result=openFilePeek(tabs,next,pin);setError(result.error??'');if(result.error)return;setSaved(result.state);select(next);};
  useEffect(()=>{if(modern&&path&&!explore&&!tabs.files.includes(path)&&tabs.preview!==path)setSaved(openFilePeek(tabs,path).state);},[modern,path,explore,tabs]);
  useEffect(()=>{
    const receive=(event:Event)=>{const request=(event as CustomEvent<{path:string;pin?:boolean}>).detail;if(!modern||!id||!request||typeof request.path!=='string')return;open(request.path,request.pin);};
    window.addEventListener('drishya-preview-file',receive);return()=>window.removeEventListener('drishya-preview-file',receive);
  },[modern,id,tabs,prefix]);
  // Keep the selected peek location while the full Workspace owns the screen.
  if(!path||!id||inWorkspace)return null;
  const closeTab=(file:string)=>{const next=closeFilePeek(tabs,file);setError('');if(path===file&&!next.preview&&!next.files.length){setPendingClose({readingId,path,tabs:next});return;}setSaved(next);if(path===file)useApp.setState({currentFile:next.preview??next.files.at(-1)});};
  const dismiss = () => {
    const state = useApp.getState();
    if ((state.checkoutId ?? state.recordingId) !== readingId || state.currentFile !== path || state.developerWorkspace) return;
    if (closingTab) setSaved(closingTab.tabs);
    setPendingClose(undefined);
    state.set({currentFile:undefined});
  };
  return <CurrentDocument key={readingId} id={readingId!} path={path} closing={!!closingTab} dismiss={dismiss} tabs={modern&&!explore?<FilePeekTabs state={tabs} path={path} select={select} pin={file=>open(file,true)} close={closeTab} error={error}/>:undefined}/>;
}
function CurrentDocument({ id, path, tabs,closing,dismiss }: { id: string; path: string;tabs?:ReactNode;closing?:boolean;dismiss?:()=>void }) {
  const memory=useWorkspaceMemory(id);
  const source=useApp(s=>s.source),revision=useApp(s=>s.projection?.observationCount??0);
  const fileRoots=useFileRoots(revision);
  const modern=document.documentElement.dataset.uiVersion==='modern';
  const explore = useApp(s => s.explore);
  const narrow=useNarrowWorkspace();
  const {workspace,approve}=useReadingWorkspace();
  const recordedPath=currentFileOrigin(source,id.split('~')[0]!,path,fileRoots,workspace?.root);
  const projection=useApp(s=>s.projection),target=currentReadingTarget(path,fileRoots,workspace?.root??projection?.workspaceRoot);
  const [granting,setGranting]=useState(false),[grantError,setGrantError]=useState('');
  const [start, setStart] = useEvidenceState('disk/start', 0);
  const current=useCurrentSource(id,target.path??path,workspace?.approved===true&&!!target.path),file=workspace?.approved?current.shown:undefined,error=workspace?.approved?current.error:undefined;
  const peekWait = useWaitNotice({
    waiting: !file && workspace?.approved === true && !error,
    quietMessage: 'Reading current file…',
    longMessage: 'Reading current file from disk. This can take a moment for large files.',
  });
  const [readingVersion, setReadingVersion] = useEvidenceState<string | undefined>('disk/version', undefined);
  const [query, setQuery] = useEvidenceState('disk/query', '');
  const [activeLine, setActiveLine] = useEvidenceState<number | undefined>('disk/line', undefined);
  const [revealRequest,setRevealRequest] = useState(0);
  const [lineInput, setLineInput] = useEvidenceState('disk/lineInput', '');
  const [lineError, setLineError] = useState<string>();
  const [wrap, setWrap] = useEvidenceState('disk/wrap', false);
  const [width, setWidth] = useEvidenceState('disk/width', 1040);
  const [copied, setCopied] = useState('');
  const code = useRef<HTMLDivElement>(null);
  const markdown=/\.(md|markdown)$/i.test(path);
  const [documentMode,setDocumentMode]=useEvidenceState('disk/formatted',true);
  const documentSize=useApp(s=>s.documentSize),documentAllowed=useMemo(()=>!file||documentFits(file,documentSize),[file,documentSize]);
  // A file too large to render opens as its source; a notice is no reason to withhold the content.
  const formatted=markdown&&documentMode&&documentAllowed,oversized=markdown&&documentMode&&!documentAllowed;
  useEvidenceScroll(code, `disk/${formatted?'document':start}`, !!file);
  useEffect(() => { if (file && !readingVersion) setReadingVersion(file.modifiedAt); }, [file, readingVersion]);
  useEffect(() => { setCopied(''); }, [start,file]);
  useEffect(()=>{setLineError(undefined);setCopied('');},[path]);
  const lines = file?.text.split('\n') ?? [];
  const matches = query ? lines.flatMap((line, index) => line.toLowerCase().includes(query.toLowerCase()) ? [index + 1] : []) : [];
  const moveMatch = (direction: 1 | -1) => {
    if (!matches.length) return;
    const current = matches.indexOf(activeLine ?? -1);
    setActiveLine(matches[current < 0 ? direction === 1 ? 0 : matches.length - 1 : (current + direction + matches.length) % matches.length]);
    setRevealRequest(request=>request+1);
  };
  const go = () => {
    const line = Number(lineInput);
    if (!file || !/^\d+$/.test(lineInput) || !Number.isSafeInteger(line) || line < 1 || line > file.totalLines) { setLineError(`Choose a line from 1 to ${file?.totalLines ?? 0}`); return; }
    setLineError(undefined); setActiveLine(line); setRevealRequest(request=>request+1);
  };
  const copy = async () => {
    if (!file) return;
    try { await navigator.clipboard.writeText(file.text); setCopied('Copied file'); }
    catch { setCopied('Copy unavailable · select the text to copy.'); }
  };
  const peek=modern&&!explore;
  const returnToChanges = peek && memory.get('compare/return') === true ? <button className="btn ghost" aria-label="Return to Changes" title="Return to Changes" onClick={() => openChanges()}>← Changes</button> : undefined;
  const refusal=target.reason??currentReadingFailure(error)??currentReadingFailure(grantError);
  if(projection&&!file&&refusal)return <ReadingDialog title={path} closing={closing} close={dismiss??(()=>useApp.setState({currentFile:undefined}))} className="current-file-reader file-peek-reader" modeless floating headerExtra={tabs} headerActions={returnToChanges}><CapturedFileFallback path={recordedPath??path} projection={projection} reason={refusal}/></ReadingDialog>;
  const fileActions=<><button disabled={!target.path||id.includes('~')} className={peek?'btn ghost current-reader-icon':'btn ghost'} aria-label="Open in Workspace" onClick={() => { useApp.getState().set({ developerWorkspace: true, explore: false, ...(peek?{}:{currentFile:undefined}), filePanel: undefined, foldersHidden: false, follow: false }); window.dispatchEvent(new CustomEvent('drishya-open-workspace-file', { detail: path })); }} title={id.includes('~')?'Workspace edits belong to the session checkout; return there to edit.':'Open this current file in Workspace for split views and local drafts'}>{peek?<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/></svg>:'Workspace'}</button><button className="btn ghost current-reader-icon" aria-label="Refresh" title="Refresh current file" disabled={!workspace?.approved||current.busy} onClick={() => void current.refresh()}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M20 12a8 8 0 1 0-2 5"/></svg></button><button className="btn ghost current-reader-icon" aria-label="Agent work on this file" disabled={recordedPath===undefined} title={recordedPath===undefined?"Recorded location unavailable":"Agent work on this file"} onClick={() => {if(recordedPath!==undefined)useApp.getState().set({ currentFile: undefined, filePanel: recordedPath });}}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4v5h5M3 9a9 9 0 1 1 0 7M12 7v5l3 2"/></svg></button>{!narrow&&<FileReadingActions path={recordedPath??path} hideCaptured hideWorkspace compact/>}</>;
  const lineControls=<form className="source-go" onSubmit={e=>{e.preventDefault();go();}}><input aria-label="Go to current source line" placeholder="Line" inputMode="numeric" maxLength={16} value={lineInput} onChange={e=>{setLineInput(e.target.value);setLineError(undefined);}}/><button className="btn ghost small" aria-label="Go to line" disabled={!file}>Go</button><button type="button" className="btn ghost small" aria-label="Wrap lines" aria-pressed={wrap} onClick={()=>setWrap(!wrap)}>Wrap</button><span role="status">{lineError}</span></form>;
  const phoneOptions=<details className="desk-options current-reader-options" onKeyDown={event=>{if(event.key!=='Escape'||!event.currentTarget.open)return;event.preventDefault();event.stopPropagation();event.currentTarget.open=false;event.currentTarget.querySelector<HTMLElement>(':scope>summary')?.focus({preventScroll:true});}}><summary aria-label="Reading options" title="Reading options"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16M9 3v6M15 9v6M9 15v6"/></svg></summary><div>
   <span className="reader-source-context">{file?`${current.candidate?'Retained snapshot':'On disk'} · ${plural(file.totalLines,'line')}${file.redacted?' · secrets redacted':''}`:'Current file not loaded'}</span>
   {!formatted&&workspace?.approved&&lineControls}
   <button className="btn ghost" disabled={!file} onClick={()=>void copy()}>Copy file</button>{fileActions}<FileReadingActions path={recordedPath??path} hideCaptured hideWorkspace/>
   {copied&&<span role="status">{copied}</span>}
  </div></details>;
  return <ReadingDialog title={path} windowId={explore?undefined:'File reader'} resetWindow={()=>setWidth(1040)} closing={closing} close={dismiss??(() => useApp.setState({ currentFile: undefined }))} className={`current-file-reader${modern&&!explore?' file-peek-reader':''}`} modeless={explore||modern} floating={modern&&!explore} headerExtra={tabs} headerActions={peek?<>{returnToChanges}{narrow?phoneOptions:fileActions}</>:undefined} style={explore ? undefined : { width: modern?undefined:`min(${width}px, calc(100vw - 28px))` }}>
    {file && readingVersion && file.modifiedAt !== readingVersion && <p className="small" role="status">This reading location was saved for another file version.</p>}
    {!explore && !modern && <ReadingResize value={width} minimum={640} maximum={1600} change={setWidth} reset={()=>setWidth(1040)} label="Resize current source reading space" fromRight />}
    {!peek&&<div className="current-file-meta"><EvidenceNavigation compact hideEmpty/><span className="tag" title="Checked disk snapshot · not a historical artifact">{current.candidate?'Retained':file?'On disk':'Current file'}</span>{fileActions}</div>}
    {workspace?.approved&&<SourceVersionNotice path={path} versions={current} accept={()=>{current.accept();setActiveLine(undefined);setReadingVersion(undefined);}}/>}
    {markdown&&workspace?.approved&&<div className="current-document-views" role="group" aria-label="Markdown presentation"><button className="btn ghost" aria-pressed={formatted} onClick={()=>setDocumentMode(true)}>Document</button><button className="btn ghost" aria-pressed={!formatted} onClick={()=>setDocumentMode(false)}>Source</button></div>}
    {!formatted&&workspace?.approved&&<div className="current-source-tools"><SourceFind query={query} change={q => { setQuery(q); setActiveLine(undefined); }} matches={matches} activeLine={activeLine} move={moveMatch} label="Find in current source file" scopeLabel="this file" idleLabel="" compact={peek&&narrow} />
      {(!peek||!narrow)&&lineControls}

    </div>}
    {workspace?.approved&&!peek&&<ImportContext path={path} current hideEmpty />}
    {!workspace?<p className="current-reader-access" role="status">Checking workspace access…</p>:!workspace.approved&&<section className="current-reader-access" aria-label="Current file access"><h3>Read current files</h3><p>{workspace.root?`Approve reading in ${workspace.root}.`:'This session recorded no workspace on this machine.'}</p><button className="btn" disabled={granting||!workspace.root} onClick={()=>{setGranting(true);setGrantError('');void approve().catch(error=>setGrantError(error.message)).finally(()=>setGranting(false));}}>{granting?'Approving…':'Approve current-file reading'}</button>{grantError&&<p role="alert">{grantError}</p>}</section>}
    {error && <p className="bad" role="alert">{error} <button className="btn" onClick={() => void current.refresh()}>Retry current source</button></p>}
    {!file ? workspace?.approved&&!error&&(peekWait.isImmediate?null:peekWait.isLong?<><ReaderWaitCard /><p className={`muted wait-notice-long`} role="status">{peekWait.message}</p></>:<ReaderWaitCard />) : <>{oversized&&<p role="status" className="document-limit-note">{documentLimitMessage(documentSize)} Showing the source.</p>}<div key={formatted?'document':'source'} ref={code} id={peek?'current-file-peek-source':undefined} role={peek?'tabpanel':undefined} className={`current-file-code ${formatted?'desk-markdown':`source-reading${wrap?' wrap-source':''}`}`} tabIndex={0} aria-label={formatted?`Rendered document ${path}`:`Source ${path}`}>{formatted?<Markdown text={file.text} document/>:<WholeSource text={file.text} path={path} viewport={code} wrap={wrap} matches={new Set(matches)} activeLine={activeLine} revealLine={activeLine} revealRequest={revealRequest}/>}</div><footer><span title={`Current file version: ${file.modifiedAt}`}>{peek?(current.candidate?'Retained snapshot · ':'On disk · '):''}{plural(file.totalLines,'line')}{file.redacted ? ' · secrets redacted' : ''}</span><button className="btn ghost" onClick={() => void copy()}>Copy file</button><span role="status">{copied}</span></footer></>}
  </ReadingDialog>;
}

/** Distance from the top of the offset-parent chain, ignoring CSS transforms (unlike getBoundingClientRect). */
export function layoutTop(element: HTMLElement): number {
  let top = 0;
  for (let current: HTMLElement | null = element; current; current = current.offsetParent as HTMLElement | null) top += current.offsetTop;
  return top;
}
export function PromptComposer() {
  const source = useApp(s => s.source);
  const id = useApp(s => s.recordingId);
  const recording = useApp(s => s.recording);
  const connection = useApp(s => s.connection);
  const projection = useApp(s => s.projection);
  const { workspace, controller, submitting, error: connectionError, approve, refresh, submit, inspect, acknowledged, acknowledge } = useSessionWorkspace();
  // One question, one home: the panel below answers a request only while its history card is not on screen.
  const questionsInHistory = useQuestionPresence(s => s.shown);
  // 'auto' collapses an idle composer to its pill so it never covers the newest work; the person's own open/close choice always wins.
  const [choice,setChoice]=useWorkspaceState<'auto'|'open'|'closed'>('composer/choice','auto');
  const now = useNowText();
  const liveNow = now && ['running', 'asking', 'working'].includes(now.tone) ? now : undefined;
  const harnessName = recording?.harness === 'codex' ? 'Codex' : recording?.harness === 'claude-code' ? 'Claude Code' : recording?.harness ?? 'Native harness';
  const hasOpenQuestion = (liveNow?.tone === 'asking') || (projection?.operations.some(op => op.status === 'running' && isQuestionTool(op.tool)) ?? false);
  const isTerminalQuestionWaiting = hasOpenQuestion && (!controller?.runId || !controller?.inputRequests?.length);
  useEffect(()=>{if(controller?.inputRequests?.length)setChoice('open');},[controller?.inputRequests?.[0]?.id]);
  const [options, setOptions] = useState<TurnOptions>({});
  useEffect(() => { setOptions({}); }, [id]);
  const [prompt, updatePrompt] = useState(() => source && id ? promptDrafts(source).get(id) : '');
  const setPrompt = (text: string) => { if (source && id) promptDrafts(source).set(id, text); updatePrompt(text); };
  useEffect(() => { const changed = () => { if (source && id) { setChoice('open'); updatePrompt(promptDrafts(source).get(id)); requestAnimationFrame(() => input.current?.focus({ preventScroll: true })); } }; window.addEventListener('drishya-composer-draft', changed); return () => window.removeEventListener('drishya-composer-draft', changed); }, [source, id]);
  const exclusive=!!acknowledged, setExclusive=(value:boolean)=>acknowledge?.(value);
  const [remember,setRemember]=useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const element = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const focusPrompt = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.key !== 'Enter' || !event.shiftKey || !(event.ctrlKey || event.metaKey) || event.altKey || busy) return;
      const state = useApp.getState(), target = event.target;
      if (source?.kind !== 'daemon' || !id || id.includes('+') || state.screen !== 'viewer' || state.developerWorkspace || state.explore) return;
      if ([...document.querySelectorAll<HTMLElement>('dialog[open],[role="dialog"],[role="menu"],.desk-options[open],.workspace-menu[open],.permission-policy[open]')].some(node => node.getClientRects().length > 0)) return;
      // Editors and other fields own their chords. Inside our textarea this
      // shortcut only focuses/expands; it never inserts a line or submits.
      if (target instanceof Element && target.closest('input,textarea,[contenteditable],.cm-editor,.monaco-editor') && !element.current?.contains(target)) return;
      const node = element.current;
      if (!node || !node.getClientRects().length || getComputedStyle(node).visibility === 'hidden') return;
      event.preventDefault();
      document.documentElement.removeAttribute('data-ui-press');
      setChoice('open');
      requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
    };
    window.addEventListener('keydown', focusPrompt);
    return () => window.removeEventListener('keydown', focusPrompt);
  }, [source, id, busy]);
  const [confirmSend, setConfirmSend] = useState(false);
  const [attachments, setAttachments] = useState<PromptAttachment[]>([]);
  // Idle means nothing to send and nothing asking for the person; any request, run, failure or draft opens it.
  const needsAttention = !!controller?.inputRequests?.length || isTerminalQuestionWaiting || ['connecting', 'running', 'approval', 'failed'].includes(controller?.state ?? '') || !!error || !!controller?.error;
  const collapsed = choice === 'closed' || (choice === 'auto' && !prompt.trim() && !attachments.length && !needsAttention);
  const prepareCollapse = useSurfaceReflow(element, collapsed, id);
  const attachmentRef = useRef(attachments); attachmentRef.current = attachments;
  useEffect(()=>{if(!attachments.length)return;const warn=(e:BeforeUnloadEvent)=>{e.preventDefault();e.returnValue='';};window.addEventListener('beforeunload',warn);return()=>window.removeEventListener('beforeunload',warn);},[attachments.length]);
  const [preview, setPreview] = useState<PromptAttachment>();
  const rejectedFiles = useRef<File[]>([]);
  const [canRetryFiles, setCanRetryFiles] = useState(false);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [addPointer, setAddPointer] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (!addOpen) return;
    const fit = () => {
      const node = element.current;
      if (node) node.style.setProperty('--attachment-menu-height', `${Math.max(32, node.getBoundingClientRect().top - 16)}px`);
    };
    fit(); window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [addOpen]);
  useEffect(() => {
    if (!addOpen) return;
    const dismiss = (event: Event) => { if (!(event.target instanceof Element) || !event.target.closest('.composer-add, .composer-add-menu')) { setAddPointer(event.type === 'pointerdown'); setAddOpen(false); } };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); setAddPointer(false); setAddOpen(false); element.current?.querySelector<HTMLButtonElement>('.composer-add')?.focus({ preventScroll: true }); } };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', dismiss, true); document.removeEventListener('focusin', dismiss); document.removeEventListener('keydown', escape); };
  }, [addOpen]);
  const queuedFiles = useRef(0);
  const fileQueue = useRef(Promise.resolve());
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; rejectedFiles.current = []; }; }, []);
  const attach = async (files: File[]) => {
    if (!files.length) return;
    if (busy || controller && ['connecting', 'running', 'approval'].includes(controller.state)) { setError('Wait for the current turn, then attach the files again. They were not added.'); return; }
    if (files.length + queuedFiles.current + attachmentRef.current.length > 32) { setError('Select at most 32 files, including files being prepared.'); return; }
    queuedFiles.current += files.length;
    setLoadingFiles(true); setError(undefined); setAddOpen(false); setConfirmSend(false);
    const task = fileQueue.current.then(async () => {
      if (!active.current) return;
      try {
        const items = await promptFiles(files, attachmentRef.current);
        if (!active.current) return;
        attachmentRef.current = items; setAttachments(items);
        // A later successful selection must not erase an earlier rejected batch.
        rejectedFiles.current = rejectedFiles.current.filter(file => !files.includes(file));
        setCanRetryFiles(rejectedFiles.current.length > 0);
      } catch (e) {
        if (active.current) { rejectedFiles.current = files; setCanRetryFiles(true); setError((e as Error).message); }
      } finally {
        queuedFiles.current -= files.length;
        if (active.current) setLoadingFiles(queuedFiles.current > 0);
      }
    });
    fileQueue.current = task;
    await task;
  };
  useEffect(()=>{
    const receive=(event:Event)=>{
      const detail=(event as CustomEvent).detail;
      if(detail?.source!==source||detail?.id!==id||!Array.isArray(detail.files)||!detail.files.every((file:unknown)=>file instanceof File))return;
      if(busy||controller&&['connecting','running','approval'].includes(controller.state)){setError('Wait for the current turn, then prepare the file request again. Its attachment was not added.');return;}
      void attach(detail.files);
    };
    window.addEventListener('drishya-composer-files',receive);
    return()=>window.removeEventListener('drishya-composer-files',receive);
  },[source,id,busy,controller?.state]);
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    const fit = () => {
      node.style.overflowY = 'hidden';
      node.style.height = 'auto';
      const style = getComputedStyle(node);
      // scrollHeight excludes borders; rounding otherwise leaves a needless one-pixel scrollbar.
      const required = node.scrollHeight + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth) + 1;
      // UI-28: the Modern box grows with the prompt up to 40 % of the window (at most 240 px), then scrolls inside; the older box stays at 88 px.
      const limit = document.documentElement.dataset.uiVersion === 'modern' ? Math.max(88, Math.min(240, Math.floor(innerHeight * 0.4))) : 88;
      node.style.height = `${Math.min(limit, Math.ceil(required))}px`;
      node.style.overflowY = required > limit ? 'auto' : 'hidden';
      node.toggleAttribute('data-scrolls', required > limit);
    };
    fit();
    let width = node.clientWidth;
    const resize = new ResizeObserver(() => {
      if (node.clientWidth !== width) { width = node.clientWidth; fit(); }
    });
    resize.observe(node);
    window.addEventListener('resize', fit);
    return () => { resize.disconnect(); window.removeEventListener('resize', fit); };
  }, [prompt]);
  useLayoutEffect(() => {
    const node = element.current;
    const viewer = node?.closest<HTMLElement>('.viewer');
    if (!node || !viewer) return;
    // Absolute approval/queue surfaces sit outside the composer's border box.
    // Reserve their actual raised extent too, without feeding it back into the
    // composer's own size constraints or changing the user's follow preference.
    const observed = new Set<Element>();
    const measure = () => {
      // UI-28b/28c: the gap other surfaces reserve is a fixed token, the box at rest (composer.css gives the open box that minimum height).
      // It does not depend on whether the box is open, how long the prompt is, or what else sits in the box: a long prompt, the setup row,
      // an attachment strip or a confirmation grow the box over the history, and collapsing to the pill or opening again moves nothing
      // else. Only the composer animates.
      const tokens = getComputedStyle(viewer);
      // The build writes lengths in rem (the interface scales with the viewport), so tokens are read with their unit.
      const rootSize = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const length = (value: string) => parseFloat(value) * (value.trim().endsWith('rem') ? rootSize : 1);
      const rest = length(tokens.getPropertyValue('--composer-rest')) || 134;
      // The setup content (enable, connect the CLI) has a fixed height (composer.css; it scrolls inside) and is part of the box's resting
      // height while it is there, open or collapsed, so collapsing and opening never changes the reserved space. The extras that come and
      // go with typing (growth, attachments, confirmation) are not.
      const part = node.querySelector<HTMLElement>('.composer-setup');
      const setupHeight = part ? (parseFloat(getComputedStyle(part).height) || 0) + 8 : 0;
      viewer.style.setProperty('--composer-gap', `${rest + setupHeight + 24}px`);
      // Layout offsets, not bounding rectangles: useSurfaceReflow scales this node (and so the approval inside it) for 200 ms,
      // and a scaled rectangle would store only a fraction of the real raised extent with nothing to remeasure afterwards.
      const top = layoutTop(node);
      let raised = 0;
      for (const surface of node.querySelectorAll<HTMLElement>('.native-turn-details, .queued-input-receipts')) {
        if (!observed.has(surface)) { observer.observe(surface); observed.add(surface); }
        if (!surface.getClientRects().length) continue;
        // UI-32b: keep receipt clearance constant across Follow toggles so history padding and Toolbox never shift.
        raised = Math.max(raised, top - layoutTop(surface));
      }
      viewer.style.setProperty('--composer-raised-gap', `${Math.ceil(raised)}px`);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    const children = new MutationObserver(measure);
    // A receipt's visibility is an inline style that follows the Follow switch; it changes neither size nor children.
    children.observe(node, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden', 'data-waiting'] });
    measure();
    return () => { observer.disconnect(); children.disconnect(); viewer.style.removeProperty('--composer-gap'); viewer.style.removeProperty('--composer-raised-gap'); };
  }, [source, id]);
  if (source?.kind !== 'daemon' || !id || id.includes('+')) return source?.kind === 'bundle' && id ? <QueuedInputs standalone/> : null;
  const running = controller && ['connecting', 'running', 'approval'].includes(controller.state);
  const promptBytes = utf8Bytes(prompt);
  const overLimit = promptBytes > PROMPT_BYTES;
  const sizeNote = promptSizeNote(promptBytes, { count: attachments.length, bytes: attachments.reduce((sum, item) => sum + attachmentBytes(item), 0) });
  const unavailable = !!connectionError || connection !== 'connected';
  const cannotSend = busy || loadingFiles || queuedFiles.current > 0 || !prompt.trim() || overLimit || unavailable || !workspace?.approved || !controller?.available;
  // AUDIT-1 (5 Nov): a disabled Send said only "Send prompt"; it now names the first thing it waits for.
  const sendWaits = sendWaitReason({ unavailable, approved: !!workspace?.approved, cliAvailable: !!controller?.available, overLimit, sending: busy, attaching: loadingFiles || queuedFiles.current > 0, hasPrompt: !!prompt.trim() });
  const statusLabel = unavailable ? 'Connection unavailable' : submitting ? 'Sending…' : busy ? 'Working' : !controller ? 'Checking…' : !controller.available ? 'CLI unavailable' : !workspace?.approved ? 'Workspace access required' : controller.state === 'failed' ? 'Turn failed' : controller.state === 'stopped' ? 'Stopped by you' : controller.inputRequests?.length ? 'Needs an answer' : controller.state === 'approval' ? 'Needs approval' : controller.state === 'connecting' ? 'Connecting…' : controller.state === 'running' ? controller.phase === 'thinking' ? 'Thinking…' : 'Working' : 'Ready';
  // Watching needs no permission, so the live line may replace a state that only invites setup.
  const quietStatus = statusLabel === 'Ready' || statusLabel === 'Workspace access required';
  // UI-28: a person reads the composer's status only when something is happening or wrong. 'Ready', 'Checking…' and the setup states say
  // nothing here (setup has its own row), and the line "replied 3 m ago" / "live" is not shown: only open work or a question to the person.
  const calm = quietStatus || statusLabel === 'Checking…' || statusLabel === 'CLI unavailable';
  const stateText = quietStatus && liveNow ? liveNow.text : calm ? '' : statusLabel;
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError(undefined);
    try { await fn(); await refresh(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const modern = document.documentElement.dataset.uiVersion === 'modern';
  const settingsModels = controller?.settings?.models ?? [];
  // UI-43: Claude Code lists its own "default" model; choosing it is the same as no override, so Drishya adds no second Default.
  const nativeDefault = settingsModels.find(model => model.id === 'default');
  const reported = controller?.settings?.model;
  // A connected Claude turn reports the resolved id ("claude-opus-5-5"), which is not one of its menu entries; keep the menu's own name then.
  const modelId = options.model ?? (reported && (settingsModels.some(model => model.id === reported) || !nativeDefault) ? reported : nativeDefault?.id);
  const modelEfforts = settingsModels.find(model => model.id === modelId)?.efforts ?? [];
  const modelLabel = settingsModels.find(model => model.id === modelId)?.name ?? modelId ?? 'Default model';
  const permissions = controller?.settings?.permissions ?? [];
  const currentPermission = nativeCurrentPermission(recording?.harness, controller?.settings?.sandbox);
  const permissionId = options.permission ?? currentPermission;
  const permissionChoice = permissionId ? permissionLabel(permissionId) : undefined;
  // An explicit choice is always passed, even when it matches the last report: a connected Codex turn reports its own sandbox, which a later resume may not keep.
  const choosePermission = (id: string | undefined) => { setOptions({ ...options, permission: id }); setConfirmSend(false); };
  const connectionSetup = <>      {!workspace?.approved && <><button className="btn" disabled={busy || !workspace?.root} onClick={() => void act(()=>approve(modern&&remember))}>Enable this workspace</button>{modern&&<RememberCheckbox checked={remember} disabled={busy} onChange={setRemember} />}</>}
      {controller && !controller.available && <details className="cli-setup" open><summary>Connect your {recording?.harness === 'codex' ? 'Codex' : 'Claude Code'} CLI</summary>{recording?.harness === 'codex' ? <><p>In a terminal, install and sign in:</p><code>npm install -g @openai/codex</code><code>codex login</code><p>If the command is not found, reopen the terminal or use <code>npx @openai/codex login</code>. Drishya also checks standard Windows installations automatically.</p></> : <p>Install the native Claude Code CLI and sign in using its terminal client.</p>}<button type="button" onClick={() => void refresh()}>Check again</button></details>}
</>;
  const nativeOptions = <>      <details className="permission-policy native-options"><summary>{modern ? <><svg className="native-options-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/></svg><span>Connection & permissions</span></> : <>{options.model ?? controller?.settings?.model ?? 'Native settings'} · {controller?.settings?.permission ?? 'Native policy'}</>}</summary><div className="native-options-menu">{modern && connectionSetup}<small title={workspace?.root}>Target: {workspace?.root ?? 'Workspace unavailable'} · recording {id.slice(-8)}</small><small>Native settings describe the last reported policy; the harness validates permissions when connecting.</small>
        <button disabled={!!running || busy || !workspace?.approved} onClick={() => inspect && void act(inspect)}>Read native settings</button>
        {!!controller?.settings && <><small>{controller.settings.scope === 'connected-session' ? 'Connected session' : 'Workspace defaults'} · {controller.settings.permission ?? 'Policy reported after connecting'}{controller.settings.sandbox && ` · ${controller.settings.sandbox}`}</small>
          <label>Model<select disabled={!!running || busy} value={options.model ?? ''} onChange={e => { setOptions(e.target.value ? { model: e.target.value } : {}); setConfirmSend(false); }}><option value="">Use native default</option>{controller.settings.models.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}</select></label>
          <label>Effort<select disabled={!!running || busy} value={options.effort ?? ''} onChange={e => { setOptions({ ...options, effort: e.target.value || undefined }); setConfirmSend(false); }}><option value="">Use native default</option>{controller.settings.models.find(model => model.id === (options.model ?? controller.settings?.model))?.efforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}</select></label>
        </>}
        <small>Each Allow once applies only to its native request. Full access and global settings remain in the native CLI.</small>
      </div></details></>;
  if (recording?.harness === 'antigravity') return <div className="prompt-composer open composer-readonly" role="status">Read-only: Antigravity cannot be steered from Drishya</div>;
  if (workspace && !workspace.root) return <section ref={element} className="prompt-composer open composer-readonly" aria-label="Harness prompt"><div><strong>{recording?.harness === 'codex' ? 'Codex' : 'Claude Code'} recording</strong><span>Read-only here · no workspace path was recorded.</span></div><button className="btn ghost" onClick={() => { location.hash = ''; useApp.setState({ screen: 'home', playing: false }); }}>Choose session</button></section>;
  return <section ref={element} className={`prompt-composer open${modern ? ' modern-native-composer' : ''}${modern && collapsed?' composer-minimized':''}`} aria-label="Harness prompt" aria-keyshortcuts="Control+Shift+Enter Meta+Shift+Enter">
    {modern && <button type="button" className="composer-minimize" data-now={collapsed&&liveNow?liveNow.tone:undefined} title={collapsed&&liveNow?liveNow.basis:statusLabel} aria-label={collapsed?'Expand prompt':'Minimize prompt'} aria-expanded={!collapsed} onClick={()=>{prepareCollapse();setChoice(collapsed?'open':'closed');if(collapsed)requestAnimationFrame(()=>input.current?.focus({preventScroll:true}));}}><span data-surface-label={collapsed?'':undefined}>{collapsed?isTerminalQuestionWaiting?'Answer waiting in terminal':controller?.inputRequests?.length?'Answer waiting':controller?.state==='approval'?'Approval waiting':unavailable?'Connection unavailable':error||controller?.error||controller?.state==='failed'?'Needs attention':running?'Agent working…':controller&&!controller.available?'CLI unavailable':liveNow?liveNow.text:'Ask your agent…':'⌄'}</span></button>}
    {modern && collapsed && running && <button type="button" className="composer-mini-stop" aria-label="Stop turn" title="Stop this turn" disabled={busy} onClick={() => void act(() => workspaceApi.stop(id, controller.runId!))}><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1" /></svg></button>}
    {modern ? <div className="modern-composer-top"><div className="modern-composer-target"><span className="modern-composer-identity" title={`${workspace?.root ?? 'Workspace unavailable'}\nRecording: ${id}`}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5Z" /></svg></span><span className="modern-composer-location" title={workspace?.root}><span>{workspace?.root?.replace(/\\/g, '/').split('/').at(-1) ?? 'Checking workspace…'}</span></span></div>{stateText&&<span role="status" className="modern-composer-state" data-now={quietStatus&&liveNow?liveNow.tone:undefined} title={quietStatus&&liveNow?liveNow.basis:statusLabel}>{stateText}</span>}</div> : <>
    <div className="composer-target"><span title={`${workspace?.root ?? 'Workspace unavailable'}\nRecording: ${id}`}><strong>{recording?.harness === 'codex' ? 'Codex' : recording?.harness === 'claude-code' ? 'Claude Code' : recording?.harness ?? 'Native harness'}</strong><span className="composer-workspace">{workspace?.root?.replace(/\\/g, '/').split('/').at(-1) ?? 'Selected session'}</span><code>{id.slice(-8)}</code></span><small role="status">{statusLabel}</small></div></>}

      {!modern && connectionSetup}
      {modern && (!workspace?.approved || (controller && !controller.available)) && <div className="composer-setup" role="group" aria-label="Connect this session">{!workspace?.approved && <p>Enable this workspace to send prompts from here.</p>}{connectionSetup}</div>}
      <input hidden ref={fileInput} type="file" multiple aria-label="Choose prompt files" onChange={e => { void attach([...e.currentTarget.files ?? []]); e.currentTarget.value = ''; }} />
      <input hidden ref={folderInput} type="file" multiple {...{ webkitdirectory: '' }} aria-label="Choose prompt folder" onChange={e => { void attach([...e.currentTarget.files ?? []]); e.currentTarget.value = ''; }} />
      <form onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }} onDrop={e => { if (e.dataTransfer.files.length) { e.preventDefault(); void attach([...e.dataTransfer.files]); } }} onSubmit={e => { e.preventDefault(); if (running || cannotSend) return; if (!exclusive) { setConfirmSend(true); return; } setConfirmSend(false); void act(async () => { await submit(prompt, exclusive, attachments, options); setPrompt(''); attachmentRef.current = []; setAttachments([]); setPreview(undefined); rejectedFiles.current = []; setCanRetryFiles(false); setConfirmSend(false); }); }}>
        {isTerminalQuestionWaiting && (
          <div className="composer-terminal-notice" role="note">
            <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5">
              <circle cx="8" cy="8" r="6" />
              <path d="M8 7v4M8 5v.01" />
            </svg>
            <span>This question is waiting in your {harnessName} terminal. To answer agent questions directly here in Drishya, send your prompts from this composer.</span>
          </div>
        )}
        {!!attachments.length && <div className="prompt-attachments" aria-label="Prompt attachments">{attachments.map((a, index) => <span className="attachment-chip" key={`${index}/${a.name}`} title={a.name}>{a.type === 'image' && <img alt={`Preview ${a.name}`} src={`data:${a.mime};base64,${a.data}`} />}<button type="button" className="attachment-preview" onClick={() => setPreview(a)} aria-label={`Preview attachment ${a.name}`}>{a.name}</button><button type="button" className="attachment-remove" disabled={!!running || busy || loadingFiles} aria-label={`Remove attachment ${a.name}`} onClick={() => { attachmentRef.current = attachmentRef.current.filter((_, i) => i !== index); setAttachments(attachmentRef.current); if (preview === a) setPreview(undefined); setConfirmSend(false); }}>×</button></span>)}</div>}
        <textarea ref={input} aria-label="Prompt for selected harness session" placeholder={isTerminalQuestionWaiting ? `Answer the current question in your ${harnessName} terminal, or draft your next prompt…` : running ? 'Draft your next prompt…' : document.documentElement.dataset.uiVersion === 'modern' ? 'Ask your agent to build, investigate, or continue…' : 'Ask your agent…'} rows={1} aria-invalid={overLimit || undefined} aria-describedby="prompt-size-status" onPaste={e => { const files = pastedFiles(e.clipboardData); if (files.length) { e.preventDefault(); void attach(files); } }} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} value={prompt} maxLength={65_536} disabled={busy} onChange={e => { setPrompt(e.target.value); setConfirmSend(false); }} />
      <small id="prompt-size-status" className={sizeNote.over ? 'bad' : sizeNote.quiet ? 'sr-only' : 'muted'} role={sizeNote.over ? 'alert' : undefined}>{sizeNote.text}</small>
        <div className="composer-actions">{modern ? <div className="modern-composer-input-tools">
          <ComposerMenu label="Attach" className="composer-attach" disabled={!!running || busy || loadingFiles} title="Attach images, files or a folder" trigger={<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>} items={[
            { key: 'files', label: 'Images or files', hint: 'PNG, JPEG, WebP, GIF or text · paste or drop works too', select: () => fileInput.current?.click() },
            { key: 'folder', label: 'Folder contents', hint: 'Up to 32 files in total', select: () => folderInput.current?.click() },
          ]} />
          {controller && <ComposerMenu label="Model" className="composer-model" disabled={!!running || busy} title="Model for the next prompt" trigger={<><span>{modelLabel}</span><svg className="composer-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg></>} items={[
            ...(nativeDefault ? [] : [{ key: 'default', label: 'Default', hint: settingsModels.find(model => model.id === controller.settings?.model)?.name, checked: !options.model, select: () => { setOptions({ permission: options.permission }); setConfirmSend(false); } }]),
            ...settingsModels.map(model => ({ key: model.id, label: model.name, hint: model.description, checked: model === nativeDefault ? !options.model : options.model === model.id, select: () => { setOptions({ ...(model === nativeDefault ? {} : { model: model.id }), permission: options.permission }); setConfirmSend(false); } })),
            ...(settingsModels.length ? [] : [{ key: 'load', label: 'Load model list', hint: workspace?.approved ? `Asks ${recording?.harness === 'codex' ? 'Codex' : 'Claude Code'} which models it offers` : 'Enable this workspace first', disabled: !workspace?.approved || !inspect, select: () => inspect && void act(inspect) }]),
          ]} />}
          {!!modelEfforts.length && <ComposerMenu label="Reasoning effort" className="composer-effort" disabled={!!running || busy} title="Reasoning effort for the next prompt" trigger={<><span>{options.effort ?? 'Default effort'}</span><svg className="composer-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg></>} items={[
            { key: 'default', label: 'Default', checked: !options.effort, select: () => { setOptions({ ...options, effort: undefined }); setConfirmSend(false); } },
            ...modelEfforts.map(effort => ({ key: effort, label: effort, checked: options.effort === effort, select: () => { setOptions({ ...options, effort }); setConfirmSend(false); } })),
          ]} />}
          {!!permissions.length && <ComposerMenu label="Permissions" className={`composer-permission${permissionChoice?.danger ? ' is-bypass' : ''}`} disabled={!!running || busy} title={permissionChoice?.danger ? `${permissionChoice.label}: ${harnessName} will not ask before edits or commands in the next prompt` : `${harnessName} permission mode for the next prompt`} trigger={<>{permissionChoice?.danger && <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.75 2.75 3.9v3.6c0 3 2.2 5.6 5.25 6.75 3.05-1.15 5.25-3.75 5.25-6.75V3.9Z" /><path d="M8 5.25v3.25m0 2.25v.01" /></svg>}<span>{permissionChoice?.label ?? 'Permissions'}</span><svg className="composer-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg></>} items={[
            ...(currentPermission ? [] : [{ key: 'native', label: 'As configured', hint: `${harnessName} uses its own settings`, checked: !options.permission, select: () => choosePermission(undefined) }]),
            ...permissions.map(mode => { const shown = permissionLabel(mode.id); return { key: mode.id, label: shown.label, hint: mode.allowed ? mode.description ?? shown.hint : `Not allowed by your ${harnessName} settings`, checked: permissionId === mode.id, disabled: !mode.allowed, tone: shown.danger ? 'danger' as const : undefined, select: () => choosePermission(mode.id) }; }),
          ]} />}
        </div> : <button type="button" className="composer-add" aria-label="Add files or folders" aria-expanded={addOpen} disabled={!!running || busy || loadingFiles} onClick={e => { setAddPointer(e.detail > 0); setAddOpen(!addOpen); }}>+</button>}{loadingFiles && <small role="status">Preparing files…</small>}{running ? <button type="button" disabled={busy} onClick={() => void act(() => workspaceApi.stop(id, controller.runId!))} aria-label="Stop turn" className="stop-turn" title="Stop this turn"><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1" /></svg>{modern && <span>Stop</span>}</button> : <button type="submit" className="send-prompt" aria-label="Send prompt" title={cannotSend ? sendWaits : 'Send prompt'} disabled={cannotSend}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 15V5m-4 4 4-4 4 4" /></svg></button>}</div>
        {!modern && <div className="composer-add-menu" hidden={!addOpen} data-pointer-menu={addPointer ? '' : undefined}><button type="button" onClick={() => fileInput.current?.click()}>Files or images</button><button type="button" onClick={() => folderInput.current?.click()}>Folder contents</button><small>Text/code and PNG, JPEG, WebP, GIF · 32 files maximum. Paste screenshots or drop files here. Text secrets are scrubbed; check images before sending.</small></div>}
        {confirmSend && <div className="send-confirmation" role="group" aria-label="Confirm session access"><label><input type="checkbox" checked={exclusive} onChange={e => setExclusive(e.target.checked)} /> This session is idle in other clients</label><small>Finish any turn in another client before sending here.</small><button type="submit" disabled={!exclusive || cannotSend}>Confirm and send</button><button type="button" onClick={() => { setConfirmSend(false); setExclusive(false); }}>Cancel</button></div>}
      </form>
      {!modern && nativeOptions}
      {canRetryFiles && <button className="btn ghost small" disabled={loadingFiles || busy || !!running} onClick={() => void attach(rejectedFiles.current)}>Retry rejected files</button>}
      {preview && <ReadingDialog title={`Attachment: ${preview.name}`} close={() => setPreview(undefined)} className="attachment-preview-dialog"><p className="muted">Prepared locally · not sent. Text is redacted by the server before submission; inspect images for secrets.</p>{preview.type === 'image' ? <img alt={preview.name} src={`data:${preview.mime};base64,${preview.data}`} style={{ maxWidth: '100%', maxHeight: '65vh', objectFit: 'contain' }} /> : <><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight:'60dvh',overflow:'auto' }}>{preview.data}</pre></>}</ReadingDialog>}

      <QueuedInputs/>
      <div className="native-turn-details">
      {(error || connectionError || controller?.error) && <p className="bad small" role="alert">{error ?? connectionError ?? controller?.error}{connectionError && <button className="btn ghost small" disabled={busy} onClick={() => void act(refresh)}>Retry native connection</button>}</p>}
      {controller?.promptRedacted && <p className="muted small">Detected secrets were removed before sending this prompt.</p>}
      {controller?.inputRequests?.filter(request=>!questionsInHistory.has(request.id)).map(request=><NativeQuestions key={`${controller.runId}/${request.id}`} request={request} busy={busy||connection!=='connected'} answer={async answers=>{await workspaceApi.answer(id,controller.runId!,request.id,answers);void refresh().catch(()=>undefined);}} stop={async()=>{await workspaceApi.stop(id,controller.runId!);void refresh().catch(()=>undefined);}}/>)}
      {controller?.approvals.map(p => <NativeApproval key={p.id} request={p} busy={busy} decide={allow=>void act(()=>workspaceApi.decide(id,controller.runId!,p.id,allow))}/>)}
      </div>
  </section>;
}
