import {surfaceMotion,watchSurfaceMotion} from '../lib/surface-motion.ts';
import { useEffect,useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { screenRun, type ScreenRun, type ScreenStep } from '@drishya/scene';
import type { OperationImage } from '@drishya/contracts';
import { useApp } from '../state.ts';
import { useNow } from '../lib/now-store.ts';
import { omittedReason } from '../lib/omitted-image.ts';
import './screen-view.css';

const MAX_PLAY_GAP_MS = 2500, MIN_PLAY_GAP_MS = 600;

/** The recorded computer-use run: from the daemon over the whole recording when it can, else from the operations in hand (offline bundles). */
export function useScreenRun(enabled: boolean) {
  const source = useApp(s => s.source);
  const recordingId = useApp(s => s.recordingId);
  const replayStep = useApp(s => s.mode === 'replay' ? s.step : undefined);
  const projection = useApp(s => s.projection);
  const revision = useApp(s => s.historyPage?.scene.total ?? s.projection?.timeline.length ?? 0);
  const [remote, setRemote] = useState<{ key: string; run?: ScreenRun; error?: string }>();
  const key = `${recordingId}/${replayStep ?? 'end'}/${revision}`;
  const local = useMemo(() => enabled && !source?.screen && projection ? screenRun(projection.operations) : undefined, [enabled, source, projection]);
  useEffect(() => {
    if (!enabled || !source?.screen || !recordingId) return;
    let current = true;
    const timer = setTimeout(() => {
      source.screen!(recordingId, replayStep).then(run => { if (current) setRemote({ key, run }); }, (error: Error) => { if (current) setRemote({ key, error: error.message }); });
    }, replayStep === undefined ? 0 : 250);
    return () => { current = false; clearTimeout(timer); };
  }, [enabled, source, recordingId, replayStep, key]);
  if (local) return { run: local };
  // A newer answer replaces an older one; until it arrives the older run stays on screen rather than flashing empty.
  return { run: remote?.run, error: remote?.error, loading: !remote };
}

/** Session-menu entry: only when the run has at least one captured frame. */
export function ScreenEntry({ menuOpen }: { menuOpen: boolean }) {
  const { run } = useScreenRun(menuOpen);
  if (!run?.frames) return null;
  return <button type="button" className="btn ghost screen-entry" onClick={event => {
    event.currentTarget.closest('details.workspace-menu')?.removeAttribute('open');
    useApp.setState({ screenView: {} });
  }}>Screen · {run.frames} {run.frames === 1 ? 'frame' : 'frames'}</button>;
}

/** Mounted once in the viewer so the strip and the session menu open the same reader. */
export function ScreenHost() {
  const open = useApp(s => s.screenView);
  return open ? <ScreenView intent={open} opId={open.opId} onClose={() => useApp.setState({ screenView: undefined })}/> : null;
}

const SIZE_UNITS = ['B', 'KB', 'MB'];
const bytesLabel = (bytes?: number) => { if (bytes === undefined) return ''; let n = bytes, i = 0; while (n >= 1024 && i < 2) { n /= 1024; i++; } return `${i ? n.toFixed(1) : n} ${SIZE_UNITS[i]}`; };
const clip = (value: string, n: number) => value.length > n ? `${value.slice(0, n)}…` : value;

function describe(step: ScreenStep): string {
  const at = step.point ? ` at ${Math.round(step.point[0])}, ${Math.round(step.point[1])}` : '';
  switch (step.gesture) {
    case 'screenshot': return 'Screenshot';
    case 'zoom': return step.region ? `Zoom into ${step.region.map(Math.round).join(', ')}` : 'Zoom';
    case 'click': return `Click${at}`;
    case 'double-click': return `Double click${at}`;
    case 'triple-click': return `Triple click${at}`;
    case 'right-click': return `Right click${at}`;
    case 'hover': return `Move pointer${at}`;
    case 'drag': return step.from && step.point ? `Drag ${Math.round(step.from[0])}, ${Math.round(step.from[1])} to ${Math.round(step.point[0])}, ${Math.round(step.point[1])}` : 'Drag';
    case 'scroll': return `Scroll ${step.scroll?.direction ?? ''}${step.scroll?.amount !== undefined ? ` ${step.scroll.amount}` : ''}${at}`.replace(/\s+/g, ' ').trim();
    case 'type': return step.text !== undefined ? `Type “${clip(step.text, 120)}”` : 'Type';
    case 'key': return step.text !== undefined ? `Key ${clip(step.text, 60)}` : 'Key';
    case 'wait': return step.waitSeconds !== undefined ? `Wait ${step.waitSeconds} s` : 'Wait';
    case 'scroll-to': return step.ref ? `Scroll element ${step.ref} into view` : 'Scroll an element into view';
    default: return step.action.replace(/_/g, ' ');
  }
}
const UNPLACED: Record<NonNullable<ScreenStep['unplaced']>, string> = {
  'no-position': 'No position was recorded.',
  'element-only': 'Targets an element, not a position, so nothing is drawn.',
  'no-frame': 'No earlier frame was recorded to place it on.',
  'result-frame': 'This image is the result of the action; its position belongs to the previous frame.',
  'outside-frame': 'The recorded position lies outside the frame, so nothing is drawn.',
  'frame-size-unknown': 'The frame size was not recorded, so the position is not drawn.',
  'frame-size-differs': 'The recorded frame size does not match the stored image, so the position is not drawn.',
};
const SHORT: Record<string, string> = { screenshot: 'shot', zoom: 'zoom', click: 'click', 'double-click': '2×', 'triple-click': '3×', 'right-click': 'right', drag: 'drag', hover: 'move', scroll: 'scroll', type: 'type', key: 'key', wait: 'wait', 'scroll-to': 'scroll', other: '·' };

function gapLabel(ms: number | undefined): string | undefined {
  if (ms === undefined || ms < 5000) return;
  const minutes = Math.round(ms / 60000);
  return minutes < 1 ? `${Math.round(ms / 1000)} s later` : minutes < 90 ? `${minutes} min later` : `${(ms / 3600000).toFixed(1)} h later`;
}
const gapBefore = (steps: readonly ScreenStep[], i: number) => {
  const a = steps[i - 1]?.time, b = steps[i]?.time;
  if (!a || !b) return undefined;
  const ms = Date.parse(b) - Date.parse(a);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
};

/** A cross-fade only between frames of the same shape; a different window size just fades in. */
const sameShape = (a?: OperationImage, b?: OperationImage) => !!(a?.width && a.height && b?.width && b.height) && Math.abs(a.width / a.height - b.width / b.height) < 0.02;

function useImageUrl() {
  const source = useApp(s => s.source);
  const recordingId = useApp(s => s.recordingId);
  return (image?: OperationImage) => image?.sha && source?.imageUrl && recordingId ? source.imageUrl(recordingId, image.sha) : undefined;
}

export function ScreenView({ opId, onClose,intent }: { opId?: string; onClose: () => void;intent?:unknown }) {
  const { run, error } = useScreenRun(true);
  const imageUrl = useImageUrl();
  const decodedFrame = useRef<{url:string;image:OperationImage}|undefined>(undefined);
  const dialog = useRef<HTMLDialogElement>(null);
  const transition=useRef<ReturnType<typeof surfaceMotion>|undefined>(undefined);
  const requestClose=()=>{transition.current?.close(()=>dialog.current?.close());};
  useLayoutEffect(()=>{if(transition.current?.closing){if(!dialog.current?.open)dialog.current?.showModal();transition.current.open();}},[intent]);
  const live = useApp(s => s.recording?.live === true);
  const replaying = useApp(s => s.mode === 'replay');
  const active = useNow(s => !!s.view?.mark);
  const steps = run?.steps ?? [];
  const [choice, setChoice] = useState<number>();
  const [full, setFull] = useState(false);
  const [playing, setPlaying] = useState(false);
  const last = steps.length - 1;
  const lastFrame = (() => { for (let i = last; i >= 0; i--) if (steps[i]!.image) return i; return last; })();
  const wanted = opId ? steps.findIndex(s => s.operationId === opId) : -1;
  // Until the reader moves, it shows the step it was opened on, else the newest frame; a live run keeps following the end.
  const [pinned, setPinned] = useState(false);
  const index = Math.max(0, Math.min(last, choice ?? (wanted >= 0 ? wanted : lastFrame)));
  const step = steps[index];
  const followingLatest = !pinned && wanted < 0;
  const shownIndex = followingLatest ? lastFrame : index;
  // Watching a journal does not imply current agent activity.
  const showFollowLabel = !opId && followingLatest && !replaying && !playing;
  const followLabel = live && active ? 'following live' : 'latest recorded frame';
  const shown = steps[shownIndex];
  const go = (next: number) => { setPinned(true); setChoice(Math.max(0, Math.min(last, next))); };

  useEffect(() => {const node=dialog.current!;node.showModal();transition.current=surfaceMotion(node,'dialog',undefined,true);transition.current.open(true);const unwatch=watchSurfaceMotion(()=>transition.current?.finishImmediately());return()=>{unwatch();transition.current?.dispose();};}, []);
  // Playback follows captured timestamps with long gaps capped; it never reveals a step the run does not yet hold.
  useEffect(() => {
    if (!playing) return;
    if (shownIndex >= last) { setPlaying(false); return; }
    const gap = gapBefore(steps, shownIndex + 1);
    const timer = setTimeout(() => { setPinned(true); setChoice(shownIndex + 1); }, Math.max(MIN_PLAY_GAP_MS, Math.min(MAX_PLAY_GAP_MS, gap ?? 1000)));
    return () => clearTimeout(timer);
  }, [playing, shownIndex, last, steps]);

  // The strip keeps the current cell in view without moving the page.
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => { strip.current?.querySelector('[aria-current="step"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [shownIndex]);
  // The trail ends at the step shown; keep that end in view when the list is taller than its room.
  const trailEl = useRef<HTMLElement>(null);
  useEffect(() => { const el = trailEl.current; if (el) el.scrollTop = el.scrollHeight; }, [shownIndex]);

  // The reader owns the keyboard while it is open. A document listener, because focus can be nowhere inside it
  // (the dialog is first shown empty and its controls arrive with the run).
  const onKey = useRef<(event: KeyboardEvent) => void>(undefined);
  onKey.current = event => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    const k = event.key;
    if (k === 'ArrowRight' || k === 'ArrowDown') go(shownIndex + 1);
    else if (k === 'ArrowLeft' || k === 'ArrowUp') go(shownIndex - 1);
    else if (k === 'Home') go(0);
    else if (k === 'End') go(last);
    else if (k === ' ' && !(event.target as HTMLElement | null)?.closest('button')) setPlaying(p => !p);
    else if (k === 'f' || k === 'F') setFull(v => !v);
    else return;
    event.preventDefault();
  };
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKey.current?.(event);
    document.addEventListener('keydown', listener);
    return () => document.removeEventListener('keydown', listener);
  }, []);

  if (!shown || !step) {
    return <dialog ref={dialog} className="screen-view" aria-label="Screen view" onClose={()=>{if(!dialog.current?.open)onClose();}} onCancel={event=>{event.preventDefault();event.stopPropagation();requestClose();}}>
      <div className="screen-bar"><span>Screen</span><button type="button" onClick={requestClose}>Close</button></div>
      <p className="screen-empty" role="status">{error ? `The screen run could not be loaded: ${error}` : run ? 'No computer-use steps were recorded in this session.' : 'Loading screen steps…'}</p>
    </dialog>;
  }

  const frameStep = shown.frame !== undefined ? steps[shown.frame] : undefined;
  const image = frameStep?.image;
  const url = imageUrl(image);
  const gap = gapLabel(gapBefore(steps, shownIndex));
  const frameNote = !frameStep ? 'No frame recorded yet' : shown.image ? 'Frame returned by this step' : `No new frame recorded · showing step ${shown.frame! + 1}`;
  const ratio = image?.width && image.height ? { aspectRatio: `${image.width} / ${image.height}` } : undefined;
  // UI-8 (Yash, 3 Nov): what the agent did to reach this screen, the recorded steps since the previous frame, up to this one.
  // The frame shown is the one this step's tab last returned (screen.ts), so the trail starts after that frame and keeps to that tab.
  const sameTab = (s: ScreenStep) => s === shown || s.tab === undefined || shown.tab === undefined || s.tab === shown.tab;
  let after = shown.image ? -1 : shown.frame ?? -1;
  if (shown.image) for (let i = shownIndex - 1; i >= 0; i--) if (steps[i]!.image && sameTab(steps[i]!)) { after = i; break; }
  const reached = steps.slice(after + 1, shownIndex + 1).filter(sameTab);
  const earlier = Math.max(0, reached.length - 12), trail = reached.slice(earlier), since = steps.indexOf(reached[0] ?? shown);
  return <dialog ref={dialog} className={`screen-view${full ? ' full' : ''}`} aria-label="Screen view" onClose={()=>{if(!dialog.current?.open)onClose();}} onCancel={event=>{event.preventDefault();event.stopPropagation();requestClose();}}
    onClick={event => { if (event.target === dialog.current) requestClose(); }}>
    <div className="screen-bar">
      <span className="screen-title">Screen</span>
      <span className="screen-count" aria-live="polite">Step {shownIndex + 1} of {steps.length}{showFollowLabel ? ` · ${followLabel}` : ''}{run?.truncated ? ` · newest ${steps.length} of ${run.total}` : ''}</span>
      <span className="screen-spacer"/>
      <button type="button" aria-label="Previous step" disabled={shownIndex === 0} onClick={() => go(shownIndex - 1)}>‹</button>
      <button type="button" aria-pressed={playing} disabled={shownIndex >= last && !playing} onClick={() => { if (!playing && shownIndex >= last) return; setPlaying(p => !p); }}>{playing ? 'Pause' : 'Play'}</button>
      <button type="button" aria-label="Next step" disabled={shownIndex >= last} onClick={() => go(shownIndex + 1)}>›</button>
      <button type="button" aria-pressed={full} title="Full window (F)" onClick={() => setFull(v => !v)}>{full ? 'Window' : 'Full window'}</button>
      <button type="button" onClick={requestClose}>Close</button>
    </div>
    <div className="screen-body">
    <div className="screen-stage">
      {url && image ? <Frame key={url} url={url} image={image} ratio={ratio} step={shown} previous={decodedFrame.current?.url!==url&&sameShape(decodedFrame.current?.image,image)?decodedFrame.current?.url:undefined} onReady={()=>{decodedFrame.current={url,image};}}/>
        : <div className="screen-missing" role="status" style={ratio}>{image ? `Image not retained${image.omitted ? `: ${omittedReason(image)}` : ''}${image.width && image.height ? ` · recorded ${image.width}×${image.height}` : ''}${image.bytes ? ` · ${bytesLabel(image.bytes)}` : ''}` : 'No frame recorded yet'}</div>}
    </div>
    <section ref={trailEl} className="screen-trail" aria-label="How the agent reached this screen">
      <h3>To reach this screen</h3>
      {earlier > 0 && <button type="button" className="screen-trail-earlier" onClick={() => go(since)}>{earlier} earlier {earlier === 1 ? 'step' : 'steps'}</button>}
      <ol>{trail.map(s => { const i = steps.indexOf(s); return <li key={s.id}><button type="button" aria-current={i === shownIndex ? 'step' : undefined} className={s.status === 'error' ? 'failed' : undefined} onClick={() => go(i)}><small>{i + 1}</small><span>{describe(s)}</span>{s.status === 'error' && <em>failed</em>}</button></li>; })}</ol>
    </section>
    </div>
    <div className="screen-caption">
      <strong>{describe(shown)}</strong>
      {shown.status === 'error' && <span className="screen-fail">Failed</span>}
      {shown.status === 'running' && <span>Running</span>}
      {gap && <span title="Time before this step in the recording; playback shortens long gaps">{gap}</span>}
    </div>
    <div className="screen-meta">
      <span>{frameNote}</span>
      {shown.context?.title && <span title={shown.context.url}>{shown.context.title}</span>}
      {shown.context?.url && <span className="screen-url" title={shown.context.url}>{shown.context.url}</span>}
      {shown.unmatchedImages ? <span>This batch returned {shown.unmatchedImages} {shown.unmatchedImages === 1 ? 'image' : 'images'} that cannot be matched to its actions one by one; open the operation to see them.</span> : null}
      {shown.unplaced && !shown.marker && shown.unplaced !== 'no-position' && <span>{UNPLACED[shown.unplaced]}</span>}
      <button type="button" className="screen-link" onClick={() => { dialog.current?.close(); useApp.getState().select(shown.operationId); }}>Open operation</button>
    </div>
    <div className="screen-strip" ref={strip} role="listbox" aria-label="Steps">
      {steps.map((s, i) => {
        const thumb = s.image ? imageUrl(s.image) : undefined;
        return <button type="button" role="option" key={s.id} className={`screen-cell${s.image ? ' frame' : ''}${s.status === 'error' ? ' failed' : ''}`} aria-selected={i === shownIndex} aria-current={i === shownIndex ? 'step' : undefined}
          aria-label={`Step ${i + 1}: ${describe(s)}`} title={`${i + 1} · ${describe(s)}`} tabIndex={i === shownIndex ? 0 : -1} onClick={() => go(i)}>
          {thumb ? <img src={thumb} alt="" loading="lazy" decoding="async"/> : <span>{s.image ? 'no image' : SHORT[s.gesture]}</span>}
          <small>{i + 1}</small>
        </button>;
      })}
    </div>
  </dialog>;
}

