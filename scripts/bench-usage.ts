// What Drishya costs while a person uses it, and while it only sits open: page load, idle CPU of the page and of the
// daemon, requests sent, code loaded but never run, and opening and scrolling one session.
//
// Opt-in and local only. One run copies one real journal into a scratch directory (the source is only read), starts the
// daemon in its own process on a scratch store, and drives a real browser. Only sizes, counts, timings and route names are
// printed; nothing from a journal is. Takes about a minute.
//
//   pnpm ui:build
//   node scripts/bench-usage.ts [--idle 10] [--label main] [--real-homes] [--profile] <journal>
//
// `--real-homes` lets Home discover this computer's own sessions (read-only, as the product does); without it the harness
// homes are empty, so Home's own cost is measured without them. `--profile` adds the functions each phase spent its time in
// (build the UI with `--minify false` to read the page's names). DRISHYA_BENCH_UI serves another build of the page, to compare
// two on a busy computer; the counts of layouts and style passes do not depend on its load, the times do.
import { fork } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const arg = (name: string, fallback: string) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1]!; };
const has = (name: string) => process.argv.includes(name);
const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));
const round = (n: number) => Math.round(n * 10) / 10;

interface CpuProfile { nodes: { id: number; callFrame: { functionName: string; url: string; lineNumber: number }; children?: number[] }[]; samples?: number[]; timeDeltas?: number[] }
/** The functions with the most self time, in ms. A browser call (a layout read, a query) is charged to the function that made it. */
function top(profile: CpuProfile, n = 16) {
  const self = new Map<number, number>(), nodes = new Map(profile.nodes.map((node) => [node.id, node])), parent = new Map<number, number>();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  profile.samples?.forEach((id, i) => self.set(id, (self.get(id) ?? 0) + (profile.timeDeltas![i] ?? 0) / 1000));
  const by = new Map<string, number>();
  for (const node of profile.nodes) {
    let owner = node, via = '';
    if (!node.callFrame.url) {
      if (/^\((idle|program|root)\)/.test(node.callFrame.functionName)) continue;
      via = `${node.callFrame.functionName} from `;
      for (let up = parent.get(node.id); up !== undefined && !owner.callFrame.url; up = parent.get(up)) owner = nodes.get(up)!;
    }
    const f = owner.callFrame, name = `${via}${f.functionName || '(anonymous)'} ${basename(f.url)}:${f.lineNumber + 1}`;
    by.set(name, (by.get(name) ?? 0) + (self.get(node.id) ?? 0));
  }
  return [...by].sort((x, y) => y[1] - x[1]).slice(0, n).map(([name, ms]) => `${round(ms)} ${name}`);
}

async function daemon() {
  const { Session } = await import('node:inspector/promises');
  const inspector = new Session();
  if (has('--profile')) { inspector.connect(); await inspector.post('Profiler.enable'); }
  const began = performance.now();
  const { App } = await import('../apps/daemon/src/app.ts');
  const { startServer } = await import('../apps/daemon/src/server.ts');
  const { installDiagnostics } = await import('../apps/daemon/src/diagnostics.ts');
  installDiagnostics(process.env.DRISHYA_HOME!); // as `drishya serve` does: its timers are part of the idle cost
  const app = new App(process.env.DRISHYA_HOME!);
  const server = await startServer({ app, port: 0, ...(process.env.DRISHYA_BENCH_UI ? { uiDir: process.env.DRISHYA_BENCH_UI } : {}) });
  process.on('message', async (m: { id: number; type: string; adapterId?: string; path?: string; recordingId?: string }) => {
    let value: unknown;
    if (m.type === 'import') value = (await app.ingest.importSource(m.adapterId!, m.path!)).recordingId;
    else if (m.type === 'follow') { app.ingest.startLive(m.recordingId!); value = true; }
    else if (m.type === 'sample') { const cpu = process.cpuUsage(); value = { cpuMs: (cpu.user + cpu.system) / 1000, rssMiB: process.memoryUsage.rss() / 1048576 }; }
    else if (m.type === 'profile-start') { await inspector.post('Profiler.start'); value = true; }
    else if (m.type === 'profile-stop') value = top((await inspector.post('Profiler.stop')).profile as CpuProfile);
    else if (m.type === 'close') { await server.close(); await app.close(); process.send!({ id: m.id, value: true }, undefined, undefined, () => process.exit(0)); return; }
    process.send!({ id: m.id, value });
  });
  process.send!({ id: 0, value: { url: server.launchUrl, startMs: performance.now() - began } });
}

