import type {RecordedRoot} from './file-roots.ts';
import type {QueueQuery, QueuePage} from '@drishya/contracts';
import type { FileOperationPage } from '../../../packages/scene/src/file-timeline.ts';
import type { ReadingQuery, ReadingTarget } from '../../../packages/scene/src/reading-target.ts';
import type { FileEvidence } from '../../../packages/scene/src/file-evidence.ts';
import type {ReviewInsightsPage,FindingMembers,ReviewFinding} from '../../../packages/scene/src/review-insights.ts';
import type {CommandQuery,CommandPage} from '../../../packages/scene/src/commands.ts';
import type {ScreenRun} from '../../../packages/scene/src/screen.ts';
import type {ToolInventory,ToolTrail,ToolFilter} from '../../../packages/scene/src/tools.ts';
import { Worker } from 'node:worker_threads';
import { errorFields, reportDiagnostic } from '@drishya/contracts';
import {defaultAdapters} from '@drishya/ingest';
import { HEAP, HeapBudget, OUT_OF_MEMORY, outOfMemoryError, v8LimitMb, watchHeap } from './worker-limits.ts';
import { join } from 'node:path';
import type { ArtifactSlice } from '@drishya/contracts';
import type { BlobSearchResult } from '@drishya/store';
import type { HistoryPage, HistoryQuery, HistorySummary } from '../../../packages/scene/src/history.ts';
import type { NowFacts } from '../../../packages/scene/src/now.ts';
import type { TurnLedger } from '../../../packages/scene/src/turns.ts';
import type { Marker } from '@drishya/scene';
import type { SinceSnapshot } from '../../../packages/scene/src/since.ts';
import type { VerificationTrail } from '../../../packages/scene/src/verification.ts';
import type { FixChain } from '../../../packages/scene/src/fix-chains.ts';
import type { ReadBeforeWrite } from '../../../packages/scene/src/read-before-write.ts';
import type {LibrarySearchQuery,LibrarySearchPage} from '../../../packages/store/src/search-types.ts';
import type {GitSessionQuery,GitSessionEvidence} from './git-session-evidence.ts';
import type {DelegationThread} from './delegation-types.ts';

/** The whole history of a large recording is still being folded; ask again when it is ready (PERF-4). */
export class HistoryLoading extends Error { constructor() { super('The whole history is still loading.'); } }

/** #603: the wait before restarting a worker that ended unexpectedly: 0.25 s, doubling, at most 30 s. */
export const restartDelay = (failures: number) => failures <= 0 ? 0 : Math.min(30_000, 250 * 2 ** (failures - 1));

/** Requests that are answered from the recent-first view (or none) while the whole history folds; every other reader of the history needs the whole of it. */
const ANSWERED_PARTIAL = new Set(['page', 'page-bytes', 'artifact', 'artifact-chunk', 'artifact-find', 'turns', 'now', 'forget', 'close', 'diagnostic-sqlite', 'search-library']);

/** One worker owns the derived history index. Capture's SQLite writer remains the ingestor. */
export class HistoryService {
  private worker?: Worker;
  private onlineWorker?: Worker;
  private pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private sequence = 0;
  private closed = false;
  private exitPromise?: Promise<void>;
  private startingWorker?: Promise<Worker>;
  /** #603: unexpected exits in a row; each restart waits longer, and a worker that stays up a minute clears it. */
  private failures = 0;
  private startedAt = 0;
  /** #632: the heap limit of the next worker; it grows after one has reached it. */
  private readonly heap = new HeapBudget(HEAP.history);
  constructor(privateDir: string, onRead?: (id: string) => void, onFullReady?: (id: string) => void) { this.dir = privateDir; this.onRead = onRead; this.onFullReady = onFullReady; }
  private readonly onRead?: (id: string) => void;
  /** PERF-4: the worker finished folding a large recording in the background; its whole view is ready to replace the recent-first one. */
  private readonly onFullReady?: (id: string) => void;
  private readonly dir: string;

