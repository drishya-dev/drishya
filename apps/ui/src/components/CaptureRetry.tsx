import { useState } from 'react';
import './capture-retry.css';
import { workspaceApi, type ReaderRecording } from '../api.ts';
import { useApp } from '../state.ts';

/**
 * #603: one session's import, follow or read failed. The failure stays with that session: it says so where the session
 * is shown, with Retry, while every other session keeps working. What was already captured still reads normally.
 */
export function CaptureRetry({ recording, compact = false }: { recording: Pick<ReaderRecording, 'id' | 'health'>; compact?: boolean }) {
  const source = useApp(s => s.source);
  const [busy, setBusy] = useState(false);
  const [failedAgain, setFailedAgain] = useState('');
  if (source?.kind !== 'daemon' || recording.health?.state !== 'failed') return null;
  const message = recording.health.error?.message ?? 'The journal could not be read.';
  const retry = async () => {
    setBusy(true); setFailedAgain('');
    try {
      await workspaceApi.retryCapture(recording.id);
    } catch (error) {
      setFailedAgain(error instanceof Error ? error.message : 'Retry failed.');
    } finally {
      // The list and the open session both learn the new state from the daemon, whatever the outcome.
      try {
        const recordings = await source.recordings();
        const state = useApp.getState();
        useApp.setState({ recordings, recording: recordings.find(r => r.id === state.recordingId) ?? state.recording });
      } catch { /* the connection surface reports connectivity */ }
      setBusy(false);
    }
  };
  return <span className={`capture-retry${compact ? ' is-compact' : ''}`} role="status">
    {!compact && <span className="capture-retry-text" title={failedAgain || message}>Reading this session failed</span>}
    <button type="button" className="btn ghost capture-retry-button" disabled={busy} aria-label={`Retry reading this session. ${failedAgain || message}`} title={failedAgain || message} onClick={() => void retry()}>{busy ? 'Retrying…' : 'Retry'}</button>
  </span>;
}
