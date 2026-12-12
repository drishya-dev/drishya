import { useState } from 'react';
import './capture-retry.css';
import { workspaceApi } from '../api.ts';
import { useApp } from '../state.ts';

/**
 * #603: where Drishya writes down its own failures (crashes, stalls, lock waits) on this computer. The log is local and
 * redacted; nothing sends it anywhere. Opening its folder is the only action, so a person can attach it to a report.
 */
export function DiagnosticsSetting() {
  const local = useApp(s => s.source)?.kind === 'daemon';
  const folder = useApp(s => s.config)?.logDir;
  const [state, setState] = useState<'idle' | 'opening' | 'failed'>('idle');
  if (!local || !folder) return null;
  const open = async () => {
    setState('opening');
    try { setState((await workspaceApi.openLogFolder()).opened ? 'idle' : 'failed'); }
    catch { setState('failed'); }
  };
  return <div className="setting-row diagnostics-setting">
    <span>Diagnostics log<small>Crashes, stalls and lock waits Drishya noticed, kept on this computer with secrets redacted. Nothing is sent anywhere. <span className="mono" title={folder}>{folder}</span></small></span>
    <button type="button" className="btn" disabled={state === 'opening'} onClick={() => void open()}>{state === 'opening' ? 'Opening…' : 'Open log folder'}</button>
    {state === 'failed' && <p role="alert" className="muted small">No file manager could be opened. The log is in the folder shown.</p>}
  </div>;
}
