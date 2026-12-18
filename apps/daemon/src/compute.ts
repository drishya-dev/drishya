// #603: heavy computation that has no business on the request thread. One worker, started on first use and ended after
// a quiet minute (so its heap is returned), restarted with back-off when it ends unexpectedly. Its answers are plain data:
// it reads files of an approved workspace and applies the capture policy, and never opens the store.
import { WorkerSlot } from './worker-slot.ts';
import { HEAP } from './worker-limits.ts';

export class ComputeService {
  private readonly slot = new WorkerSlot({ name: 'compute', entry: 'compute-worker', idleMs: 60_000, heap: HEAP.compute });

  /** The repository map of an approved root, sanitized, as JSON text (parsed once by the caller, stored as is). */
  graph(root: string): Promise<string> {
    return this.slot.request<string>('graph', { root });
  }

  /** Tests only: ends the worker as a crash would. */
  killForTest(): Promise<void> { return this.slot.killForTest(); }

  close(): Promise<void> { return this.slot.close(); }
}
