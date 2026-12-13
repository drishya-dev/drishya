// #603 acceptance: while Drishya imports and then follows appends to large real journals, the daemon's thread stays free.
//   event-loop delay p99 < 100 ms · API heartbeat p95 < 200 ms · opening another session stays fast.
//
//   node scripts/bench-responsive.ts [--mb 166,564,1090] [--workers 2] [--label after] [--append-mb 64] [--profile]
//
// Local only, no telemetry. It copies the real journals closest to each size (Claude Code and Codex homes) into a scratch
// Drishya home, never the person's own, and serves it on a free port (never 7878 or 5180). The daemon runs in this process
// so its own event-loop histogram is the one measured. Prints sizes, id prefixes and timings only, never journal content.
// `--workers 0` reads on the thread, for the before figure. `--profile` writes a CPU profile of the run to .local/603/.
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { Session } from 'node:inspector/promises';
import { App } from '../apps/daemon/src/app.ts';
import { installDiagnostics } from '../apps/daemon/src/diagnostics.ts';
import { startServer } from '../apps/daemon/src/server.ts';

const arg = (name: string, fallback: string) => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? fallback : process.argv[at + 1]!; };
const targets = arg('mb', '166,564,1090').split(',').map(Number);
const workers = Number(arg('workers', '2'));
const label = arg('label', `workers-${workers}`);
const appendMb = Number(arg('append-mb', '64'));
const profile = process.argv.includes('--profile');
const MB = 1024 * 1024;

function journals(): { path: string; bytes: number; harness: 'claude-code' | 'codex' }[] {
  const found: { path: string; bytes: number; harness: 'claude-code' | 'codex' }[] = [];
  const walk = (root: string, harness: 'claude-code' | 'codex', depth = 0) => {
    let entries: import('node:fs').Dirent[];
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(root, entry.name);
      if (entry.isDirectory() && depth < 6) walk(path, harness, depth + 1);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) found.push({ path, bytes: statSync(path).size, harness });
    }
  };
  walk(join(process.env.DRISHYA_CLAUDE_HOME ?? join(homedir(), '.claude'), 'projects'), 'claude-code');
  walk(join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions'), 'codex');
  return found;
}

/** Copies the first `bytes` of a journal, ending at a line break, without reading it into memory whole. */
function copyPrefix(from: string, to: string, start: number, bytes: number): number {
  const input = openSync(from, 'r');
  const chunk = Buffer.alloc(4 * MB);
  let at = start, end = start + bytes;
  try {
    while (at < end) {
      const n = readSync(input, chunk, 0, Math.min(chunk.length, end - at), at);
      if (n <= 0) break;
      let slice = chunk.subarray(0, n);
      if (at + n >= end) { const cut = slice.lastIndexOf(10); if (cut >= 0) slice = slice.subarray(0, cut + 1); }
      appendFileSync(to, slice);
      at += slice.length;
      if (slice.length < n) break;
    }
  } finally { closeSync(input); }
  return at - start;
}

const pct = (values: number[], p: number) => { const s = [...values].sort((a, b) => a - b); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]! * 10) / 10 : NaN; };

