// #611 acceptance: while Drishya imports and follows a large real Antigravity session, the daemon's thread stays free.
//   event-loop delay p99 < 50 ms · API heartbeat p95 < 5 ms · new lines and late task output visible within about 7 s.
//
//   node scripts/bench-antigravity.ts --session <conversation id prefix> [--workers 2] [--label after] [--lines 120] [--seconds 60]
//
// Local only, no telemetry. It reads the conversation from the Antigravity home (DRISHYA_ANTIGRAVITY_HOME or
// ~/.gemini/antigravity) and copies it into a scratch folder; the harness's files are never written, and it never uses
// your own Drishya home or ports 7878/5180. The daemon runs in this process so its own event-loop histogram is the one
// measured. A viewer is emulated: it holds the change stream and re-reads the history tail on each change. Prints sizes,
// id prefixes and timings only. `--workers 0` reads on the thread, for the before figure. Results go to .local/611/.
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { Session } from 'node:inspector/promises';
import { createAntigravityAdapter } from '../packages/adapter-antigravity/src/index.ts';
import { OUTPUT_LIMIT } from '../packages/adapter-antigravity/src/tasks.ts';
import { App } from '../apps/daemon/src/app.ts';
import { installDiagnostics } from '../apps/daemon/src/diagnostics.ts';
import { startServer } from '../apps/daemon/src/server.ts';

const arg = (name: string, fallback: string) => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? fallback : process.argv[at + 1]!; };
const prefix = arg('session', '');
const workers = Number(arg('workers', '2'));
const label = arg('label', `workers-${workers}`);
const holdBack = Number(arg('lines', '120'));
const seconds = Number(arg('seconds', '60'));
/** Writes a CPU profile of the daemon thread during this phase to .local/611/. */
const profiled = arg('profile', '');
const source = join(process.env.DRISHYA_ANTIGRAVITY_HOME ?? join(homedir(), '.gemini', 'antigravity'), 'brain');
const conversation = prefix ? readdirSync(source).find((name) => name.startsWith(prefix)) : undefined;
if (!conversation) throw new Error('Name a conversation: --session <id prefix>');

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const pct = (values: number[], p: number) => { const s = [...values].sort((a, b) => a - b); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]! * 10) / 10 : NaN; };

