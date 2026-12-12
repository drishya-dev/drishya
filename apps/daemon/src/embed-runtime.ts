import {randomBytes} from 'node:crypto';
import type {Readable} from 'node:stream';
import {errorFields, reportDiagnostic} from '@drishya/contracts';
import {App, dataDir, VERSION} from './app.ts';
import {installDiagnostics} from './diagnostics.ts';
import {EmbedCodes} from './embed-auth.ts';
import {acquireServeLock, installShutdownSignals} from './serve-lock.ts';
import {PaneGrants} from './pane-grants.ts';
import {startServer} from './server.ts';

/** Bounded newline transport. Never includes untrusted bytes in an error. */
export function jsonLines(input: Readable, limit: number, line: (value: unknown) => void, invalid: () => void): void {
  let pending = Buffer.alloc(0), failed = false;
  const reject = () => {if (!failed) {failed = true; invalid();}};
  input.on('data', (chunk: Buffer | string) => {
    if (failed) return;
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    let start = 0;
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] !== 10) continue;
      if (pending.length + i - start > limit) return reject();
      const full = Buffer.concat([pending, bytes.subarray(start, i)]);
      pending = Buffer.alloc(0); start = i + 1;
      try {line(JSON.parse(full.toString('utf8')));} catch {return reject();}
      if (failed) return;
    }
    if (pending.length + bytes.length - start > limit) return reject();
    pending = Buffer.concat([pending, bytes.subarray(start)]);
  });
  input.on('end', () => {if (pending.length) reject();});
}

/**
 * The port the one Drishya per data folder prefers: the `drishya serve` default, so a Browser-pane tab saved at that address
 * is still right after a restart. `DRISHYA_EMBED_PORT` picks another, or 0 for a random one (what the test suites set).
 */
export function embedPreferredPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DRISHYA_EMBED_PORT;
  if (raw === undefined || raw === '') return 7878;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : 7878;
}

/** How long an embed worker waits with no pane connected and no open in flight before it stops (default 10 minutes). */
export function embedIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.DRISHYA_EMBED_IDLE_MS);
  return Number.isInteger(n) && n >= 1000 && n <= 24 * 60 * 60 * 1000 ? n : 10 * 60 * 1000;
}

/**
 * How long the worker stays up with no pane connected while a remembered pane exists, so the fixed address keeps answering for
 * a saved tab or a bookmark (the Codex app's Browser) through a working day. 24 hours by default; `DRISHYA_EMBED_KEEP_ALIVE_MS`
 * changes it, and 0 turns it off (the test suites set 0). With no remembered pane the ordinary idle stop applies. There is no
 * start-at-login: after a restart of the computer nothing listens until `/drishya` or `drishya` runs.
 */
export function embedKeepAliveMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DRISHYA_EMBED_KEEP_ALIVE_MS;
  if (raw === undefined || raw === '') return 24 * 60 * 60 * 1000;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 7 * 24 * 60 * 60 * 1000 ? n : 24 * 60 * 60 * 1000;
}

/**
 * The detached embed worker: the one Drishya for this home when no `drishya serve` runs. It claims the instance record
 * before opening the store, so a second worker (two launchers racing) exits at once and its launcher uses the first, and
 * a `serve` started later finds it and reuses it instead of opening a second writer on the same database.
 * It stops by itself once no pane has looked at it for the idle period (or, with `exitWith`, when that process ends), and
 * every way out removes the record: an orderly stop, a signal, a failed start, and a crash that still runs 'exit' handlers.
 */
export async function embedWorker(options: {exitWith?: number} = {}): Promise<void> {
  const lock = acquireServeLock(dataDir());
  if (!lock.owned) return;
  // #603: the worker is the Drishya most people run, so it keeps the same local log as `serve`, started before the store opens.
  const diagnostics = installDiagnostics(dataDir(), {version: VERSION});
  const signals = installShutdownSignals({onRelease: lock.release});
  let app: App | undefined;
  let running: Awaited<ReturnType<typeof startServer>>;
  try {
    app = new App();
    running = await startServer({app, port: embedPreferredPort(), portFallback: true, embedCodes: new EmbedCodes(),
      onShutdownRequest: () => void signals.triggerShutdown(0)}); // #598: `drishya ps` and `drishya stop`
  } catch (error) {
    signals.dispose(); lock.release(); await app?.close().catch(() => undefined);
    reportDiagnostic('exiting', {reason: 'start failed', ...errorFields(error)}); diagnostics.stop();
    throw error;
  }
  signals.setShutdown(async () => {await running.close(); await app!.close(); diagnostics.stop();});
  if (signals.isInterrupted()) {await signals.triggerShutdown(130); return;}
  lock.update({port: Number(new URL(running.url).port), phase: 'listening', kind: 'embed-worker', instanceId: randomBytes(16).toString('hex')});
  const idleMs = embedIdleMs();
  const keepMs = embedKeepAliveMs();
  const remembered = new PaneGrants(dataDir());
  let lastSeen = Date.now();
  const watch = setInterval(() => {
    if (options.exitWith) {
      try {process.kill(options.exitWith, 0);} catch (e) {if ((e as {code?: string}).code !== 'EPERM') {void signals.triggerShutdown(0); return;}}
    }
    const activity = running.activity();
    if (activity.viewers > 0 || activity.busy > 0) lastSeen = Date.now();
    else if (Date.now() - Math.max(lastSeen, activity.lastRequestAt) > (keepMs > 0 && remembered.count() > 0 ? Math.max(idleMs, keepMs) : idleMs)) void signals.triggerShutdown(0);
  }, Math.min(15_000, Math.max(250, idleMs / 4)));
  watch.unref();
}