const all = journals();
const chosen = targets.map((mb) => all.reduce((best, j) => Math.abs(j.bytes - mb * MB) < Math.abs(best.bytes - mb * MB) ? j : best));
const home = mkdtempSync(join(tmpdir(), 'drishya-603-'));
const out = resolve('.local/603');
mkdirSync(out, { recursive: true });
const results: Record<string, unknown>[] = [];
try {
  mkdirSync(join(home, 'journals'));
  // A small session to open while the big ones are read: the "opening another session stays fast" measure.
  const small = all.filter((j) => j.bytes > 200_000 && j.bytes < 4 * MB)[0];
  const diagnostics = installDiagnostics(join(home, 'data'), { version: 'bench' });
  const app = new App(join(home, 'data'), { ingestWorkers: workers });
  // Never opens a window: nothing here asks for the log folder, and a recorder stands in for the file manager anyway.
  const server = await startServer({ app, port: 0, uiDir: join(home, 'no-ui'), watchRoots: [], openFolder: async () => false });
  const api = async (path: string, init: RequestInit = {}) => {
    const began = performance.now();
    const response = await fetch(`${server.url}${path}`, { ...init, headers: { authorization: `Bearer ${server.token}`, 'content-type': 'application/json' } });
    await response.arrayBuffer();
    return { ms: performance.now() - began, status: response.status };
  };
  let smallId: string | undefined;
  if (small) {
    const copy = join(home, 'journals', `small-${basename(small.path)}`);
    copyPrefix(small.path, copy, 0, small.bytes);
    smallId = (await app.ingest.importSource(small.harness, copy)).recordingId;
  }
  const session = profile ? new Session() : undefined;
  if (session) { session.connect(); await session.post('Profiler.enable'); await session.post('Profiler.start'); }

  for (const journal of chosen) {
    const name = `${journal.harness}-${basename(journal.path).slice(0, 8)}`;
    console.log(`journal ${name}: ${(journal.bytes / MB).toFixed(0)} MB`);
    const copy = join(home, 'journals', basename(journal.path));
    const appendBytes = Math.min(appendMb * MB, Math.floor(journal.bytes / 4));
    const base = copyPrefix(journal.path, copy, 0, journal.bytes - appendBytes);
    const heartbeat: number[] = [], recordings: number[] = [], opens: number[] = [];
    let running = true;
    const beat = (async () => { while (running) { heartbeat.push((await api('/v1/health')).ms); await new Promise((r) => setTimeout(r, 50)); } })();
    const list = (async () => { while (running) { recordings.push((await api('/v1/recordings')).ms); await new Promise((r) => setTimeout(r, 250)); } })();
    const open = (async () => { while (running && smallId) { opens.push((await api(`/v1/recordings/${smallId}/history`, { method: 'POST', body: JSON.stringify({ tailFirst: true }) })).ms); await new Promise((r) => setTimeout(r, 1000)); } })();
    diagnostics.loopStats(true);
    const began = performance.now();
    const imported = await app.ingest.importSource(journal.harness, copy);
    const importMs = performance.now() - began;
    const importLoop = diagnostics.loopStats(true);
    // Appends while followed, in 4 MiB steps as an agent writing quickly would.
    app.ingest.startLive(imported.recordingId);
    const appendBegan = performance.now();
    let appended = 0;
    while (appended < appendBytes) {
      const n = copyPrefix(journal.path, copy, base + appended, Math.min(4 * MB, appendBytes - appended));
      if (!n) break;
      appended += n;
      await app.ingest.liveTurn(imported.recordingId);
    }
    while ((await app.ingest.sync(imported.recordingId)).more) { /* drain */ }
    const appendMs = performance.now() - appendBegan;
    const appendLoop = diagnostics.loopStats(true);
    await app.ingest.stopLive(imported.recordingId);
    running = false;
    await Promise.all([beat, list, open]);
    const row = {
      journal: name, mb: Math.round(journal.bytes / MB), workers,
      importS: Math.round(importMs / 100) / 10, appendS: Math.round(appendMs / 100) / 10, appendedMb: Math.round(appended / MB),
      loopP99ImportMs: importLoop.p99, loopMaxImportMs: importLoop.max, loopP99AppendMs: appendLoop.p99, loopMaxAppendMs: appendLoop.max,
      heartbeatP95Ms: pct(heartbeat, 0.95), heartbeatMaxMs: pct(heartbeat, 1), recordingsP95Ms: pct(recordings, 0.95),
      openP95Ms: pct(opens, 0.95), openMaxMs: pct(opens, 1), rssMb: Math.round(process.memoryUsage().rss / MB),
    };
    console.log(JSON.stringify(row));
    results.push(row);
  }
  if (session) {
    const { profile: cpu } = await session.post('Profiler.stop');
    writeFileSync(join(out, `${label}.cpuprofile`), JSON.stringify(cpu));
    session.disconnect();
  }
  await server.close();
  await app.close();
  diagnostics.stop();
  writeFileSync(join(out, `${label}.json`), JSON.stringify(results, null, 2));
  console.log(`results: ${join(out, `${label}.json`)}`);
} finally {
  if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true });
}
