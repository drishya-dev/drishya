// Puts a finished temporary file in place of a small record that other Drishya processes read.
import { renameSync } from 'node:fs';

/** Windows refuses to replace a file while another process has it open, which a reader does for a moment at a time. */
const HELD = new Set(['EPERM', 'EACCES', 'EBUSY']);
const PATIENCE_MS = 1_000, LONGEST_WAIT_MS = 25, SPREAD_MS = 8;

/**
 * Renames `temp` over `target`. On Windows a rename refused because someone is reading the target is tried again for up to a
 * second; elsewhere a rename never waits for readers, so an error is real and is thrown at once. It waits without giving up
 * the thread: these records are written a few times in a process's life, and the caller needs the answer.
 *
 * Windows ends every wait on its clock tick (about 15.6 ms), a reader's timer included, so retries that only wait can keep
 * meeting the same reader. Each wait therefore ends with a random 0-8 ms spent off the tick; a longer wait would only end on
 * the next one.
 */
export function replaceFile(temp: string, target: string, rename: typeof renameSync = renameSync, platform: NodeJS.Platform = process.platform): void {
  const until = performance.now() + PATIENCE_MS;
  for (let wait = 1; ; wait = Math.min(LONGEST_WAIT_MS, wait * 2)) {
    try { return rename(temp, target); }
    catch (error) {
      if (platform !== 'win32' || !HELD.has((error as NodeJS.ErrnoException).code ?? '') || performance.now() >= until) throw error;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    const spread = performance.now() + Math.random() * SPREAD_MS;
    while (performance.now() < spread) { /* off the clock tick */ }
  }
}
