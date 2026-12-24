// PERF-3: how responsive the page stays while it follows a large live session (targets of 10 December).
// Opt-in, local only. Each run copies one real journal into a scratch directory (the source is only
// read), starts the daemon in its own process on a scratch store and scratch harness homes, opens the
// session in a real browser, then appends invented turns to the copy, as a harness would, and measures:
//   - append to the whole step visible in the viewport (two frames painted);
//   - input latency (key presses sent every 100 ms, without waiting for the page) and long tasks;
//   - page heap, DOM size and daemon memory after each append.
// Only sizes, counts, timings and 8-character id prefixes are printed. Nothing from a journal is.
//
//   pnpm ui:build
//   node scripts/bench-live-steps.ts [--runs 3] [--steps 30] [--no-burst] [--gap ms] [--phases] [--label main] <journal...>
import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, createReadStream, createWriteStream, fstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';

const self = fileURLToPath(import.meta.url);
const arg = (name: string, fallback: string) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1]!; };
const has = (name: string) => process.argv.includes(name);
const epoch = () => performance.timeOrigin + performance.now();
const sleep = (ms: number) => new Promise<void>(ok => setTimeout(ok, ms));
const pct = (xs: number[], p: number) => xs.length ? [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil(xs.length * p) - 1)]! : 0;
const max = (xs: number[]) => xs.length ? Math.max(...xs) : 0;
const round = (n: number) => Math.round(n);

// ── the daemon process ───────────────────────────────────────────────────────────────────────
async function daemon() {
  const { App } = await import('../apps/daemon/src/app.ts');
  const { startServer } = await import('../apps/daemon/src/server.ts');
  const app = new App(process.env.DRISHYA_HOME!);
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  const commits: number[] = [];
  app.ingest.on('change', () => commits.push(performance.timeOrigin + performance.now()));
  process.on('message', async (m: { id: number; type: string; adapterId?: string; path?: string; recordingId?: string }) => {
    try {
      let value: unknown;
      if (m.type === 'import') {
        // The one-time legacy rescan runs first so that it cannot ingest a timed append.
        await app.ingest.rescanLegacyCodex();
        const start = performance.now();
        const imported = await app.ingest.importSource(m.adapterId!, m.path!);
        value = { recordingId: imported.recordingId, importMs: performance.now() - start, observations: app.store.countObservations(imported.recordingId) };
      } else if (m.type === 'serve') {
        app.ingest.startLive(m.recordingId!);
        server = await startServer({ app, port: 0, ...(process.env.DRISHYA_BENCH_UI ? { uiDir: process.env.DRISHYA_BENCH_UI } : {}) });
        value = { url: server.launchUrl };
      } else if (m.type === 'sample') {
        value = { rssMiB: process.memoryUsage.rss() / 1048576, observations: app.store.countObservations(m.recordingId!), commits: commits.splice(0) };
      } else if (m.type === 'close') {
        if (server) await server.close();
        await app.close();
        process.send!({ id: m.id, value: true }, undefined, undefined, () => process.exit(0));
        return;
      }
      process.send!({ id: m.id, value });
    } catch (error) {
      process.send!({ id: m.id, error: (error as Error).name });
    }
  });
  process.send!({ id: 0, value: 'ready' });
}

function client(child: ChildProcess) {
  let next = 1;
  const waiting = new Map<number, { ok(v: unknown): void; fail(e: Error): void }>();
  const ready = new Promise<void>((ok, fail) => { waiting.set(0, { ok: () => ok(), fail }); });
  child.on('message', (m: { id: number; value?: unknown; error?: string }) => {
    const w = waiting.get(m.id); waiting.delete(m.id);
    if (m.error) w?.fail(new Error(`daemon: ${m.error}`)); else w?.ok(m.value);
  });
  child.on('exit', code => { for (const w of waiting.values()) w.fail(new Error(`daemon exited (${code})`)); waiting.clear(); });
  return {
    ready,
    call<T>(type: string, extra: object = {}): Promise<T> {
      const id = next++;
      return new Promise<T>((ok, fail) => { waiting.set(id, { ok: ok as (v: unknown) => void, fail }); child.send({ id, type, ...extra }); });
    },
  };
}

// ── the invented turns ───────────────────────────────────────────────────────────────────────
type Harness = 'codex' | 'claude-code';
interface Shape { cwd: string; sessionId: string; version: string; gitBranch: string; model: string; parent: string | null }