  private async ensureWorker(): Promise<Worker> {
    if (this.closed) throw new Error('History service is closed');
    if (this.worker) return this.worker;
    if (this.startingWorker) return this.startingWorker;

    const start = (async () => {
      if (this.exitPromise) {
        await this.exitPromise;
      }
      if (this.closed) throw new Error('History service is closed');
      if (this.worker) return this.worker;
      if (this.failures) await new Promise(resolve => setTimeout(resolve, restartDelay(this.failures)));
      if (this.closed) throw new Error('History service is closed');

      const extension = import.meta.url.endsWith('.mjs') ? 'mjs' : 'ts';
      const limitMb = this.heap.limitMb;
      const worker = new Worker(new URL(`./history-worker.${extension}`, import.meta.url), {
        workerData: { dir: this.dir,adapters:Object.fromEntries(defaultAdapters().map(adapter=>[adapter.descriptor.id,adapter.descriptor])) },
        resourceLimits: { maxOldGenerationSizeMb: v8LimitMb(limitMb), maxYoungGenerationSizeMb: 16 },
      });

      watchHeap(worker, limitMb);
      let resolveExit!: () => void;
      this.exitPromise = new Promise<void>((resolve) => { resolveExit = resolve; });

      this.worker = worker;
      this.startedAt = Date.now();
      let reported = false;
      const unexpected = (fields: Record<string, unknown>) => {
        if (reported || this.closed) return;
        reported = true;
        // A worker that ran for a minute was healthy: its end starts the back-off afresh.
        this.failures = Date.now() - this.startedAt > 60_000 ? 1 : this.failures + 1;
        reportDiagnostic('worker-exit', { worker: 'history', restarts: this.failures, nextStartMs: restartDelay(this.failures), ...fields });
      };
      worker.once('online', () => { if (this.worker === worker) this.onlineWorker = worker; });
      worker.on('message', (message: { id: number; value?: unknown; error?: string; loading?: boolean; event?: string; viewId?: string }) => {
        if (message.event === 'full-ready') { if (this.worker === worker && typeof message.viewId === 'string') this.onFullReady?.(message.viewId); return; }
        const task = this.pending.get(message.id);
        if (!task) return;
        this.pending.delete(message.id);
        if (message.error) task.reject(message.loading ? new HistoryLoading() : new Error(message.error)); else task.resolve(message.value);
        if (!this.pending.size) worker.unref();
      });

      const fail = (error: Error) => {
        if (this.worker !== worker) return; // an old worker's exit must not reject its replacement's requests
        for (const task of this.pending.values()) task.reject(error);
        this.pending.clear();
        if (this.worker === worker) { this.worker = undefined; this.onlineWorker = undefined; }
      };

      worker.on('error', (err) => {
        if (err instanceof Error && (err.message.includes('database is locked') || err.message.includes('busy'))) {
          console.error(`history: cache database ${join(this.dir, 'history', 'index.db')} remained locked after 5s wait`);
        }
        // #632: it reached its heap limit. The next worker gets more room, and what was asked of this one is told so.
        let failure: Error = err;
        const fields = errorFields(err);
        if ((err as { code?: unknown }).code === OUT_OF_MEMORY && !reported) {
          const grew = this.heap.grow();
          Object.assign(fields, { outOfMemory: true, heapLimitMb: limitMb, nextHeapLimitMb: this.heap.limitMb });
          failure = outOfMemoryError('history', limitMb, grew ? this.heap.limitMb : undefined, err);
        }
        unexpected(fields);
        void worker.terminate().catch(() => {});
        fail(failure);
      });
      worker.on('exit', (code) => {
        unexpected({ code });
        fail(new Error(`History worker exited (${code})`));
        resolveExit();
      });
      worker.unref();
      return worker;
    })();

    this.startingWorker = start;
    // #603: the caller awaits `start` itself; this branch must not become a second, unhandled rejection.
    const settled = () => { if (this.startingWorker === start) this.startingWorker = undefined; };
    void start.then(settled, settled);

    return start;
  }

  private async request<T>(method: string, args: unknown): Promise<T> {
    if (this.closed) throw new Error('History service is closed');
    const viewId = (args as { id?: unknown } | undefined)?.id;
    if (typeof viewId === 'string' && method !== 'forget') this.onRead?.(viewId);
    let worker = await this.ensureWorker();
    // A worker that ended while this request waited for it is replaced, not written to (#632).
    if (worker !== this.worker) worker = await this.ensureWorker();
    const id = ++this.sequence;
    const result = new Promise<T>((resolve, reject) => this.pending.set(id, { resolve: (value) => resolve(value as T), reject }));
    worker.ref();
    // A reader that needs the whole history is not held open while it folds: it is told it is loading (HTTP 202) and asks again.
    worker.postMessage({ id, method, args: ANSWERED_PARTIAL.has(method) ? args : { ...(args as object), wait: false }, sentAt: Date.now() });
    return result;
  }

  /** No worker is created for diagnostics; this samples the existing isolate only. */
  async diagnosticHeap() {
    const worker = this.worker;
    if (!worker || this.onlineWorker !== worker) return undefined;
    const heap = await worker.getHeapStatistics();
    return { threadId: worker.threadId, heapUsed: heap.used_heap_size, heapPhysical: heap.total_physical_size, external: heap.external_memory };
  }
  diagnosticSqlite() {
    return this.worker ? this.request<Record<string, unknown>>('diagnostic-sqlite', {}) : Promise.resolve(undefined);
  }

