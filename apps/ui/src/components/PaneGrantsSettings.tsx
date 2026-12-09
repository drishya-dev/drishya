import { useEffect, useState } from 'react';
import { paneGrantsApi, type PaneGrantInfo } from '../api.ts';
import { useApp } from '../state.ts';
import './checkout-access-settings.css';

const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/**
 * Browser-pane tabs Drishya remembers (read-only: they can read captured sessions, never send, approve, export or change
 * anything). Shown only when there is something to manage, so Settings stays quiet for everyone else.
 */
export function PaneGrantsSettings() {
  const source = useApp(s => s.source);
  const local = source?.kind === 'daemon';
  const [items, setItems] = useState<PaneGrantInfo[]>();
  const [error, setError] = useState(''), [busy, setBusy] = useState<string>();
  useEffect(() => {
    if (!local) return;
    let live = true;
    paneGrantsApi.list().then(r => { if (live) setItems(r.items); }).catch(() => { if (live) setItems(undefined); });
    return () => { live = false; };
  }, [source, local]);
  if (!local || !items?.length) return null;
  const revoke = async (id: string) => {
    setBusy(id); setError('');
    try {
      await paneGrantsApi.revoke(id);
      setItems(old => old?.filter(g => g.id !== id));
    } catch (e) { setError(`Could not be revoked: ${(e as Error).message}`); }
    finally { setBusy(undefined); }
  };
  return <div className="checkout-access-settings">
    <div className="checkout-access-heading"><h4>Remembered panes</h4></div>
    <p className="muted small">Browser-pane tabs that open Drishya again after a restart without a new link. They can only read captured sessions.</p>
    {error && <p className="bad small" role="alert">{error}</p>}
    <ul>{items.map((g, index) => <li key={g.id}>
      <div><span>Pane {index + 1}</span><small>Last used {when(g.lastUsed)} · added {when(g.createdAt)}</small></div>
      <button className="btn" aria-label={`Revoke remembered pane ${index + 1}`} disabled={!!busy} onClick={() => void revoke(g.id)}>{busy === g.id ? 'Revoking…' : 'Revoke'}</button>
    </li>)}</ul>
  </div>;
}