/** Invented source-like text of about `bytes` bytes. */
function filler(bytes: number, seed: string) {
  const lines: string[] = [];
  for (let n = 0, size = 0; size < bytes; n++) {
    const line = `export const ${seed}_${n} = (value: number) => value * ${n % 97} + ${(n * 31) % 1009}; // invented line`;
    lines.push(line); size += line.length + 1;
  }
  return lines.join('\n').slice(0, bytes);
}

/** One agent turn of about `target` appended bytes: shell calls with output, one edit, then a note carrying the token. */
function turn(harness: Harness, shape: Shape, token: string, target: number): string {
  const calls = target < 50_000 ? 2 : target < 500_000 ? 5 : 8;
  // A Claude result is journaled twice (tool_result and toolUseResult), so each copy is half.
  const each = Math.max(500, Math.floor((target - calls * 700 - 3000) / calls / (harness === 'codex' ? 1 : 2)));
  const out: object[] = [];
  const stamp = () => new Date().toISOString();
  const patchOld = 'export const limit = 10;', patchNew = `export const limit = 20; // ${token}`;
  if (harness === 'codex') {
    for (let i = 0; i < calls; i++) {
      const id = `call_${randomUUID().replaceAll('-', '')}`;
      out.push({ timestamp: stamp(), type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: id, arguments: JSON.stringify({ cmd: `echo ${token} part ${i + 1}` }) } });
      out.push({ timestamp: stamp(), type: 'response_item', payload: { type: 'function_call_output', call_id: id, output: filler(each, `v${i}`) } });
    }
    const id = `call_${randomUUID().replaceAll('-', '')}`;
    out.push({ timestamp: stamp(), type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: id, input: `*** Begin Patch\n*** Update File: perf3-scratch.ts\n@@\n-${patchOld}\n+${patchNew}\n*** End Patch\n` } });
    out.push({ timestamp: stamp(), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: id, output: 'Success. Updated the following files:\nM perf3-scratch.ts\n' } });
    out.push({ timestamp: stamp(), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Step ${token} is done.` }] } });
  } else {
    const record = (type: 'assistant' | 'user', message: object, extra: object = {}) => {
      const uuid = randomUUID();
      out.push({ parentUuid: shape.parent, isSidechain: false, type, uuid, timestamp: stamp(), userType: 'external', cwd: shape.cwd, sessionId: shape.sessionId, version: shape.version, gitBranch: shape.gitBranch, message, ...extra });
      shape.parent = uuid;
    };
    const assistant = (content: object, stop: string) => record('assistant', { id: `msg_${randomUUID().replaceAll('-', '').slice(0, 24)}`, type: 'message', role: 'assistant', model: shape.model, content: [content], stop_reason: stop, usage: { input_tokens: 10, output_tokens: 10 } }, { requestId: `req_${randomUUID().slice(0, 12)}` });
    const call = (name: string, input: object, result: string, toolUseResult: object) => {
      const id = `toolu_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
      assistant({ type: 'tool_use', id, name, input }, 'tool_use');
      record('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result }] }, { toolUseResult });
    };
    for (let i = 0; i < calls; i++) {
      const stdout = filler(each, `v${i}`);
      call('Bash', { command: `echo ${token} part ${i + 1}`, description: 'Print one part' }, stdout, { stdout, stderr: '', interrupted: false });
    }
    const file = join(shape.cwd, 'perf3-scratch.ts');
    call('Edit', { file_path: file, old_string: patchOld, new_string: patchNew }, 'The file has been updated.', { filePath: file, oldString: patchOld, newString: patchNew, structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [`-${patchOld}`, `+${patchNew}`] }] });
    assistant({ type: 'text', text: `Step ${token} is done.` }, 'end_turn');
  }
  return out.map(r => JSON.stringify(r)).join('\n') + '\n';
}

