import { useRef, useState } from 'react';
import { workspaceApi, type WorkspaceSetup } from '../api.ts';
import { ReadingDialog } from './ProductShell.tsx';
import { RememberCheckbox } from './RememberCheckbox.tsx';
import './repository-setup.css';

export interface RepositorySetupRequest {
  id: string;
  root: string;
  harness?: string;
  details?: WorkspaceSetup | null;
}

function readinessLabel(harness: string | undefined, details: RepositorySetupRequest['details']) {
  if (details === undefined) return 'Checking native CLI readiness…';
  if (!details) return 'CLI readiness could not be checked.';
  const cli = harness === 'claude-code' ? 'Claude Code CLI' : harness === 'codex' ? 'Codex CLI' : 'Native CLI';
  switch (details.native.state) {
    case 'ready': return `${cli} is available and signed in.`;
    case 'missing': return `${cli} is not installed or could not be found. ${details.native.reason ?? ''}`.trim();
    case 'signed-out': return `${cli} is signed out. ${details.native.reason ?? ''}`.trim();
    case 'unsupported': return details.native.reason ?? 'A native connection is unavailable for this session.';
    case 'unavailable': return details.native.reason ?? 'CLI readiness could not be checked.';
  }
}

export function RepositorySetup({ request, close, enter }: {
  request: RepositorySetupRequest;
  close: () => void;
  enter: () => void;
}) {
  const [remember, setRemember] = useState(true);
  const [approving, setApproving] = useState(false);
  const [error, setError] = useState<string>();
  const approvalPending = useRef(false);
  const { id, root, harness, details } = request;
  const canApprove = !!details?.identity && details.root === root;
  const approve = async () => {
    if (approvalPending.current || !details?.identity || details.root !== root) return;
    approvalPending.current = true;
    setApproving(true);
    setError(undefined);
    try {
      const result = await workspaceApi.approve(id, remember, details.identity);
      if (!result.approved) throw new Error('Workspace reading could not be enabled.');
      enter();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      approvalPending.current = false;
      setApproving(false);
    }
  };
  return <ReadingDialog title="Set up repository" className="repository-setup" close={close} dismissible={!approving}>
    <div className="repository-setup-body">
      <code className="repository-setup-path">{root}</code>
      <p>Allow Drishya to read current files in this checkout. You can also open the recorded session without access.</p>
      {details?.siblingApproved && <p className="muted">Access is remembered for another checkout of this repository. This checkout needs its own approval.</p>}
      <p className="muted" role="status">{readinessLabel(harness, details)}</p>
      {details !== undefined && !canApprove && <p className="muted">{details?.reason ?? 'This checkout could not be verified for current-file access.'}</p>}
      <RememberCheckbox checked={remember} disabled={approving || !canApprove} onChange={setRemember} />
      {error && <p className="bad" role="alert">{error}</p>}
      <div className="repository-setup-actions">
        <button type="button" className="btn ghost" data-dialog-focus disabled={approving} onClick={enter}>Open without</button>
        <button type="button" className="btn primary" disabled={approving || !canApprove} onClick={() => void approve()}>{approving ? 'Allowing…' : 'Allow and open'}</button>
      </div>
    </div>
  </ReadingDialog>;
}
