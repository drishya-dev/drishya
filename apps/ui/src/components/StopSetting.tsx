import { useEffect, useState } from 'react';
import './stop-setting.css';
import { HttpError, workspaceApi } from '../api.ts';
import { useApp } from '../state.ts';
import { ReadingDialog } from './ProductShell.tsx';

/**
 * #598 (0.2.1): Settings → About stops this Drishya, after a confirmation. Shown only when the server says this sign-in may
 * (a full page on a Drishya the CLI started; never a remembered pane or an agent app's pane). The server ends itself once it
 * has replied, as `drishya stop` asks it to; the page then says Drishya stopped and how to start it again.
 * The sign-in can change while the page is open: an agent pane opened in the same browser replaces the full page's cookie. So
 * the row asks the server again each time it opens, and a refused stop (403) takes the row away and says how to get it back.
 */
const keepStoppable = (stoppable: boolean) => useApp.setState(s => ({ config: s.config && { ...s.config, stoppable } }));

export function StopSetting() {
  const source = useApp(s => s.source), local = source?.kind === 'daemon';
  const stoppable = useApp(s => s.config)?.stoppable === true;
  const [asking, setAsking] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [refused, setRefused] = useState(false);
  useEffect(() => {
    if (!local || !source) return;
    let live = true;
    source.config().then(config => { if (live) keepStoppable(config.stoppable === true); }, () => {});
    return () => { live = false; };
  }, [local, source]);
  if (!local) return null;
  if (refused) return <p className="muted small stop-setting" role="alert">This page is no longer signed in as the full Drishya page. Open the <code>drishya serve</code> link again to stop Drishya.</p>;
  if (!stoppable) return null;
  const stop = async () => {
    setBusy(true); setError('');
    try {
      await workspaceApi.stopDrishya();
      // Dropping the source ends the change stream, so the stopped page does not keep knocking on a closed port.
      useApp.setState({ screen: 'stopped', settingsOpen: false, playing: false, source: undefined });
    } catch (e) {
      setBusy(false);
      if (e instanceof HttpError && e.status === 403) { setAsking(false); setRefused(true); keepStoppable(false); return; }
      setError(`Drishya did not stop: ${(e as Error).message}`);
    }
  };
  return <div className="setting-row stop-setting">
    <span>Stop Drishya<small>Ends this Drishya on this computer. Sessions are no longer followed until you start it again with <code>drishya serve</code>. Your saved sessions stay.</small></span>
    <button type="button" className="btn" onClick={() => { setAsking(true); setError(''); }}>Stop Drishya</button>
    {asking && <ReadingDialog title="Stop Drishya?" className="stop-confirm" dismissible={!busy} close={() => { if (!busy) setAsking(false); }}>
      <p>This ends Drishya on this computer. Live sessions stop being followed, and this page stops updating.</p>
      <p className="muted">Your agents keep running and your saved sessions stay. Start Drishya again with <code>drishya serve</code>.</p>
      {error && <p role="alert">{error}</p>}
      <div className="stop-confirm-actions"><button className="btn" data-dialog-focus disabled={busy} onClick={() => setAsking(false)}>Cancel</button><button className="btn" disabled={busy} onClick={() => void stop()}>{busy ? 'Stopping…' : 'Stop Drishya'}</button></div>
    </ReadingDialog>}
  </div>;
}