/** The fields an appended record must share with the journal it continues. Values stay in memory. */
function shapeOf(harness: Harness, path: string): Shape {
  // The size is read from the open file, so it cannot change between the check and the read.
  const fd = openSync(path, 'r');
  let buf: Buffer;
  try {
    const size = fstatSync(fd).size;
    buf = Buffer.alloc(Math.min(size, 8 * 1048576));
    readSync(fd, buf, 0, buf.length, size - buf.length);
  } finally { closeSync(fd); }
  const shape: Shape = { cwd: '', sessionId: randomUUID(), version: '2.0.0', gitBranch: 'main', model: 'claude-sonnet-4-5', parent: null };
  if (harness === 'codex') return shape;
  for (const line of buf.toString('utf8').split('\n').slice(1).reverse()) {
    let r: { type?: string; uuid?: string; cwd?: string; sessionId?: string; version?: string; gitBranch?: string; isSidechain?: boolean; message?: { model?: string } };
    try { r = JSON.parse(line); } catch { continue; }
    if (r.type !== 'assistant' || r.isSidechain || !r.uuid || !r.cwd) continue;
    return { cwd: r.cwd, sessionId: r.sessionId ?? shape.sessionId, version: r.version ?? shape.version, gitBranch: r.gitBranch ?? shape.gitBranch, model: r.message?.model ?? shape.model, parent: r.uuid };
  }
  throw new Error('no assistant record near the end of the journal');
}

/** Copies the journal (decompressing a .zst) and drops a half-written last line. */
async function snapshot(source: string, target: string) {
  const zst = source.endsWith('.zst');
  let tail = Buffer.alloc(0);
  // Only whole lines are written: what follows the last newline is held back and never flushed.
  const wholeLines = new Transform({ transform(chunk: Buffer, _e, done) {
    const at = chunk.lastIndexOf(10);
    if (at < 0) { tail = Buffer.concat([tail, chunk]); return done(); }
    const out = Buffer.concat([tail, chunk.subarray(0, at + 1)]);
    tail = Buffer.from(chunk.subarray(at + 1));
    done(null, out);
  } });
  const decompress = (zlib as unknown as { createZstdDecompress(): Transform }).createZstdDecompress;
  if (zst) await pipeline(createReadStream(source), decompress(), wholeLines, createWriteStream(target));
  else await pipeline(createReadStream(source), wholeLines, createWriteStream(target));
}

// ── the page probe ───────────────────────────────────────────────────────────────────────────
interface Probe {
  longTasks: { start: number; ms: number }[];
  inputs: { start: number; ms: number; id: number }[];
  frames: { start: number; ms: number; blocking: number; scripts: { name: string; ms: number; layout: number }[] }[];
  wait(token: string, timeoutMs: number): Promise<number | null>;
}
declare global { interface Window { __perf3?: Probe } }

