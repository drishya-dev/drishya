// #598: `drishya ps --watch`. A small self-refreshing terminal view with no dependency: raw stdin and ANSI sequences.
// The terminal is put back on `q`, Ctrl+C, a termination signal and any exit.

import { clean, fit, sessionKey, tableRows, type Row } from './ps.ts';
import type { Instance } from './instances.ts';

export interface WatchActions {
  list: () => Promise<Instance[]>;
  stop: (instance: Instance) => Promise<string>;
  unfollow: (instance: Instance, sessionId: string) => Promise<string>;
}

export interface WatchIO {
  input: NodeJS.ReadableStream & { setRawMode?: (raw: boolean) => unknown };
  output: { write: (text: string) => unknown; columns?: number; rows?: number; on?: (event: 'resize', listener: () => void) => unknown; off?: (event: 'resize', listener: () => void) => unknown };
  intervalMs?: number;
  home?: string;
}

const ENTER = '\x1b[?1049h\x1b[?25l\x1b[?7l'; // alternate screen, no cursor, no wrapping
const LEAVE = '\x1b[?7h\x1b[?25h\x1b[?1049l';

/** The keys of one chunk of raw input. */
export function keys(chunk: string): string[] {
  return (chunk.match(/\x1b\[[A-D]|\x1bO[A-D]|[\s\S]/g) ?? []).map((k) => ({ '\x1b[A': 'up', '\x1bOA': 'up', '\x1b[B': 'down', '\x1bOB': 'down', '\x03': 'interrupt', '\x1b': 'escape' } as Record<string, string>)[k] ?? k);
}

const rowKey = (r: Row) => `${r.instance}/${r.session ?? ''}`;

export async function watchInstances(actions: WatchActions, io: WatchIO): Promise<void> {
  const { input, output } = io;
  let instances: Instance[] = [];
  let selected: string | undefined;
  let note = 'Reading…';
  let confirmAll = false;
  let busy = false;
  let loading = false;
  let done = false;

  const rows = () => tableRows(instances, { width: output.columns ?? 100, now: Date.now(), home: io.home });
  const selectable = () => rows().filter((r) => r.instance);

  const draw = () => {
    if (done) return;
    const width = output.columns ?? 100, height = output.rows ?? 30;
    const all = instances.length ? rows() : [];
    const choices = all.filter((r) => r.instance);
    if (!choices.some((r) => rowKey(r) === selected)) selected = choices[0] && rowKey(choices[0]);
    const room = Math.max(3, height - 5);
    const at = Math.max(0, all.findIndex((r) => r.instance && rowKey(r) === selected));
    const top = Math.max(0, Math.min(at - Math.floor(room / 2), all.length - room));
    const body = all.slice(top, top + room).map((r) => (r.instance && rowKey(r) === selected ? `\x1b[7m${fit(r.text, width)}\x1b[0m` : fit(r.text, width).trimEnd()));
    const running = instances.length ? `${instances.length} running` : 'none running';
    const footer = confirmAll ? `Stop all ${instances.length} Drishya? y / n` : '↑↓ select · s stop · S stop all · q quit';
    const lines = [`Drishya · ${running}`, '', ...(instances.length ? body : ['No Drishya is running.']), '', fit(clean(note), width).trimEnd(), footer];
    output.write(`\x1b[H${lines.map((line) => `${line}\x1b[K`).join('\r\n')}\x1b[J`);
  };

  const refresh = async () => {
    if (loading || done) return;
    loading = true;
    try {
      instances = await actions.list();
      if (note === 'Reading…') note = '';
    } catch (error) {
      note = `Could not read the running instances: ${(error as Error).message}`;
    } finally {
      loading = false;
      draw();
    }
  };

  const act = async (work: () => Promise<string>) => {
    busy = true;
    note = 'Stopping…';
    draw();
    try { note = await work(); }
    catch (error) { note = `Could not stop: ${(error as Error).message}`; }
    busy = false;
    await refresh();
    draw();
  };

  return new Promise<void>((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const restore = () => {
      if (done) return;
      done = true;
      clearInterval(timer);
      input.off('data', onData);
      output.off?.('resize', draw);
      process.off('exit', restore);
      process.off('SIGTERM', quit);
      process.off('SIGHUP', quit);
      input.setRawMode?.(false);
      output.write(LEAVE);
    };
    const quit = () => {
      restore();
      input.pause();
      resolve();
    };
    const press = (key: string) => {
      if (key === 'interrupt' || (key === 'q' && !confirmAll)) return quit();
      if (confirmAll) {
        confirmAll = false;
        if (key === 'y' || key === 'Y') void act(async () => (await Promise.all(instances.map((i) => actions.stop(i)))).join(' '));
        else { note = 'Nothing was stopped.'; draw(); }
        return;
      }
      const choices = selectable();
      const at = choices.findIndex((r) => rowKey(r) === selected);
      if (key === 'up' || key === 'k' || key === 'down' || key === 'j') {
        const next = choices[Math.max(0, Math.min(choices.length - 1, at + (key === 'up' || key === 'k' ? -1 : 1)))];
        if (next) selected = rowKey(next);
        draw();
        return;
      }
      if (busy) return;
      if (key === 'S' && instances.length) { confirmAll = true; draw(); return; }
      const row = choices[at];
      const instance = instances.find((i) => i.id === row?.instance);
      if (key !== 's' || !row || !instance) return;
      const session = row.session;
      void act(() => (session ? actions.unfollow(instance, session) : actions.stop(instance)));
    };
    const onData = (chunk: Buffer | string) => { for (const key of keys(chunk.toString())) { if (done) return; press(key); } };

    process.once('exit', restore);
    process.once('SIGTERM', quit);
    process.once('SIGHUP', quit);
    input.setRawMode?.(true);
    output.write(ENTER);
    input.on('data', onData);
    input.resume();
    output.on?.('resize', draw);
    draw();
    void refresh();
    timer = setInterval(() => void refresh(), io.intervalMs ?? 2_000);
  });
}

export const stoppedSession = (sessionId: string) => `Stopped following ${sessionKey(sessionId)}.`;