async function main() {
  const { chromium } = await import('@playwright/test');
  const valued = ['--idle', '--label'];
  const source = process.argv.slice(2).find((v, i, all) => !v.startsWith('--') && !valued.includes(all[i - 1] ?? ''));
  if (!source) throw new Error('usage: node scripts/bench-usage.ts [--idle 10] [--label main] [--real-homes] <journal>');
  const idleSeconds = Number(arg('--idle', '10'));
  const harness = basename(source).startsWith('rollout-') ? 'codex' : 'claude-code';
  const dir = mkdtempSync(join(tmpdir(), 'drishya-usage-'));
  const env: NodeJS.ProcessEnv = { ...process.env, DRISHYA_HOME: join(dir, 'data'), DRISHYA_RUNTIME_DIR: join(dir, 'run') };
  if (!has('--real-homes')) for (const [key, name] of [['DRISHYA_CLAUDE_HOME', 'claude'], ['DRISHYA_CODEX_HOME', 'codex'], ['DRISHYA_ANTIGRAVITY_HOME', 'antigravity']] as const) { env[key] = join(dir, name); mkdirSync(env[key]!); }
  const child = fork(fileURLToPath(import.meta.url), ['--daemon', ...(has('--profile') ? ['--profile'] : [])], { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  let next = 1;
  const waiting = new Map<number, (v: unknown) => void>();
  child.on('message', (m: { id: number; value: unknown }) => { waiting.get(m.id)?.(m.value); waiting.delete(m.id); });
  const ready = new Promise<{ url: string; startMs: number }>((ok) => waiting.set(0, ok as (v: unknown) => void));
  const call = <T,>(type: string, extra: object = {}) => new Promise<T>((ok) => { const id = next++; waiting.set(id, ok as (v: unknown) => void); child.send({ id, type, ...extra }); });
  const browser = await chromium.launch({ channel: process.env.DRISHYA_BROWSER_CHANNEL || undefined });
  try {
    const { url, startMs } = await ready;
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.startPreciseCoverage', { callCount: false, detailed: true });
    const requests: string[] = [];
    let transferred = 0;
    page.on('request', (r) => { const path = new URL(r.url()).pathname.replace(/rec_[A-Za-z0-9]+|[0-9a-f]{16,}/g, ':id'); requests.push(path); });
    page.on('response', (r) => { transferred += Number(r.headers()['content-length'] ?? 0); });
    const metrics = async () => {
      const { metrics: all } = await cdp.send('Performance.getMetrics');
      const m = Object.fromEntries(all.map((x) => [x.name, x.value]));
      return { task: m.TaskDuration! * 1000, script: m.ScriptDuration! * 1000, style: m.RecalcStyleDuration! * 1000, layout: m.LayoutDuration! * 1000, layouts: m.LayoutCount!, styles: m.RecalcStyleCount!, heap: m.JSHeapUsedSize! / 1048576, nodes: m.Nodes! };
    };
    const profiles: Record<string, { page: string[]; daemon: string[] }> = {};
    const profiled = async <T,>(name: string, work: () => Promise<T>): Promise<T> => {
      if (!has('--profile')) return work();
      await cdp.send('Profiler.start'); await call('profile-start');
      const value = await work();
      profiles[name] = { page: top((await cdp.send('Profiler.stop')).profile as CpuProfile), daemon: await call<string[]>('profile-stop') };
      return value;
    };
    /** Cost per second of a quiet spell: page main-thread time, daemon CPU (all its threads) and requests. */
    const idle = async () => {
      await sleep(3000); // let what the last action started finish first
      const p0 = await metrics(), d0 = await call<{ cpuMs: number }>('sample'), n0 = requests.length, t0 = performance.now();
      await sleep(idleSeconds * 1000);
      const p1 = await metrics(), d1 = await call<{ cpuMs: number; rssMiB: number }>('sample'), s = (performance.now() - t0) / 1000;
      const routes: Record<string, number> = {};
      for (const path of requests.slice(n0)) routes[path] = (routes[path] ?? 0) + 1;
      return { pageMsPerS: round((p1.task - p0.task) / s), styleMsPerS: round((p1.style - p0.style) / s), layoutsPerS: round((p1.layouts - p0.layouts) / s), stylesPerS: round((p1.styles - p0.styles) / s), daemonMsPerS: round((d1.cpuMs - d0.cpuMs) / s), requestsPerMin: round((requests.length - n0) / s * 60), routes, heapMiB: round(p1.heap), nodes: p1.nodes, daemonRssMiB: round(d1.rssMiB) };
    };

    const t0 = performance.now();
    await page.goto(url, { waitUntil: 'load' });
    await page.locator('#root > *').first().waitFor();
    const homeMs = performance.now() - t0;
    await sleep(1500);
    const load = await metrics();
    const { result } = await cdp.send('Profiler.takePreciseCoverage');
    let total = 0, used = 0;
    for (const script of result) {
      if (!script.url.includes('/assets/')) continue;
      const size = script.functions[0]?.ranges[0]?.endOffset ?? 0;
      const live = new Uint8Array(size).fill(1); // later, narrower ranges override the wider ones before them
      for (const f of script.functions) for (const r of f.ranges) live.fill(r.count ? 1 : 0, r.startOffset, r.endOffset);
      total += size; used += live.reduce((a, b) => a + b, 0);
    }
    const assets = requests.filter((p) => p.startsWith('/assets/')).length;
    const home = { readyMs: round(homeMs), taskMs: round(load.task), scriptMs: round(load.script), styleMs: round(load.style), assets, transferredKB: Math.round(transferred / 1024), scriptKB: Math.round(total / 1024), unusedScriptPct: Math.round((1 - used / Math.max(1, total)) * 100) };
    await cdp.send('Profiler.stopPreciseCoverage'); // it slows what follows
    const homeIdle = await profiled('homeIdle', idle);

    const journal = join(dir, basename(source));
    copyFileSync(source, journal);
    const recordingId = await call<string>('import', { adapterId: harness, path: journal });
    await call('follow', { recordingId });
    const openMs = await profiled('open', async () => {
      const began = performance.now();
      await page.evaluate((id) => { location.hash = `#/r/${id}`; }, recordingId);
      await page.reload();
      await page.locator('.history article.op-shell').first().waitFor({ timeout: 60_000 });
      return performance.now() - began;
    });
    const opened = await metrics();
    const sessionIdle = await profiled('sessionIdle', idle);

    // Scroll back through the history as a reader does: a wheel notch every 50 ms.
    await page.evaluate(() => {
      const w = window as unknown as { __frames: number[]; __tasks: number[] };
      w.__frames = []; w.__tasks = [];
      new PerformanceObserver((l) => { for (const e of l.getEntries()) w.__tasks.push(e.duration); }).observe({ type: 'longtask' });
      let last = performance.now();
      const tick = (t: number) => { w.__frames.push(t - last); last = t; requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    });
    await page.mouse.move(720, 450);
    const s0 = await metrics();
    await profiled('scroll', async () => { for (let i = 0; i < 120; i++) { await page.mouse.wheel(0, -240); await sleep(50); } });
    const s1 = await metrics();
    const { frames, tasks } = await page.evaluate(() => { const w = window as unknown as { __frames: number[]; __tasks: number[] }; return { frames: w.__frames.slice(2).sort((a, b) => a - b), tasks: w.__tasks }; });
    const at = (p: number) => round(frames[Math.max(0, Math.ceil(frames.length * p) - 1)] ?? 0);
    const scroll = { frameP50: at(.5), frameP95: at(.95), frameMax: at(1), longTasks: tasks.length, longTaskMax: round(Math.max(0, ...tasks)), taskMs: round(s1.task - s0.task), scriptMs: round(s1.script - s0.script), styleMs: round(s1.style - s0.style), layoutMs: round(s1.layout - s0.layout), layouts: s1.layouts - s0.layouts, styles: s1.styles - s0.styles };

    const report = { label: arg('--label', 'main'), harness, journalMB: Math.round(statSync(source).size / 1e6), daemonStartMs: round(startMs), home, homeIdle, openMs: round(openMs), open: { taskMs: round(opened.task), layouts: opened.layouts, styles: opened.styles }, sessionIdle, scroll, ...(has('--profile') ? { profiles } : {}) };
    mkdirSync(resolve('.local', 'usage'), { recursive: true });
    writeFileSync(resolve('.local', 'usage', `${report.label}-${Date.now()}.json`), JSON.stringify(report, null, 1));
    console.log(JSON.stringify(report, null, 1));
    await Promise.race([call('close'), sleep(5000)]);
  } finally {
    await browser.close().catch(() => {});
    if (child.exitCode === null) child.kill();
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('benchmark escaped temp');
    await sleep(300);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

if (has('--daemon')) await daemon(); else { await main(); process.exit(0); }
