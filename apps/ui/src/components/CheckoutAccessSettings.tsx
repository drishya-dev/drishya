import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { workspaceApi, type CheckoutGrant } from '../api.ts';
import { useApp } from '../state.ts';
import './checkout-access-settings.css';

/** Remembered permissions belong to the daemon, never to browser preferences. */
export function CheckoutAccessSettings() {
  const source = useApp(s => s.source);
  const [grants, setGrants] = useState<CheckoutGrant[]>();
  const [loading, setLoading] = useState(false), [revoking, setRevoking] = useState<string>();
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const generation = useRef(0), pending = useRef(false), refresh = useRef<HTMLButtonElement>(null);
  const focusAfterLoad = useRef<(() => void) | undefined>(undefined);
  const local = source?.kind === 'daemon';
  useLayoutEffect(() => {
    if (loading || revoking || !focusAfterLoad.current) return;
    const focus = focusAfterLoad.current;
    focusAfterLoad.current = undefined;
    focus();
  });
  const load = async (focus = false) => {
    if (!local) return;
    const request = ++generation.current;
    const current = () => request === generation.current && useApp.getState().source === source;
    pending.current = true;
    setLoading(true); setError('');
    try {
      const result = await workspaceApi.checkoutGrants();
      if (current()) setGrants(result.items);
    } catch (e) { if (current()) setError(`Checkout access could not be refreshed: ${(e as Error).message}`); }
    finally {
      if (current()) {
        if (focus) focusAfterLoad.current = () => { if (current()) refresh.current?.focus({preventScroll:true}); };
        pending.current = false; setLoading(false);
      }
    }
  };
  useEffect(() => {
    setGrants(undefined); setRevoking(undefined); setLoading(false); setError(''); setNotice('');
    pending.current = false;
    void load();
    return () => { generation.current++; pending.current = false; focusAfterLoad.current = undefined; };
  }, [source]);
  const revoke = async (grant: CheckoutGrant) => {
    if (!local || pending.current) return;
    const request = ++generation.current;
    const current = () => request === generation.current && useApp.getState().source === source;
    pending.current = true; setRevoking(grant.id); setError(''); setNotice('');
    try {
      await workspaceApi.revokeCheckout(grant.id);
      if (useApp.getState().source === source) window.dispatchEvent(new Event('drishya-checkout-access-changed'));
      if (!current()) return;
      setGrants(old => old?.filter(item => item.id !== grant.id));
      setNotice(`Access revoked for ${grant.root}. Captured session history is still available.`);
      setRevoking(undefined);
      await load(true);
    } catch (e) {
      if (current()) { setError(`Access could not be revoked: ${(e as Error).message}`); setRevoking(undefined); pending.current = false; }
    }
  };
  return <div className="checkout-access-settings" aria-busy={loading || !!revoking}>
    <div className="checkout-access-heading"><h4>Remembered checkout access</h4>{local && <button ref={refresh} className="btn" aria-label="Refresh checkout access" disabled={loading || !!revoking} onClick={() => { if (!pending.current) void load(); }}>{loading ? 'Refreshing…' : 'Refresh'}</button>}</div>
    {!local ? <p className="muted small">Remembered checkout access is managed by the local Drishya daemon. This replay bundle is read-only.</p> : <>
      <p className="muted small">Read current files in these exact checkouts, including after a restart. Revoking access leaves captured history and local drafts available.</p>
      {loading && !grants && <p className="muted" role="status">Loading remembered checkout access…</p>}
      {error && <p className="bad small" role="alert">{error} Use Refresh to try again.</p>}
      {notice && <p className="muted small" role="status">{notice}</p>}
      {grants && (grants.length ? <ul>{grants.map(grant => <li key={grant.id}>
        <div><span className="checkout-access-root">{grant.root}</span><small>Current-file reading · remembered</small></div>
        <button className="btn" aria-label={`Revoke access to ${grant.root}`} disabled={loading || !!revoking} onClick={() => void revoke(grant)}>{revoking === grant.id ? 'Revoking…' : 'Revoke access'}</button>
      </li>)}</ul> : <p className="muted">No remembered checkout access.</p>)}
    </>}
  </div>;
}
