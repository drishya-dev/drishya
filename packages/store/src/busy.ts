// #603: SQLite lock waits without freezing the request thread. `node:sqlite` is synchronous, so a long `busy_timeout`
// holds the whole event loop while another connection writes. The daemon's own connection waits briefly; work that can
// wait longer retries here, between event-loop turns, with back-off. Every wait that needed a retry is written to the
// local diagnostics log.
import { reportDiagnostic } from '@drishya/contracts';

/** The request thread's synchronous wait for a lock, in milliseconds. */
export const SHORT_BUSY_TIMEOUT_MS = 100;

/** SQLITE_BUSY (5) or SQLITE_LOCKED (6), including their extended codes (BUSY_SNAPSHOT 517, BUSY_RECOVERY 261, …). */
export function isBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { errcode?: unknown }).errcode;
  if (typeof code === 'number') return (code & 0xff) === 5 || (code & 0xff) === 6;
  return /database is locked|database table is locked|SQLITE_BUSY/i.test(error.message);
}

export interface RetryBusyOptions {
  /** Total time to keep trying, besides each attempt's own short wait (default 10 s). */
  budgetMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn`, and while it fails only because the database is locked, tries again after 25, 50, 100 … ms (at most 1 s
 * apart) until `budgetMs` is spent. Other errors and the last busy error are thrown as they are.
 */
export async function retryBusy<T>(operation: string, fn: () => T, opts: RetryBusyOptions = {}): Promise<T> {
  const budget = opts.budgetMs ?? 10_000;
  const sleep = opts.sleep ?? pause;
  const began = performance.now();
  let delay = 25;
  for (let attempt = 1; ; attempt++) {
    try {
      const value = fn();
      if (attempt > 1) reportDiagnostic('sqlite-busy', { operation, attempts: attempt, waitedMs: Math.round(performance.now() - began), outcome: 'succeeded' });
      return value;
    } catch (error) {
      if (!isBusyError(error)) throw error;
      const waited = performance.now() - began;
      if (waited + delay > budget) {
        reportDiagnostic('sqlite-busy', { operation, attempts: attempt, waitedMs: Math.round(waited), outcome: 'gave-up' });
        throw error;
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 1000);
    }
  }
}