  page(id: string, query: HistoryQuery = {}) { return this.request<HistoryPage>('page', { id, query }); }
  /** HTTP callers receive worker-encoded bytes, avoiding a second full page on the daemon heap. */
  pageBytes(id: string, query: HistoryQuery = {}) { return this.request<Uint8Array<ArrayBuffer>>('page-bytes', { id, query }); }
  findingMembers(id:string,key:string,page=0,q='') {return this.request<FindingMembers>('finding-members',{id,key,page,q});}
  reviewInsights(id:string,page=0,kind?:ReviewFinding['kind']) {return this.request<ReviewInsightsPage>('review-insights',{id,page,kind});}
  commands(id:string,query:CommandQuery) {return this.request<CommandPage>('commands',{id,query});}
  queue(id: string, owner: string, query: QueueQuery): Promise<QueuePage> {return this.request('queue', {id, owner, query});}
  screen(id:string,step?:number) {return this.request<ScreenRun>('screen',{id,step});}
  tools(id:string,step?:number) {return this.request<ToolInventory>('tools',{id,step});}
  toolTrail(id:string,filter:ToolFilter,from?:{id?:string;at?:number},step?:number) {return this.request<ToolTrail>('tool-trail',{id,filter,from,step});}
  gitSessionEvidence(id:string,query:GitSessionQuery) {return this.request<GitSessionEvidence>('git-session-evidence',{id,query});}
  delegationThread(id:string,operationId:string,start=0,step?:number,taskStart=0) {return this.request<DelegationThread|null>('delegation-thread',{id,operationId,start,step,taskStart});}
  searchLibrary(query:LibrarySearchQuery) {return this.request<LibrarySearchPage>('search-library',{query});}
  summary(id: string, from = 0) { return this.request<HistorySummary>('summary', { id, from }); }
  readingTarget(id: string, query: ReadingQuery) { return this.request<ReadingTarget | null>('reading-target', { id, query }); }
  fileEvidence(id: string, paths: string[], step?: number) { return this.request<FileEvidence[]>('file-evidence', { id, paths, step }); }
  compareEvidence(id: string, paths: string[]) { return this.request<import('./git-compare-types.ts').CompareEvidence>('compare-evidence', { id, paths }); }
  fileRoots(id:string,roots:RecordedRoot[],workspaceRoot:string|undefined) {return this.request<RecordedRoot[]>('file-roots',{id,roots,workspaceRoot});}
  now(id: string) { return this.request<NowFacts>('now', { id }); }
  contextReport(id: string) { return this.request<{ time?: string; prompt: string }[]>('context-report', { id }); }
  turns(id: string) { return this.request<TurnLedger[]>('turns', { id }); }
  since(id: string, after: number, page = 0) { return this.request<SinceSnapshot>('since', { id, after, page }); }
  readBefore(id: string, operationId: string) { return this.request<ReadBeforeWrite | null>('read-before', { id, operationId }); }
  fixChain(id: string, operationId: string) { return this.request<FixChain | null>('fix-chain', { id, operationId }); }
  verification(id: string, operationId: string) { return this.request<VerificationTrail | null>('verification', { id, operationId }); }
  artifactChunk(id: string, artifactId: string, start: number, field?: 'text'|'structured') { return this.request<unknown>('artifact-chunk', { id, artifactId, start, field }); }
  artifact(id: string, artifactId: string, start: number, count: number) { return this.request<ArtifactSlice>('artifact', { id, artifactId, start, count }); }
  artifactFind(id: string, artifactId: string, query: string, start: number, continuation?: string) { return this.request<BlobSearchResult | undefined>('artifact-find', { id, artifactId, query, start, continuation }); }
  file(id: string, path: string, start = 0, count = 100, step?: number, query = '', selectedOperationId?: string) { return this.request<FileOperationPage>('file', { id, path, start, count, step, query, selectedOperationId }); }
  marker(id: string, step: number, types: Marker['type'][], direction: 1 | -1) { return this.request<number | undefined>('marker', { id, step, types, direction }); }
  forget(id: string) { return this.request<void>('forget', { id }); }
  async close() {
    if (this.closed) return;
    // Await requests before terminating so derived writes never race shutdown/cleanup.
    if (this.worker) {
      try {
        await this.request('close', {});
      } catch {
        // worker may have already exited or errored
      }
    }
    this.closed = true;
    if (this.worker) await this.worker.terminate();
    if (this.exitPromise) await this.exitPromise;
  }
}
