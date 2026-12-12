import { useState } from 'react';
import './stop-setting.css';
import { workspaceApi } from '../api.ts';
import { promptDrafts } from '../lib/prompt-drafts.ts';
import { workspaceDrafts } from '../lib/workspace-drafts.ts';
import { useApp } from '../state.ts';
import { ReadingDialog } from './ProductShell.tsx';

/**
 * #598: ends the local server from the signed-in page, after a confirmation. A replay bundle has no server to stop. The
 * page then drops its data source, so nothing keeps reconnecting, and shows the stopped state instead of a failure.
 */
export function StopDrishyaSetting() {
  const source = useApp(s => s.source);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (source?.kind !== 'daemon') return null;
  const drafts = confirm && (promptDrafts(source).hasDrafts() || workspaceDrafts(source).hasChanges());
  const stop = async () => {
    setBusy(true); setError(undefined);
    try {
      await workspaceApi.shutdown();
      useApp.setState({ screen: 'stopped', source: undefined, settingsOpen: false, playing: false });
    } catch (e) {
      setError((e as Error).message); setBusy(false);
    }
  };
  return <>
    <div className="setting-row stop-setting">
      <span>Stop Drishya<small>Ends the local server. Your sessions stay on this computer; <code>drishya serve</code> starts it again.</small></span>
      <button type="button" className="btn" onClick={() => { setError(undefined); setConfirm(true); }}>Stop Drishya…</button>
    </div>
    {confirm && <ReadingDialog title="Stop Drishya?" className="stop-confirm" dismissible={!busy} close={() => { if (!busy) setConfirm(false); }}>
      <p>The local server ends and this page disconnects. Your agents keep working, and Drishya reads what they did when you start it again.</p>
      <p className="muted small">A prompt you sent from Drishya that is still running is stopped too.{drafts ? ' Unsent text in this page is lost.' : ''}</p>
      {error && <p role="alert" className="small bad">Drishya was not stopped: {error}</p>}
      <div className="stop-confirm-actions"><button type="button" className="btn" data-dialog-focus disabled={busy} onClick={() => setConfirm(false)}>Cancel</button><button type="button" className="btn" disabled={busy} onClick={() => void stop()}>{busy ? 'Stopping…' : 'Stop Drishya'}</button></div>
    </ReadingDialog>}
  </>;
}
