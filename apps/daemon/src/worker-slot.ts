// #603: one worker thread that answers requests, as the daemon's off-thread services use it. It starts on first use,
// ends after a quiet spell when asked to (its heap goes back to the system), and when it ends unexpectedly every request
// in flight fails with that error, the exit is written to the diagnostics log, and the next request starts a new one after
// a back-off. A worker may forward diagnostics of its own ({ event: 'diagnostic' }); they go to the same log.
import { Worker, type ResourceLimits } from 'node:worker_threads';
import { errorFields, reportDiagnostic, type DiagnosticKind } from '@drishya/contracts';
import { restartDelay } from './history.ts';
import { HeapBudget, OUT_OF_MEMORY, outOfMemoryError, v8LimitMb, watchHeap, type HeapPolicy } from './worker-limits.ts';

interface Pending { resolve(value: unknown): void; reject(error: Error): void }
type Message = { id?: number; value?: unknown; error?: string; code?: string; event?: string; kind?: DiagnosticKind; fields?: Record<string, unknown> };

export interface WorkerSlotOptions {
  /** Its name in the log. */
  name: string;
  /** The entry file beside this one, without extension (`.ts` in development, `.mjs` packaged). */
  entry: string;
  workerData?: unknown;
  resourceLimits?: ResourceLimits;
  /** #632: the old-generation heap limit follows this policy, and grows after a worker has reached it. */
  heap?: HeapPolicy;
  /** Tests only: a worker file of their own. */
  entryUrl?: URL;
  /** End the worker after this long with nothing to do (default: keep it). */
  idleMs?: number;
}

export class WorkerSlot {
  private worker?: Worker;
  private starting?: Promise<Worker>;
  private pending = new Map<number, Pending>();
  private sequence = 0;
  private failures = 0;
  private startedAt = 0;
  private idle?: NodeJS.Timeout;
  private retiring = new WeakSet<Worker>();
  private closed = false;
  private readonly opts: WorkerSlotOptions;
  private readonly budget?: HeapBudget;

  constructor(opts: WorkerSlotOptions, budget = opts.heap ? new HeapBudget(opts.heap) : undefined) { this.opts = opts; this.budget = budget; }

  /** The heap limit (MB) the running or next worker has. */
  get heapLimitMb(): number | undefined { return this.budget?.limitMb; }

  /** Whether a worker is running now (nothing is started to answer this). */
  get running(): boolean { return !!this.worker; }

  async request<T>(method: string, args: unknown, transfer: ArrayBuffer[] = []): Promise<T> {
    if (this.closed) throw new Error(`${this.opts.name} worker is closed`);
    clearTimeout(this.idle);
    let worker = await this.ensure();
    // A worker that ended while this request waited for it is replaced, not written to.
    if (worker !== this.worker) worker = await this.ensure();
    const id = ++this.sequence;
    const result = new Promise<T>((resolve, reject) => this.pending.set(id, { resolve: (value) => resolve(value as T), reject }));
    worker.ref();
    worker.postMessage({ id, method, args }, transfer);
    return result;
  }

  private ensure(): Promise<Worker> {
    if (this.worker) return Promise.resolve(this.worker);
    if (!this.starting) {
      // Assigned before it can settle and cleared only by itself: a start that finishes without waiting must not leave a
      // settled promise behind that hands out its (later dead) worker.
      const start = this.start();
      this.starting = start;
      const clear = () => { if (this.starting === start) this.starting = undefined; };
      void start.then(clear, clear);
    }
    return this.starting;
  }

  private async start(): Promise<Worker> {
    if (this.failures) await new Promise((resolve) => setTimeout(resolve, restartDelay(this.failures)));
    if (this.closed) throw new Error(`${this.opts.name} worker is closed`);
    const extension = import.meta.url.endsWith('.mjs') ? 'mjs' : 'ts';
    const limitMb = this.budget?.limitMb;
    const resourceLimits = limitMb === undefined ? this.opts.resourceLimits : { ...this.opts.resourceLimits, maxOldGenerationSizeMb: v8LimitMb(limitMb) };
    const worker = new Worker(this.opts.entryUrl ?? new URL(`./${this.opts.entry}.${extension}`, import.meta.url), { workerData: this.opts.workerData, resourceLimits });
    if (limitMb !== undefined) watchHeap(worker, limitMb);
    this.worker = worker;
    this.startedAt = Date.now();
    let ended = false;
    const end = (error: Error, fields: Record<string, unknown> | undefined) => {
      if (ended) return;
      ended = true;
      if (this.worker === worker) this.worker = undefined;
      // #632: a worker that reached its heap limit is replaced by one with more room, and what was in flight is told so.
      if ((error as { code?: unknown }).code === OUT_OF_MEMORY && limitMb !== undefined) {
        const grew = this.budget!.grow();
        fields = { ...fields, outOfMemory: true, heapLimitMb: limitMb, nextHeapLimitMb: this.budget!.limitMb };
        error = outOfMemoryError(this.opts.name, limitMb, grew ? this.budget!.limitMb : undefined, error);
      }
      if (fields && !this.closed && !this.retiring.has(worker)) {
        // A worker that ran for a minute was healthy: its end starts the back-off afresh.
        this.failures = Date.now() - this.startedAt > 60_000 ? 1 : this.failures + 1;
        reportDiagnostic('worker-exit', { worker: this.opts.name, restarts: this.failures, nextStartMs: restartDelay(this.failures), inFlight: this.pending.size, ...fields });
      }
      for (const task of this.pending.values()) task.reject(error);
      this.pending.clear();
    };
    worker.on('message', (message: Message) => {
      if (message.event === 'diagnostic' && message.kind) { reportDiagnostic(message.kind, { worker: this.opts.name, ...message.fields }); return; }
      const task = message.id === undefined ? undefined : this.pending.get(message.id);
      if (!task) return;
      this.pending.delete(message.id!);
      if (message.error !== undefined) task.reject(Object.assign(new Error(message.error), message.code ? { code: message.code } : {})); else task.resolve(message.value);
      this.settle();
    });
    worker.on('error', (error) => { end(error, errorFields(error)); void worker.terminate().catch(() => undefined); });
    worker.on('exit', (code) => end(new Error(`${this.opts.name} worker exited (${code})`), { code }));
    worker.unref();
    return worker;
  }

  /** Nothing in flight: the worker no longer keeps the process alive, and may retire after the idle time. */
  private settle() {
    if (this.pending.size) return;
    this.worker?.unref();
    if (this.opts.idleMs === undefined) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      const worker = this.worker;
      if (!worker || this.pending.size) return;
      this.retiring.add(worker);
      this.worker = undefined;
      void worker.terminate().catch(() => undefined);
    }, this.opts.idleMs);
    this.idle.unref();
  }

  /** Tests only: ends the worker as a crash would. */
  async killForTest(): Promise<void> {
    await this.worker?.terminate();
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.idle);
    const worker = this.worker;
    this.worker = undefined;
    if (worker) { this.retiring.add(worker); await worker.terminate(); }
  }
}
