// #603: heavy computation that has no business on the request thread. One worker, started on first use and ended after
// a quiet minute (so its heap is returned), restarted with back-off when it ends unexpectedly. Its answers are plain data:
// it reads files of an approved workspace and applies the capture policy, and never opens the store.
import { Worker } from 'node:worker_threads';
import { errorFields, reportDiagnostic } from '@drishya/contracts';
import { restartDelay } from './history.ts';

const IDLE_MS = 60_000;

interface Pending { resolve(value: unknown): void; reject(error: Error): void }

export class ComputeService {
  private worker?: Worker;
  private pending = new Map<number, Pending>();
  private sequence = 0;
  private failures = 0;
  private startedAt = 0;
  private idle?: NodeJS.Timeout;
  private closed = false;
  private starting?: Promise<Worker>;

  /** The repository map of an approved root, sanitized, as JSON text (parsed once by the caller, stored as is). */
  graph(root: string): Promise<string> {
    return this.request<string>('graph', { root });
  }

  private async ensure(): Promise<Worker> {
    if (this.worker) return this.worker;
    if (!this.starting) {
      // Assigned before it can settle and cleared only by itself: a start that finishes without waiting must not leave
      // a settled promise behind that hands out its (later dead) worker forever.
      const start = this.start();
      this.starting = start;
      const clear = () => { if (this.starting === start) this.starting = undefined; };
      void start.then(clear, clear);
    }
    return this.starting;
  }

  private async start(): Promise<Worker> {
    if (this.failures) await new Promise((resolve) => setTimeout(resolve, restartDelay(this.failures)));
    if (this.closed) throw new Error('Compute service is closed');
    const extension = import.meta.url.endsWith('.mjs') ? 'mjs' : 'ts';
    const worker = new Worker(new URL(`./compute-worker.${extension}`, import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 512 } });
    this.worker = worker;
    this.startedAt = Date.now();
    let ended = false;
    const end = (error: Error, fields: Record<string, unknown> | undefined) => {
      if (ended) return;
      ended = true;
      if (this.worker === worker) this.worker = undefined;
      if (fields && !this.closed) {
        this.failures = Date.now() - this.startedAt > 60_000 ? 1 : this.failures + 1;
        reportDiagnostic('worker-exit', { worker: 'compute', restarts: this.failures, nextStartMs: restartDelay(this.failures), ...fields });
      }
      for (const task of this.pending.values()) task.reject(error);
      this.pending.clear();
    };
    worker.on('message', (message: { id: number; value?: unknown; error?: string }) => {
      const task = this.pending.get(message.id);
      if (!task) return;
      this.pending.delete(message.id);
      if (message.error !== undefined) task.reject(new Error(message.error)); else task.resolve(message.value);
      this.settle();
    });
    worker.on('error', (error) => { end(error, errorFields(error)); void worker.terminate().catch(() => undefined); });
    // An exit we asked for (idle or close) is not a failure.
    worker.on('exit', (code) => end(new Error(`Compute worker exited (${code})`), worker === this.retiring ? undefined : { code }));
    worker.unref();
    return worker;
  }

  private retiring?: Worker;

  private settle() {
    if (this.pending.size) return;
    this.worker?.unref();
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      const worker = this.worker;
      if (!worker || this.pending.size) return;
      this.retiring = worker;
      this.worker = undefined;
      void worker.terminate().catch(() => undefined);
    }, IDLE_MS);
    this.idle.unref();
  }

  private async request<T>(method: string, args: unknown): Promise<T> {
    if (this.closed) throw new Error('Compute service is closed');
    clearTimeout(this.idle);
    let worker = await this.ensure();
    // A worker that ended while this request waited for it is replaced, not written to.
    if (worker !== this.worker) worker = await this.ensure();
    const id = ++this.sequence;
    const result = new Promise<T>((resolve, reject) => this.pending.set(id, { resolve: (value) => resolve(value as T), reject }));
    worker.ref();
    worker.postMessage({ id, method, args });
    return result;
  }

  /** Tests only: ends the worker as a crash would. */
  async killForTest(): Promise<void> {
    await this.worker?.terminate();
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.idle);
    const worker = this.worker;
    this.retiring = worker;
    this.worker = undefined;
    if (worker) await worker.terminate();
  }
}
