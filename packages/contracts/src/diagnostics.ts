// #603: one process-wide place that packages report failures and slow work to. The daemon installs the sink that writes
// the local diagnostics log (apps/daemon/src/diagnostics.ts). Without a sink every report is dropped. Nothing here, and
// nothing behind it, sends anything off the machine: there is no telemetry.

export type DiagnosticKind =
  | 'started'
  | 'stopped'
  | 'previous-exit'
  | 'uncaught-exception'
  | 'unhandled-rejection'
  | 'worker-exit'
  | 'event-loop-stall'
  | 'event-loop-summary'
  | 'sqlite-busy'
  | 'memory-peak'
  | 'task-failed'
  | 'ready-record'
  | 'exiting';

export interface DiagnosticSink {
  report(kind: DiagnosticKind, fields: Record<string, unknown>): void;
}

let sink: DiagnosticSink | undefined;

/** Installs the sink and returns the one it replaced, so a test can restore it. */
export function setDiagnosticSink(next: DiagnosticSink | undefined): DiagnosticSink | undefined {
  const previous = sink;
  sink = next;
  return previous;
}

/** Best effort: a diagnostics failure must never become the failure. */
export function reportDiagnostic(kind: DiagnosticKind, fields: Record<string, unknown> = {}): void {
  try { sink?.report(kind, fields); } catch { /* the log is a witness, never a cause */ }
}

/** The fields worth keeping of a thrown value: its kind, code, message and stack. The sink redacts them. */
export function errorFields(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return { name: error.name, ...(typeof code === 'string' ? { code } : {}), message: error.message, stack: error.stack };
  }
  return { name: typeof error, message: String(error) };
}

// ── what is running ────────────────────────────────────────────────────────
// Work interleaves on one event loop, so "the task that stalled it" is not knowable exactly. A stall is reported with
// every task that was running at any moment of it, which names the culprit among a few honest candidates.

interface TaskRecord { label: string; start: number; end?: number }
const active = new Set<TaskRecord>();
const recent: TaskRecord[] = [];
const RECENT = 128;

/** Marks a task as running until the returned function is called. Labels name a kind of work and an id, never content. */
export function beginTask(label: string): () => void {
  const task: TaskRecord = { label, start: performance.now() };
  active.add(task);
  return () => {
    if (!active.delete(task)) return;
    task.end = performance.now();
    recent.push(task);
    if (recent.length > RECENT) recent.shift();
  };
}

export async function withTask<T>(label: string, fn: () => Promise<T> | T): Promise<T> {
  const end = beginTask(label);
  try { return await fn(); } finally { end(); }
}

/** Tasks running now, oldest first. */
export function activeTasks(): string[] {
  return [...active].sort((a, b) => a.start - b.start).map((task) => task.label).slice(0, 8);
}

/** Tasks that were running at any moment between `from` and `to` (performance.now() times), at most eight. */
export function tasksDuring(from: number, to: number): string[] {
  const labels = new Set<string>();
  for (const task of [...recent, ...active]) {
    if (task.start <= to && (task.end ?? Infinity) >= from) labels.add(task.label);
  }
  return [...labels].slice(-8);
}