function installProbe() {
  const at = (t: number) => performance.timeOrigin + t;
  const probe: Probe = {
    longTasks: [], inputs: [], frames: [],
    wait(token, timeoutMs) {
      return new Promise(done => {
        let dirty = true, found: Element | undefined;
        const observer = new MutationObserver(() => { dirty = true; });
        observer.observe(document.body, { subtree: true, childList: true, characterData: true });
        const stop = (value: number | null) => { observer.disconnect(); clearTimeout(timer); done(value); };
        const timer = setTimeout(() => stop(null), timeoutMs);
        const needle = `Step ${token} is done.`;
        const tick = () => {
          if (found && !found.isConnected) { found = undefined; dirty = true; }
          if (!found && dirty) {
            dirty = false;
            let node = [...document.querySelectorAll('.passage-slot')].reverse().find(el => el.textContent?.includes(needle)) as Element | undefined;
            while (node) { const child: Element | undefined = [...node.children].find(el => el.textContent?.includes(needle)); if (!child) break; node = child; }
            found = node;
          }
          if (found) {
            const r = found.getBoundingClientRect();
            if (r.height > 0 && r.bottom > 0 && r.top < innerHeight) { requestAnimationFrame(() => requestAnimationFrame(() => stop(performance.timeOrigin + performance.now()))); return; }
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    },
  };
  window.__perf3 = probe;
  const observe = (type: string, each: (e: PerformanceEntry) => void, extra: object = {}) => {
    try { new PerformanceObserver(list => list.getEntries().forEach(each)).observe({ type, ...extra } as PerformanceObserverInit); } catch { /* not supported */ }
  };
  observe('longtask', e => probe.longTasks.push({ start: at(e.startTime), ms: e.duration }));
  observe('event', e => { const ev = e as PerformanceEventTiming & { interactionId?: number }; if (ev.name === 'keydown' || ev.name === 'keyup') probe.inputs.push({ start: at(ev.startTime), ms: ev.duration, id: ev.interactionId ?? 0 }); }, { durationThreshold: 16 });
  observe('long-animation-frame', e => {
    const f = e as unknown as { startTime: number; duration: number; blockingDuration: number; scripts: { sourceFunctionName: string; sourceURL: string; invoker: string; duration: number; forcedStyleAndLayoutDuration: number }[] };
    probe.frames.push({ start: at(f.startTime), ms: f.duration, blocking: f.blockingDuration, scripts: f.scripts.map(s => ({ name: `${s.sourceFunctionName || s.invoker} ${s.sourceURL.split('/').pop()}`, ms: s.duration, layout: s.forcedStyleAndLayoutDuration })) });
  });
}

// ── one run ──────────────────────────────────────────────────────────────────────────────────
const SIZES = [14 * 1024, 100 * 1024, 1024 * 1024];
const BURST = 16 * 1048576;

async function measure(source: string) {
  const { chromium } = await import('@playwright/test');
  const harness: Harness = /[\\/]\.claude[\\/]/.test(source) ? 'claude-code' : 'codex';
  const dir = mkdtempSync(join(tmpdir(), 'drishya-perf3-'));
  let child: ChildProcess | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const copy = join(dir, basename(source).replace(/\.zst$/, ''));
    await snapshot(source, copy);
    const sourceBytes = statSync(copy).size;
    const env: NodeJS.ProcessEnv = { ...process.env, DRISHYA_HOME: join(dir, 'data') };
    for (const key of ['DRISHYA_CODEX_HOME', 'CODEX_HOME', 'DRISHYA_CLAUDE_HOME', 'DRISHYA_ANTIGRAVITY_HOME', 'DRISHYA_ANTIGRAVITY_CONFIG']) env[key] = join(dir, 'empty-home', key);
    if (has('--phases')) env.DRISHYA_HISTORY_TIMING = '1';
    // The history worker's own timings (--phases only) stay in an ignored local log: numbers and method names.
    const log = has('--phases') ? openSync(resolve('.local', 'perf3', 'daemon.log'), 'w') : 'ignore';
    child = fork(self, ['--daemon'], { env, stdio: ['ignore', 'ignore', log, 'ipc'] });
    const daemonApi = client(child);
    await daemonApi.ready;
    const imported = await daemonApi.call<{ recordingId: string; importMs: number; observations: number }>('import', { adapterId: harness, path: copy });
    const { url } = await daemonApi.call<{ url: string }>('serve', { recordingId: imported.recordingId });

    browser = await chromium.launch({ channel: process.env.DRISHYA_BROWSER_CHANNEL || undefined });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference' });
    // --phases adds the product's own developer probe (notice, data, paint) and request timings, to place a slow step.
    if (has('--phases')) await page.addInitScript(() => localStorage.setItem('drishya.liveProbe', '1'));
    await page.goto(url);
    await page.waitForSelector('.mh-session-list, .mh-results, .home', { timeout: 60_000 });
    await page.evaluate(id => { location.hash = `#/r/${id}`; }, imported.recordingId);
    await page.reload();
    const openAt = epoch();
    const setup = page.getByRole('dialog', { name: 'Set up repository', exact: true });
    const history = page.locator('.history');
    await setup.or(history).first().waitFor({ timeout: 180_000 });
    if (await setup.isVisible()) await setup.getByRole('button', { name: 'Open without', exact: true }).click().catch(() => {});
    await page.locator('.passage-slot').first().waitFor({ timeout: 180_000 });
    const openMs = epoch() - openAt;
    await page.evaluate(installProbe);
    // Let the quiet background load finish: no long task for five seconds, at least ten in all.
    const settleStart = epoch();
    for (;;) {
      await sleep(1000);
      const last = await page.evaluate(() => { const t = window.__perf3!.longTasks.at(-1); return t ? t.start + t.ms : 0; });
      if ((epoch() - settleStart > 10_000 && epoch() - last > 5000) || epoch() - settleStart > 60_000) break;
    }
    const cdp = await page.context().newCDPSession(page);
    const memory = async () => {
      await cdp.send('HeapProfiler.collectGarbage');
      const heap = await cdp.send('Runtime.getHeapUsage') as { usedSize: number };
      const dom = await page.evaluate(() => document.querySelectorAll('*').length);
      const d = await daemonApi.call<{ rssMiB: number; observations: number; commits: number[] }>('sample', { recordingId: imported.recordingId });
      return { heapMiB: heap.usedSize / 1048576, domNodes: dom, daemonRssMiB: d.rssMiB, observations: d.observations, commits: d.commits };
    };

    const shape = shapeOf(harness, copy);
    const attribution = new Map<string, { ms: number; layout: number; n: number }>();
    const step = async (token: string, text: string) => {
      const found = page.evaluate(({ t }) => window.__perf3!.wait(t, 90_000), { t: token });
      // Presses are sent on a fixed clock and not awaited, so a blocked page queues them and shows the delay.
      let pressing = true, sent = 0;
      const pending: Promise<unknown>[] = [];
      const presser = (async () => { while (pressing) { sent++; pending.push(page.keyboard.press('Shift').catch(() => {})); await sleep(100); } })();
      await sleep(150);
      const appendAt = epoch();
      appendFileSync(copy, text);
      const visibleAt = await found;
      await sleep(1200);
      pressing = false; await presser; await Promise.all(pending);
      await sleep(300);
      const data = await page.evaluate(() => { const p = window.__perf3!; return { longTasks: p.longTasks.splice(0), inputs: p.inputs.splice(0), frames: p.frames.splice(0) }; });
      const during = data.longTasks.filter(t => t.start + t.ms >= appendAt).map(t => t.ms);
      const byPress = new Map<string, number>();
      for (const e of data.inputs) { const key = e.id ? `i${e.id}` : `t${round(e.start / 50)}`; byPress.set(key, Math.max(byPress.get(key) ?? 0, e.ms)); }
      const inputs = [...byPress.values()];
      while (inputs.length < sent) inputs.push(16); // presses below the 16 ms reporting threshold
      for (const f of data.frames.filter(f => f.start + f.ms >= appendAt)) for (const s of f.scripts) { const a = attribution.get(s.name) ?? { ms: 0, layout: 0, n: 0 }; a.ms += s.ms; a.layout += s.layout; a.n++; attribution.set(s.name, a); }
      const { commits, ...used } = await memory();
      const phases = has('--phases') ? await page.evaluate(since => ({
        marks: (window.__drishyaLiveProbe ?? []).filter(m => m.at >= since).map(m => [m.kind, Math.round(m.at - since)] as const),
        requests: (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
          .map(e => ({ path: new URL(e.name).pathname.replace(/rec_[0-9a-z]+/g, 'REC').replace(/[0-9a-f]{16,}/g, 'ID'), start: Math.round(performance.timeOrigin + e.startTime - since), end: Math.round(performance.timeOrigin + e.responseEnd - since), bytes: e.encodedBodySize }))
          .filter(e => e.path.startsWith('/v1/') && e.start >= 0),
      }), appendAt) : undefined;
      if (has('--phases')) await page.evaluate(() => performance.clearResourceTimings());
      const committed = commits.filter(c => c >= appendAt).map(c => Math.round(c - appendAt));
      return { bytes: Buffer.byteLength(text), visibleMs: visibleAt === null ? null : visibleAt - appendAt, longTasks: during, inputs, ...used, ...(phases ? { phases: { committed, ...phases } } : {}) };
    };

    const steps = Number(arg('--steps', '30'));
    const baseline = await memory();
    const results: Awaited<ReturnType<typeof step>>[] = [];
    for (let i = 0; i < steps; i++) {
      const token = `perf3x${i}q`;
      results.push(await step(token, turn(harness, shape, token, SIZES[i % SIZES.length]!)));
      // An extra pause between steps, for work the daemon puts off until appends stop (--gap 1000 lands on it).
      await sleep(Number(arg('--gap', '0')));
    }
    let burst: Awaited<ReturnType<typeof step>> | undefined;
    if (!has('--no-burst')) {
      const parts: string[] = [];
      for (let size = 0, i = 0; size < BURST; i++) { const t = turn(harness, shape, `perf3burst${i}q`, 100 * 1024); parts.push(t); size += t.length; }
      burst = await step(`perf3burst${parts.length - 1}q`, parts.join(''));
    }

    const visible = (rows: typeof results) => rows.map(r => r.visibleMs ?? Infinity);
    const bySize = Object.fromEntries(SIZES.map((size, k) => { const xs = visible(results.filter((_, i) => i % SIZES.length === k)); return [`${round(size / 1024)}KB`, { n: xs.length, p50: round(pct(xs, .5)), p95: round(pct(xs, .95)), max: round(max(xs)) }]; }));
    const inputs = results.flatMap(r => r.inputs), tasks = results.flatMap(r => r.longTasks);
    const series = (key: 'heapMiB' | 'domNodes' | 'daemonRssMiB') => { const xs = results.map(r => r[key]); const mid = (v: number[]) => pct(v, .5); return { before: round(baseline[key]), first5: round(mid(xs.slice(0, 5))), last5: round(mid(xs.slice(-5))), end: round(xs.at(-1) ?? 0) }; };
    const summary = {
      harness, sourceBytes, importMs: round(imported.importMs), openMs: round(openMs),
      observations: { imported: imported.observations, end: (burst ?? results.at(-1))?.observations },
      steps: results.length, missed: results.filter(r => r.visibleMs === null).length,
      visibleMs: { p50: round(pct(visible(results), .5)), p95: round(pct(visible(results), .95)), max: round(max(visible(results))), bySize },
      input: { n: inputs.length, p95: round(pct(inputs, .95)), max: round(max(inputs)) },
      longTasks: { n: tasks.length, p95: round(pct(tasks, .95)), max: round(max(tasks)) },
      memory: { pageHeapMiB: series('heapMiB'), domNodes: series('domNodes'), daemonRssMiB: series('daemonRssMiB') },
      ...(burst ? { burst: { bytes: burst.bytes, visibleMs: burst.visibleMs === null ? null : round(burst.visibleMs), inputP95: round(pct(burst.inputs, .95)), inputMax: round(max(burst.inputs)), longTaskMax: round(max(burst.longTasks)), pageHeapMiB: round(burst.heapMiB), daemonRssMiB: round(burst.daemonRssMiB) } } : {}),
    };
    const detail = {
      summary,
      steps: results.map(r => ({ phases: r.phases, bytes: r.bytes, visibleMs: r.visibleMs === null ? null : round(r.visibleMs), inputMax: round(max(r.inputs)), longTaskMax: round(max(r.longTasks)), heapMiB: round(r.heapMiB), domNodes: r.domNodes, daemonRssMiB: round(r.daemonRssMiB), observations: r.observations })),
      // Script time inside long animation frames during the appends, largest first: where to look if a target fails.
      attribution: [...attribution].sort((a, b) => b[1].ms - a[1].ms).slice(0, 20).map(([name, a]) => ({ name, ms: round(a.ms), layoutMs: round(a.layout), n: a.n })),
    };
    await daemonApi.call('close').catch(() => {});
    return detail;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (child && child.exitCode === null) child.kill();
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('benchmark escaped temp');
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

if (has('--daemon')) await daemon();
else if (has('--worker')) {
  const result = await measure(arg('--source', ''));
  process.stdout.write(JSON.stringify(result));
  process.exit(0);
} else {
  const runs = Number(arg('--runs', '3')), label = arg('--label', 'main');
  const valued = ['--runs', '--steps', '--label', '--gap'];
  const sources = process.argv.slice(2).filter((v, i, all) => !v.startsWith('--') && !valued.includes(all[i - 1] ?? ''));
  assert.ok(sources.length > 0 && Number.isSafeInteger(runs) && runs >= 1 && runs <= 10, 'usage: node scripts/bench-live-steps.ts [--runs 3] [--steps 30] [--no-burst] [--label main] <journal...>');
  const out = resolve('.local', 'perf3');
  mkdirSync(out, { recursive: true });
  console.log(JSON.stringify({ label, platform: process.platform, node: process.version, cpu: cpus()[0]?.model, logicalCpus: cpus().length, ramGiB: round(totalmem() / 1073741824) }));
  const { spawn } = await import('node:child_process');
  for (const source of sources) {
    const id = basename(source).match(/[0-9a-f]{8}(?=-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[^_]*$)/)?.[0] ?? 'source';
    for (let run = 1; run <= runs; run++) {
      const forwarded = ['--steps', arg('--steps', '30'), ...(has('--no-burst') ? ['--no-burst'] : []), ...(has('--phases') ? ['--phases'] : []), '--gap', arg('--gap', '0')];
      const text = await new Promise<string>((ok, fail) => {
        const child = spawn(process.execPath, [self, '--worker', '--source', resolve(source), ...forwarded], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
        let stdout = '', stderr = '';
        child.stdout.on('data', c => { stdout += c; }); child.stderr.on('data', c => { stderr += c; });
        child.once('error', fail);
        child.once('exit', code => {
          if (code === 0) return ok(stdout);
          // Kept locally for debugging and never printed: an error message can carry journal text.
          writeFileSync(join(out, 'last-error.log'), stderr);
          fail(new Error(`${id} run ${run} failed (${code}); see .local/perf3/last-error.log`));
        });
      });
      const detail = JSON.parse(text) as { summary: object };
      writeFileSync(join(out, `${label}-${id}-run${run}.json`), JSON.stringify(detail, null, 1));
      console.log(JSON.stringify({ id, run, ...detail.summary }));
    }
  }
}
