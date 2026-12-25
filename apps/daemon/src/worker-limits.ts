// #632: the heap a worker thread may use. The history worker's fixed 384 MB held one recording of about 1 GB (238-314 MB
// measured on real Codex and Claude Code journals) with almost nothing to spare, so a larger recording, or a followed one
// refolding beside a second view, ended it with ERR_WORKER_OUT_OF_MEMORY. A worker's need grows with the recordings it
// serves, so its limit is a ceiling that fits the computer and grows after a worker has hit it, never a number that was
// right for one journal.
import { totalmem } from 'node:os';
import type { Worker } from 'node:worker_threads';

const MB = 1024 * 1024;
/** The error code Node gives a worker that reached its heap limit. */
export const OUT_OF_MEMORY = 'ERR_WORKER_OUT_OF_MEMORY';

export interface HeapPolicy {
  /** Setting this environment variable (megabytes) replaces the first limit; tests and measurements use it. */
  env: string;
  /** The first limit on a small computer. */
  baseMb: number;
  /** The first limit on a larger one: this share of its memory. */
  share: number;
  /** The most any limit of this worker may grow to. */
  ceilingMb: number;
}

export const HEAP = {
  history: { env: 'DRISHYA_HISTORY_HEAP_MB', baseMb: 768, share: 0.15, ceilingMb: 3072 },
  ingest: { env: 'DRISHYA_INGEST_HEAP_MB', baseMb: 1024, share: 0.15, ceilingMb: 3072 },
  compute: { env: 'DRISHYA_COMPUTE_HEAP_MB', baseMb: 512, share: 0.08, ceilingMb: 1536 },
} as const satisfies Record<string, HeapPolicy>;

/** No worker may be given more than this share of the computer's memory, however large its ceiling. */
const MAX_SHARE = 0.4;

export class HeapBudget {
  private readonly start: number;
  private readonly most: number;
  private current: number;

  constructor(policy: HeapPolicy, env: NodeJS.ProcessEnv = process.env, totalMb = Math.floor(totalmem() / MB)) {
    this.most = Math.max(64, Math.floor(Math.min(policy.ceilingMb, totalMb * MAX_SHARE)));
    const asked = Number(env[policy.env]);
    const scaled = Math.max(policy.baseMb, Math.floor(totalMb * policy.share));
    this.start = Number.isInteger(asked) && asked >= 16 ? asked : Math.min(scaled, this.most);
    this.current = this.start;
  }

  /** The limit the next worker starts with. */
  get limitMb(): number { return this.current; }
  /** Whether a worker that reaches this limit would be given more the next time. */
  get canGrow(): boolean { return this.current < this.most; }

  /** The worker reached its limit: the next one starts with half as much again, up to the most this computer allows. Returns whether it grew. */
  grow(): boolean {
    if (!this.canGrow) return false;
    this.current = Math.min(this.most, Math.ceil(this.current * 1.5));
    return true;
  }

}

/**
 * V8's own limit is not safe to reach. Node then asks the worker to stop and allows it a little more heap, but a step that
 * cannot be interrupted (one large `JSON.parse`) may need more than that, and V8 answers by ending the whole process: the
 * daemon, with every session in it. So V8's limit lies well above the one the worker is meant to have, and Drishya stops the
 * worker itself in between.
 *
 * Below that point is room for garbage. V8 lets a heap grow halfway from what is in use to its limit before it starts to
 * collect, so a worker that uses all of its limit gets to `limit + GARBAGE_MB`. It goes on allocating while V8 collects,
 * which added 100 to 240 MB in measurements: `SLACK_MB` is for that. Measured with garbage made as fast as one thread can: a
 * worker using 600 of its 768 MB is left alone (with half this room it was always stopped), one using 750 is still stopped
 * and comes back with more. Above the stopping point `STEP_MB` is what one step may allocate before the worker is stopped.
 */
const SLACK_MB = 256, STEP_MB = 256, GARBAGE_MB = SLACK_MB + STEP_MB;
/** The heap at which Drishya stops a worker. */
export const stopMb = (limitMb: number): number => limitMb + GARBAGE_MB + SLACK_MB;
/** V8's own limit for it: twice the room for garbage, which is also `STEP_MB` above the point where Drishya stops it. */
export const v8LimitMb = (limitMb: number): number => limitMb + 2 * GARBAGE_MB;

/** Ends a worker that has outgrown its limit, as an `error` event with Node's own out-of-memory code. Ends with the worker. */
export function watchHeap(worker: Worker, limitMb: number): void {
  let timer: NodeJS.Timeout | undefined, ended = false, last = 0;
  const look = async () => {
    // Answered between two steps of the worker's code, also while it is busy.
    const used = (await worker.getHeapStatistics().catch(() => undefined))?.used_heap_size;
    if (ended || used === undefined) return;
    if (used > stopMb(limitMb) * MB) {
      ended = true;
      worker.emit('error', Object.assign(new Error('Worker stopped at its memory limit'), { code: OUT_OF_MEMORY }));
      return;
    }
    // A heap that hardly changes belongs to a worker with nothing to do; each look itself takes about a hundred bytes of it.
    timer = setTimeout(look, Math.abs(used - last) < 64 * 1024 ? 1000 : used > limitMb * MB / 2 ? 50 : 250);
    timer.unref();
    last = used;
  };
  const end = () => { ended = true; clearTimeout(timer); };
  worker.once('online', () => void look());
  worker.once('error', end);
  worker.once('exit', end);
}

/** What a person is told, and what the diagnostics log keeps, when a worker ended because it ran out of heap. */
export function outOfMemoryError(worker: string, limitMb: number, nextMb: number | undefined, cause: unknown): Error {
  const next = nextMb === undefined
    ? `This is the most Drishya gives it on this computer.`
    : `Drishya has raised its limit to ${nextMb} MB; try again.`;
  return Object.assign(new Error(`The ${worker} worker ran out of memory at ${limitMb} MB while reading a very large session. ${next}`), { code: OUT_OF_MEMORY, cause });
}
