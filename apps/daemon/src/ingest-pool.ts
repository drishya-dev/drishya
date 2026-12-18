// #603: the ingest worker pool (#611: Antigravity too). Parsing, redacting, sealing and storing a Claude Code or Codex journal held the daemon's
// thread for most of a large import or append, so requests queued behind it (API p95 of 1-7 s while appending to
// 166-564 MB journals). Each recording is read by one of a few workers instead, always the same one: its parsers carry
// call correlation from one read to the next, and the per-recording image budget is counted in one place. A worker that dies fails only the reads it had in flight, which show as
// those sessions' failures with Retry; the next read starts a new worker, which primes its parser from the store.
import { availableParallelism } from 'node:os';
import type { RemoteReader, RemoteReadRequest, RemoteSourceRequest, ReadResult, WorkerReader } from '@drishya/ingest';
import type { Store } from '@drishya/store';
import { WorkerSlot } from './worker-slot.ts';
import { HEAP } from './worker-limits.ts';

type Notes = { blobs: string[]; images: boolean; versions: string[] };

/** Two by default: enough that one long import does not hold up a followed session; few enough to stay small. */
export function poolSize(env: NodeJS.ProcessEnv = process.env, cpus = availableParallelism()): number {
  const asked = Number(env.DRISHYA_INGEST_WORKERS);
  if (Number.isInteger(asked) && asked >= 0) return Math.min(asked, 8);
  return Math.max(1, Math.min(2, cpus - 1));
}

export class IngestPool implements RemoteReader {
  private readonly slots: WorkerSlot[];
  private readonly store: Store;

  constructor(store: Store, size: number) {
    this.store = store;
    this.slots = Array.from({ length: Math.max(1, size) }, (_, index) => new WorkerSlot({
      name: `ingest-${index + 1}`,
      entry: 'ingest-worker',
      workerData: { dir: store.dataDir },
      // A parser's state for a very long session, plus one bounded read of records, fits well inside this (#632: 85-137 MB
      // measured with six 150-1,045 MB journals read at once); a worker that still reaches it is replaced with a larger one.
      heap: HEAP.ingest,
      idleMs: 5 * 60_000,
    }));
  }

  /** A recording always goes to the same worker: its parser state lives there. */
  private slotFor(recordingId: string): WorkerSlot {
    let hash = 0;
    for (let i = 0; i < recordingId.length; i++) hash = (hash * 31 + recordingId.charCodeAt(i)) >>> 0;
    return this.slots[hash % this.slots.length]!;
  }

  async read(request: RemoteReadRequest): Promise<ReadResult> {
    const { notes, ...result } = await this.slotFor(request.recordingId).request<ReadResult & { notes: Notes }>('read', request);
    // The worker committed through its own connection: this one's caches learn what it stored.
    this.store.noteAppended(request.recordingId, notes);
    return result;
  }

  sourceSet(request: RemoteSourceRequest): Promise<{ companions: { path: string; agentId?: string }[] }> {
    return this.slotFor(request.recordingId).request('source-set', request);
  }

  check(request: RemoteSourceRequest): Promise<boolean> {
    return this.slotFor(request.recordingId).request('check', request);
  }

  async reset(recordingId: string, reader: WorkerReader, sourceIds: string[], fresh: boolean): Promise<void> {
    await this.slotFor(recordingId).request('reset', { ...reader, recordingId, sourceIds, fresh });
  }

  async forget(recordingId: string, sourceIds: string[]): Promise<void> {
    // Only a running worker holds parser state; a stopped one starts fresh anyway.
    const slot = this.slotFor(recordingId);
    if (slot.running) await slot.request('forget', { recordingId, sourceIds });
  }

  /** Tests only: the next read of this source fails as a throwing parser would, or its worker dies. */
  failNextRead(recordingId: string, message: string): Promise<void> { return this.slotFor(recordingId).request('fail-next-read', { message }); }
  killForTest(recordingId: string): Promise<void> { return this.slotFor(recordingId).killForTest(); }

  async close(): Promise<void> {
    await Promise.all(this.slots.map((slot) => slot.close()));
  }
}