const home = mkdtempSync(join(tmpdir(), 'drishya-611-'));
const out = resolve('.local/611');
mkdirSync(out, { recursive: true });
try {
  const root = join(home, 'ag'), copy = join(root, 'brain', conversation);
  cpSync(join(source, conversation), copy, { recursive: true, preserveTimestamps: true });
  const logs = join(copy, '.system_generated', 'logs');
  const full = join(logs, 'transcript_full.jsonl'), short = join(logs, 'transcript.jsonl');
  // Read first and fall back, rather than asking whether the file is there and then using it.
  const read = (path: string) => { try { return readFileSync(path, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; } };
  const whole = read(full);
  const journal = whole === undefined ? short : full;
  if (journal === full) rmSync(short, { force: true });
  const lines = (whole ?? readFileSync(short, 'utf8')).split('\n').filter(Boolean);
  const held = lines.slice(-holdBack);
  const kept = lines.slice(0, -holdBack).join('\n') + '\n';
  writeFileSync(journal, kept);
  const journalMb = Math.round(Buffer.byteLength(kept) / 104857.6) / 10;

  const diagnostics = installDiagnostics(join(home, 'data'), { version: 'bench' });
  const app = new App(join(home, 'data'), { ingestWorkers: workers });
  app.ingest.adapters.splice(app.ingest.adapters.findIndex((a) => a.descriptor.id === 'antigravity'), 1, createAntigravityAdapter([root]));
  const server = await startServer({ app, port: 0, uiDir: join(home, 'no-ui'), watchRoots: [], openFolder: async () => false });
  const headers = { authorization: `Bearer ${server.token}`, 'content-type': 'application/json' };
  const api = async (path: string, init: RequestInit = {}) => {
    const began = performance.now();
    const response = await fetch(`${server.url}${path}`, { ...init, headers });
    await response.arrayBuffer();
    return performance.now() - began;
  };

  // The viewer: the change stream, and one history tail read after each change to this session.
  const stream = new AbortController();
  let watched = '', reading = false, dirty = false;
  const historyMs: number[] = [];
  const reread = async () => {
    if (reading) { dirty = true; return; }
    reading = true;
    do { dirty = false; historyMs.push(await api(`/v1/recordings/${watched}/history`, { method: 'POST', body: JSON.stringify({ tailFirst: true }) }).catch(() => NaN)); } while (dirty && !stream.signal.aborted);
    reading = false;
  };
  const viewer = (async () => {
    const response = await fetch(`${server.url}/v1/changes`, { headers, signal: stream.signal });
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) if (watched && Buffer.from(chunk).includes(watched)) void reread();
  })().catch(() => undefined);

  let heartbeat: number[] = [];
  let beating = true;
  const beat = (async () => { while (beating) { heartbeat.push(await api('/v1/health')); await sleep(50); } })();
  const phases: Record<string, unknown> = {};
  const phase = async (name: string, run: () => Promise<Record<string, unknown> | void>) => {
    heartbeat = [];
    const session = profiled === name ? new Session() : undefined;
    if (session) { session.connect(); await session.post('Profiler.enable'); await session.post('Profiler.start'); }
    diagnostics.loopStats(true);
    const began = performance.now();
    const extra = await run();
    const loop = diagnostics.loopStats(true);
    if (session) { writeFileSync(join(out, `${label}-${name}.cpuprofile`), JSON.stringify((await session.post('Profiler.stop')).profile)); session.disconnect(); }
    phases[name] = { seconds: Math.round((performance.now() - began) / 100) / 10, loopP99Ms: loop.p99, loopMaxMs: loop.max, heartbeatP95Ms: pct(heartbeat, 0.95), heartbeatMaxMs: pct(heartbeat, 1), ...extra };
    console.log(name, JSON.stringify(phases[name]));
  };
  // The stored total, not a row count: counting a large session every few milliseconds would itself load the thread.
  const countRow = app.store.db.prepare('SELECT observation_count AS n FROM recordings WHERE id = ?');
  const count = (id: string) => Number((countRow.get(id) as { n: number }).n);
  /** How long until the session holds more than it did, as a viewer would see it. */
  const visible = async (id: string, before: number) => {
    const began = performance.now();
    while (count(id) <= before && performance.now() - began < 60_000) await sleep(20);
    return performance.now() - began;
  };

  let id = '';
  await sleep(500);
  await phase('import', async () => {
    id = (await app.ingest.importSource('antigravity', journal)).recordingId;
    watched = id;
    return { observations: count(id) };
  });
  await phase('follow-idle', async () => { app.ingest.startLive(id); await sleep(seconds * 1000); });
  await phase('append', async () => {
    const steps = 12, per = Math.ceil(held.length / steps), waits: number[] = [];
    for (let i = 0; i < held.length; i += per) {
      const before = count(id), began = performance.now();
      appendFileSync(journal, held.slice(i, i + per).join('\n') + '\n');
      waits.push(await visible(id, before));
      await sleep(Math.max(0, (seconds * 1000) / steps - (performance.now() - began)));
    }
    return { appendedLines: held.length, visibleMedianMs: pct(waits, 0.5), visibleMaxMs: pct(waits, 1) };
  });
  // Late output of commands still without a recorded result, after their logs have been quiet for over a minute.
  await sleep(65_000);
  await phase('late-output', async () => {
    const open = new Map<string, boolean>();
    for (const o of app.store.observationsOfKinds(id, ['tool.result'])) {
      const p = o.payload as { nativeTaskId?: string; status?: string };
      if (p.nativeTaskId) open.set(p.nativeTaskId, p.status === 'running');
    }
    const tasks = join(copy, '.system_generated', 'tasks'), present = new Set(readdirSync(tasks));
    const logsOfOpen = [...open].filter(([, running]) => running).map(([task]) => `${task.split('/').at(-1)}.log`).filter((name) => present.has(name)).map((name) => join(tasks, name))
      // Only the start of a larger log is captured, so text added at its end would never show.
      .filter((path) => readFileSync(path).length < OUTPUT_LIMIT - 1024).slice(0, 5);
    const waits: number[] = [];
    for (const path of logsOfOpen) {
      const before = count(id);
      appendFileSync(path, '\nlate output written by the benchmark');
      waits.push(await visible(id, before));
      await sleep(2_000);
    }
    return { tasks: logsOfOpen.length, visibleMedianMs: pct(waits, 0.5), visibleMaxMs: pct(waits, 1) };
  });

  beating = false;
  await beat;
  stream.abort();
  await viewer;
  const result = { label, workers, session: conversation.slice(0, 8), journalMb, phases, historyReads: historyMs.length, historyP50Ms: pct(historyMs, 0.5), historyP95Ms: pct(historyMs, 0.95), rssMb: Math.round(process.memoryUsage().rss / 1048576) };
  console.log(JSON.stringify(result));
  writeFileSync(join(out, `${label}.json`), JSON.stringify(result, null, 2));
  await app.ingest.stopLive(id);
  await server.close();
  await app.close();
  diagnostics.stop();
} finally {
  if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true });
}