/** One captured screenshot with the recorded action drawn on it at its recorded position; the previous frame fades out beneath. */
function Frame({ url, image, step, previous, ratio, onReady }: { url: string; image: OperationImage; step: ScreenStep; previous?: string; ratio?: CSSProperties; onReady:()=>void }) {
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [leaving, setLeaving] = useState(previous);
  // A timer is not evidence that new pixels are available. Keep the old image
  // until the requested bitmap decodes, then use the existing finite fade.
  useEffect(() => { if (!leaving || !ready) return; if(!useApp.getState().motion||matchMedia('(prefers-reduced-motion: reduce)').matches){setLeaving(undefined);return;} const t = setTimeout(() => setLeaving(undefined), 220); return () => clearTimeout(t); }, [leaving,ready]);
  const m = step.marker;
  const origin = m ? { transformOrigin: `${m.x * 100}% ${m.y * 100}%` } : undefined;
  if (failed) return <div className="screen-missing" role="status" style={ratio}>The image could not be loaded.</div>;
  return <div className="screen-frame">
    {leaving && <img className="screen-leaving" style={{animation:ready?undefined:'none'}} src={leaving} alt="" aria-hidden="true"/>}
    <img className="screen-image" style={{...origin,visibility:ready?undefined:'hidden',animation:ready?undefined:'none'}} src={url} alt={`Screen · ${image.width && image.height ? `${image.width}×${image.height}` : 'size not recorded'}`} width={image.width} height={image.height} decoding="async" onLoad={event=>{const node=event.currentTarget;void node.decode().then(()=>{if(node.isConnected){setReady(true);onReady();}},()=>{if(node.isConnected)setFailed(true);});}} onError={() => setFailed(true)}/>
    {!ready&&<div className="screen-missing" role="status" style={leaving||image.width&&image.height?{position:'absolute',inset:0}:ratio}>Loading recorded frame{leaving?' · previous frame retained':''}…</div>}
    {ready&&m && <Mark step={step} x={m.x} y={m.y} fromX={m.fromX} fromY={m.fromY}/>}
  </div>;
}

function Mark({ step, x, y, fromX, fromY }: { step: ScreenStep; x: number; y: number; fromX?: number; fromY?: number }) {
  const at = { left: `${x * 100}%`, top: `${y * 100}%` } as CSSProperties;
  return <>
    {step.gesture === 'drag' && fromX !== undefined && fromY !== undefined && <>
      <svg className="screen-drag" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><line x1={fromX * 100} y1={fromY * 100} x2={x * 100} y2={y * 100} vectorEffect="non-scaling-stroke"/></svg>
      <span className="screen-mark start" style={{ left: `${fromX * 100}%`, top: `${fromY * 100}%` }} aria-hidden="true"/>
    </>}
    <span className={`screen-mark ${step.gesture}`} data-direction={step.scroll?.direction} style={at} aria-hidden="true"/>
  </>;
}
