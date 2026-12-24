// drishya CLI commands. Entry point is cli.ts, which installs the warning filter first.

import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildGraph } from '@drishya/indexer';
import { sanitize } from '@drishya/privacy';
import { randomBytes } from 'node:crypto';
import { App, dataDir, VERSION } from './app.ts';
import { EmbedCodes } from './embed-auth.ts';
import { acquireServeLock, installShutdownSignals, readServeLock } from './serve-lock.ts';
import { installDiagnostics } from './diagnostics.ts';
import { errorFields, reportDiagnostic } from '@drishya/contracts';
import { startServer } from './server.ts';
import { storageUsage } from './storage.ts';
import { psCommand, stopCommand } from './instance-commands.ts';
import { explainListenError } from './stop.ts';

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

const HELP = `drishya ${VERSION} — see what your coding agents did.

  drishya serve [--port 7878] [--no-open] [--dev]   start the local app
  drishya ps [--watch] [--json]                      every running Drishya and the sessions it follows (also: status, top)
  drishya stop [ID|PORT|HOME] [--json]               stop the Drishya on this data folder, or the one named
  drishya stop --session ID                          stop following one session
  drishya stop --all [--yes]                         stop every running Drishya
  drishya setup [--harness H] [--install] [--project] [--link] [--remove] [--print]   install/remove zero-LLM /drishya hooks (claude-code, codex, antigravity)
  drishya [open] [--session ID] [--harness H] [--print] [--home]   open this folder's newest session (your browser, or the app's own pane when run inside one): no agent, no model call
  drishya embed [--json] --latest --cwd DIR [--open]          open this checkout's newest session in a side pane (prints a one-use link)
  drishya embed --session ID | <recording>           the same for one harness session ID or Drishya recording
  drishya embed-mcp                                  stdio MCP server with the drishya.open_view tool, for agents
  drishya sources [--json]                           list Claude Code and Codex sessions on this machine
  drishya import <path> [--workspace DIR] [--live]   import one session journal (auto-detects the harness)
  drishya import --latest [claude-code|codex]        import the most recent session
  drishya list                                       list imported recordings
  drishya export <recording[+recording]> --out F     write a sanitized replay bundle
  drishya demo-bundle --out F                        build the synthetic demo bundle from fixtures/
  drishya forget <recording>                         delete a recording from the local store
  drishya storage [--json]                          show local disk usage and the 10 GiB advisory budget

Data lives in ${dataDir()} (override with DRISHYA_HOME).`;

export async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'embed-worker') {
    const exitWith = rest[0] === '--exit-with' && /^\d{1,10}$/.test(rest[1] ?? '') ? Number(rest[1]) : undefined;
    if (rest.length > 2 || (rest.length > 0 && exitWith === undefined)) throw new Error('embed worker takes only --exit-with <pid>');
    return (await import('./embed-runtime.ts')).embedWorker({ exitWith });
  }
  if (cmd === 'embed-mcp') {
    if (rest.length) throw new Error('embed-mcp takes no arguments');
    return (await import('./embed-mcp.ts')).embedMcp();
  }
  if (cmd === 'hook') {
    const { isHookHarness, runHookStdin } = await import('./embed-hook.ts');
    const harness = rest[0];
    const link = rest[1] === '--link';
    if (!isHookHarness(harness) || rest.length !== (link ? 2 : 1)) throw new Error('usage: drishya hook <claude-code|codex|antigravity> [--link]');
    const entry = process.argv[1]!;
    return runHookStdin(harness, (args, cwd, timeoutMs) => new Promise((resolveRun) => {
      let settled = false;
      // `--json` makes a failure a fixed one-line message the hook can show; stdout is read back, never inherited.
      const child = spawn(process.execPath, [entry, ...args, '--json'], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      let stdout = '';
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (chunk: string) => { if (stdout.length < 4096) stdout += chunk; });
      const done = (result: { status: number | null; timedOut?: boolean; failed?: boolean; stdout?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveRun(result);
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        done({ status: null, timedOut: true });
      }, timeoutMs);
      child.on('error', () => done({ status: null, failed: true }));
      child.on('close', (code) => done({ status: code, stdout }));
    }), link);
  }
  if (cmd === 'setup') return (await import('./embed-setup.ts')).setupCommand(rest);
  if (cmd === 'embed') return embedCommand(rest);
  // The short form: `drishya`, `drishya --print` and `drishya --session ID` open like `drishya open`. `--help` and `--version` print the help.
  if (cmd === 'open') return openCommand(rest);
  if (cmd === undefined || (cmd.startsWith('--') && cmd !== '--help' && cmd !== '--version')) return openCommand(cmd === undefined ? rest : [cmd, ...rest]);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      port: { type: 'string' },
      'no-open': { type: 'boolean' },
      dev: { type: 'boolean' },
      json: { type: 'boolean' },
      latest: { type: 'boolean' },
      live: { type: 'boolean' },
      workspace: { type: 'string' },
      out: { type: 'string' },
      adapter: { type: 'string' },
      watch: { type: 'boolean' },
      all: { type: 'boolean' },
      yes: { type: 'boolean' },
      session: { type: 'string' },
    },
  });

  switch (cmd) {
    case 'serve': {
      const lockDir = dataDir();
      // One Drishya per data folder: a running one (an embed worker, or another serve) is reused, never duplicated.
      // One that is still starting is waited for, as below.
      if (await reuseRunning(lockDir, values, 15_000)) return;
      const other = readServeLock(lockDir);
      if (other?.alive && other.info.pid !== process.pid) {
        const port = other.info.port !== undefined ? ` on port ${other.info.port}` : '';
        console.warn(`drishya: Drishya is already running for ${lockDir} (PID ${other.info.pid}${port}). Two processes on one data folder contend for its database. See what is running: drishya ps. Stop this one: drishya stop`);
      }
      const lock = acquireServeLock(lockDir);
      // A starter that raced this one and won owns the record: reuse it, or say so, never run a second writer.
      if (!lock.owned && (await reuseRunning(lockDir, values, 15_000))) return;
      if (!lock.owned) throw new Error(`another Drishya holds ${lockDir}; see it with drishya ps, stop it with drishya stop.`);
      // #603: the local log starts before the store opens, so a failed start is on disk too.
      const diagnostics = installDiagnostics(lockDir, { version: VERSION });
      const failed = (error: unknown) => { reportDiagnostic('exiting', { reason: 'start failed', ...errorFields(error) }); diagnostics.stop(); };
      // Opening the store runs its migrations synchronously. A signal listener cannot run until that work returns, so
      // installing one first would make Ctrl+C wait for the whole migration. Before the listeners, Ctrl+C keeps Node's
      // default and ends the process at once; SQLite rolls back the open transaction, and the stale serve.pid is
      // reclaimed by the next start.
      let app: App;
      try {
        app = new App();
      } catch (error) {
        failed(error);
        lock.release();
        throw error;
      }
      const signals = installShutdownSignals({ onRelease: lock.release });
      let running: Awaited<ReturnType<typeof startServer>>;
      try {
        running = await startServer({
          app,
          port: values.port ? Number(values.port) : undefined,
          // For scripted runs (tests, previews). Normal launches get a fresh random token.
          token: launchToken(process.env.DRISHYA_TOKEN),
          embedCodes: new EmbedCodes(),
          devOrigins: values.dev ? ['http://127.0.0.1:5173', 'http://localhost:5173'] : [],
          onShutdownRequest: () => void signals.triggerShutdown(0), // #598: `drishya ps` and `drishya stop`
        });
      } catch (error) {
        signals.dispose();
        await app.close().catch(() => undefined);
        failed(error);
        lock.release();
        // 0.2.1: a taken port is named with what holds it and the next step, not Node's bare EADDRINUSE. A serve.pid left by
        // a Drishya that was force-stopped names the PID that Windows may still list for a few seconds.
        throw await explainListenError(error, other && !other.alive ? other.info.pid : undefined);
      }
      signals.setShutdown(async () => {
        await running.close();
        await running.app.close();
        diagnostics.stop();
      });
      if (signals.isInterrupted()) {
        await signals.triggerShutdown(130);
        return;
      }
      const listeningPort = Number(new URL(running.url).port);
      lock.update({ port: Number.isFinite(listeningPort) ? listeningPort : undefined, phase: 'listening', kind: 'serve', instanceId: randomBytes(16).toString('hex') });
      // CONTENT-21: looks across the project's journals, so only the real daemon does it, not every test server.
      void running.app.ingest.refreshClaudeLineages().catch((error: unknown) => reportDiagnostic('task-failed', { task: 'claude-lineage-pass', ...errorFields(error) }));
      console.log(`\n  Drishya ${VERSION} — local agent workspace.\n`);
      console.log(`  Open:  ${running.launchUrl}`);
      if (values.dev) console.log(`  Dev UI: http://127.0.0.1:5173/#token=${running.token}  (run \`pnpm ui:dev\`)`);
      console.log(`  Data:  ${running.app.store.dataDir}\n`);
      if (!values['no-open'] && !values.dev) openBrowser(running.openUrl()); // SEC-4: a one-time code, not the token: this link is in the browser launcher's command line
      return;
    }
    // #598: no App in these. They must not open the store a running instance is using.
    case 'ps':
    case 'status':
    case 'top':
      return psCommand(dataDir(), { json: values.json, watch: values.watch || cmd === 'top' });
    case 'stop':
      return stopCommand(dataDir(), { target: positionals[0], session: values.session, all: values.all, yes: values.yes, json: values.json });
    case 'sources': {
      const app = new App();
      const sources = await app.ingest.discover();
      if (values.json) console.log(JSON.stringify(sources, null, 2));
      else for (const s of sources.slice(0, 40)) console.log(`${s.modifiedAt.slice(0, 16).replace('T', ' ')}  ${s.harness.padEnd(11)} ${(s.bytes / 1024).toFixed(0).padStart(7)} KB  ${s.importedRecordingId ? '●' : ' '} ${s.title?.replace(/\s+/g, ' ').slice(0, 70) ?? ''}\n${' '.repeat(40)}${s.path}`);
      await app.close();
      return;
    }
    case 'import': {
      const app = new App();
      let path = positionals[0];
      let adapterId = values.adapter;
      if (values.latest) {
        const want = positionals[0];
        const src = (await app.ingest.discover()).find((s) => !want || s.adapterId === want);
        if (!src) throw new Error('no sessions found');
        path = src.path;
        adapterId = src.adapterId;
      }
      if (!path) throw new Error('usage: drishya import <path>');
      if (!adapterId) {
        const a = await app.ingest.sniff(resolve(path));
        if (!a) throw new Error('not a recognised Claude Code or Codex session journal');
        adapterId = a.descriptor.id;
      }
      const r = await app.ingest.importSource(adapterId, path);
      if (values.workspace) app.store.updateRecordingMeta(r.recordingId, { graphRoot: resolve(values.workspace) });
      const p = app.ingest.projection(r.recordingId);
      console.log(`Imported ${r.recordingId} (${adapterId}): +${r.added} observations, ${r.gaps} capture gaps.`);
      console.log(`  ${p.operations.length} operations, ${p.prose.length} prose, ${p.agents.length} agents, ${p.files.length} files — "${p.title ?? ''}"`);
      if (!values.live) {
        await app.close();
        return;
      }
      // --live keeps tailing until interrupted (audit A09: the flag used to be ignored).
      app.ingest.on('change', (e: { recordingId: string; added: number; observationCount: number }) => {
        if (e.recordingId === r.recordingId && e.added) console.log(`  +${e.added} observations (${e.observationCount} total)`);
      });
      app.ingest.on('health', (e: { recordingId: string; health: { state: string; error?: { message: string } } }) => {
        if (e.recordingId === r.recordingId) console.log(`  capture: ${e.health.state}${e.health.error ? ` — ${e.health.error.message}` : ''}`);
      });
      const signals = installShutdownSignals();
      // The poll timer is unref'd so a server can exit cleanly; a bare CLI needs its own anchor.
      const keepAlive = setInterval(() => undefined, 60_000);
      signals.setShutdown(async () => {
        clearInterval(keepAlive);
        await app.ingest.stopLive(r.recordingId);
        await app.close();
      });
      app.ingest.startLive(r.recordingId);
      if (signals.isInterrupted()) {
        await signals.triggerShutdown(130);
        return;
      }
      console.log('Following. Press Ctrl+C to stop.');
      return;
    }
    case 'list': {
      const app = new App();
      for (const r of app.store.listRecordings()) console.log(`${r.id}  ${r.harness.padEnd(11)} ${String(r.observationCount).padStart(6)} obs  ${r.title.slice(0, 70)}`);
      await app.close();
      return;
    }
    case 'export': {
      const id = positionals[0];
      if (!id || !values.out) throw new Error('usage: drishya export <recording> --out file.json');
      const app = new App();
      const bundle = await app.exportBundle(id);
      writeOut(values.out, bundle);
      await app.close();
      return;
    }
    case 'storage': {
      const usage = await storageUsage(dataDir());
      console.log(values.json ? JSON.stringify(usage) : `${(usage.bytes / 1024 ** 3).toFixed(2)} GiB / 10 GiB advisory budget · ${usage.files} files${usage.overBudget ? ' · budget exceeded' : ''}. Nothing is deleted automatically. Use drishya forget <recording> to remove selected recordings; SQLite free pages are reused.`);
      return;
    }
    case 'forget': {
      const app = new App();
      const r = await app.forget(positionals[0] ?? '');
      console.log(`Forgot ${positionals[0] ?? ''}; removed ${r.blobsRemoved} unshared blob files.`);
      await app.close();
      return;
    }
    case 'demo-bundle': {
      const out = values.out ?? join(repoRoot, 'apps/ui/public/demo/bundle.json');
      const bundle = await buildDemoBundle();
      writeOut(out, bundle);
      return;
    }
    default:
      console.log(HELP);
  }
}

/**
 * `drishya serve` while another Drishya already holds this data folder: ask it for a one-use link instead of opening a
 * second writer on the same database. Returns false when none runs. An embed worker that is reused stops by itself once no
 * pane has looked at it for ten minutes (24 hours while a remembered pane exists); a `serve` stays until stopped.
 */
async function reuseRunning(home: string, values: { port?: string; dev?: boolean; 'no-open'?: boolean }, waitMs = 0): Promise<boolean> {
  const { findInstance, askInstance } = await import('./embed-instance.ts');
  const instance = await findInstance(home, waitMs).catch((error: unknown) => {
    throw new Error(`another Drishya holds ${home} but cannot be reached or verified (${error instanceof Error ? error.message : 'unknown'}). Try again, or stop it (drishya stop).`);
  });
  if (!instance) return false;
  // Only --dev conflicts: it needs its own UI server. A different --port is not a reason to refuse: a second writer on this
  // data folder is never started, so the running one is reused and the port it answers on is printed.
  if (values.dev) throw new Error(`Drishya is already running for ${home} (pid ${instance.pid}, port ${instance.port}). Stop it first to run the dev server: drishya stop`);
  const url = String(await askInstance(instance, home, { app: true }));
  console.log(`\n  Drishya ${VERSION} — already running (pid ${instance.pid}, port ${instance.port}); reusing it.\n  See what is running: drishya ps. Stop it: drishya stop\n`);
  console.log(`  Open:  ${url}   (single-use, expires in 2 minutes)`);
  if (values.port && Number(values.port) !== instance.port) console.log(`  Note:  you asked for port ${values.port}; this data folder is served on port ${instance.port}.`);
  if (instance.kind === 'embed-worker') console.log('  This one was started by an open view and stops by itself ten minutes after the last pane closes (24 hours while a remembered pane exists).');
  console.log(`  Data:  ${home}\n`);
  if (!values['no-open']) openBrowser(url);
  return true;
}

/**
 * `drishya open`: the one short command a person types, `!drishya open` inside a harness included. It resolves this folder's
 * newest session (or the exact `--session` ID), asks the one running Drishya for a one-use link (starting a detached one
 * only when none runs) and opens it in the system browser. It makes no model call: nothing here talks to an agent, only to
 * the session files already on disk.
 */
async function openCommand(rest: string[]) {
  const { EmbedError, embedFailure, selection } = await import('./embed-launch.ts');
  let json = false;
  try {
    let parsed;
    try { parsed = parseArgs({ args: rest, allowPositionals: false, options: { session: { type: 'string' }, harness: { type: 'string' }, print: { type: 'boolean' }, json: { type: 'boolean' }, home: { type: 'boolean' }, 'home-if-missing': { type: 'boolean' }, 'system-browser': { type: 'boolean' }, switch: { type: 'boolean' }, 'link-if-none': { type: 'boolean' }, host: { type: 'string' } } }); }
    catch { throw new EmbedError('INVALID_SELECTION'); }
    const { values } = parsed; json = !!values.json;
    // Inside an app that has its own pane the system browser is never started: the link is printed for the host's pane (the
    // agent opens it with its browser tool, or the person clicks it). `--system-browser` forces a window, `--print` always prints.
    const { detectHost, isPaneHost, paneHostOf } = await import('./embed-host.ts');
    const host = detectHost();
    // The app this pane belongs to: the hook says it (it has already told its app); otherwise this process's own host. The link then
    // opens a pane only that app's hook can switch.
    if (values.host !== undefined && !isPaneHost(values.host)) throw new EmbedError('INVALID_SELECTION');
    const print = !!values.print || (host.pane && !values['system-browser']);
    const client = (await import('./embed-instance.ts')).embedClient(dataDir(), process.argv[1]!, process.env, { host: values.host ?? paneHostOf(host) });
    const deliver = (url: string, recordingId: string | undefined, port: number | undefined, what: string) => {
      if (print) {
        // The link is single-use and expires in 60 seconds (the home link, 2 minutes): for a pane to open.
        process.stdout.write(json ? JSON.stringify({ url, ...(recordingId ? { recordingId } : {}), ...(port ? { port } : {}), pane: host.pane, what }) + '\n' : `Drishya ${what}: open this link in the app's pane within 60 s  ${url}\n`);
        return;
      }
      openBrowser(url);
      process.stdout.write(json ? JSON.stringify({ opened: 'system-browser', ...(recordingId ? { recordingId } : {}), what }) + '\n' : `Drishya ${what}: opened in your browser.\n`);
    };
    if (values.home) { deliver(await client.home(), undefined, undefined, 'home'); return; }
    const input = selection(values.session !== undefined
      ? { nativeSessionId: values.session, ...(values.harness ? { harness: values.harness } : {}) }
      : { latest: true, cwd: process.cwd(), ...(values.harness ? { harness: values.harness } : {}) });
    if (values.switch) {
      // Model-free. A pane that is open is told to show this session; a remembered pane that is not open will find it as the
      // pending focus when it comes back. With neither (no remembered pane, nothing running) nothing is started: `switched: 0,
      // grants: 0`, and the caller opens a pane another way.
      const result = await client.switchView(input);
      // `--link-if-none` (the hook): when no pane took it, make the one-use link in this same call, so the hook can hand it to the model
      // and the model needs only the one browser call. If that fails, say nothing more: the skill route reports why.
      if (values['link-if-none'] && result.switched === 0) {
        try {
          const launched = await client.open(input);
          process.stdout.write(JSON.stringify({ ...result, url: launched.url, recordingId: launched.recordingId, port: launched.port, pane: true }) + '\n');
          return;
        } catch { /* fall through to the plain answer */ }
      }
      process.stdout.write(JSON.stringify(result) + '\n');
      return;
    }
    let launched;
    try { launched = await client.open(input); }
    catch (error) {
      // No session to show (a brand-new one has no journal yet): with `--home-if-missing` the person lands on Drishya's home page.
      if (values['home-if-missing'] && ['SESSION_NOT_FOUND', 'NO_SESSION'].includes(embedFailure(error).code)) { deliver(await client.home(), undefined, undefined, 'home'); return; }
      throw error;
    }
    deliver(launched.url, launched.recordingId, launched.port, launched.recordingId.slice(0, 10));
  } catch (error) {
    const failure = embedFailure(error);
    process.stdout.write(json ? JSON.stringify({ error: failure }) + '\n' : `Drishya: ${failure.message}${failure.detail ? ` (${failure.detail})` : ''}\n`);
    process.exitCode = 1;
  }
}

/**
 * EMBED: prints exactly one JSON line. The view lives in the one Drishya for this data folder (a detached worker, started
 * only when none runs, that stops by itself once no pane has looked at it for ten minutes, 24 hours while a remembered pane exists), so an agent's shell call returns
 * at once. `--attach` ties a worker this call had to start to this process, and `--open` hands the one-use link to the
 * system browser instead of stdout.
 */
async function embedCommand(rest: string[]) {
  const { EmbedError, embedFailure, selection } = await import('./embed-launch.ts');
  let client: import('./embed-instance.ts').EmbedClient | undefined;
  try {
    // Refuse framing before touching storage or starting a worker, including malformed values.
    if (rest.some(arg => arg === '--frame-ancestor' || arg.startsWith('--frame-ancestor='))) throw new EmbedError('IFRAME_UNSUPPORTED');
    let parsed;
    try {
      parsed = parseArgs({ args: rest, allowPositionals: true, options: { latest: { type: 'boolean' }, cwd: { type: 'string' }, session: { type: 'string' }, open: { type: 'boolean' }, attach: { type: 'boolean' }, json: { type: 'boolean' }, harness: { type: 'string' } } });
    } catch { throw new EmbedError('INVALID_SELECTION'); }
    const { values, positionals } = parsed;
    if (positionals.length > 1 || (values.open && values.attach)) throw new EmbedError('INVALID_SELECTION');
    const input = selection({ ...(positionals[0] ? { sessionId: positionals[0] } : {}), ...(values.session !== undefined ? { nativeSessionId: values.session } : {}),
      ...(values.latest ? { latest: true } : {}), ...(values.cwd !== undefined ? { cwd: values.cwd } : {}), ...(values.harness !== undefined ? { harness: values.harness } : {}) });
    const { embedClient } = await import('./embed-instance.ts');
    const { detectHost, paneHostOf } = await import('./embed-host.ts');
    client = embedClient(dataDir(), process.argv[1]!, process.env, { attach: !!values.attach, host: paneHostOf(detectHost()) });
    const launched = await client.open(input);
    const cleaned = new URL(launched.url);
    cleaned.searchParams.delete('recording');
    cleaned.hash = '/r/' + encodeURIComponent(launched.recordingId);
    if (values.open) {
      openBrowser(launched.url);
      process.stdout.write(JSON.stringify({ opened: 'system-browser', url: cleaned.href, port: launched.port, recordingId: launched.recordingId, mode: launched.mode }) + '\n');
    } else process.stdout.write(JSON.stringify(launched) + '\n');
    if (!values.attach) return;
    // The worker this call started exits with this process; stay until interrupted so it keeps serving the pane.
    const hold = setInterval(() => undefined, 60_000);
    const stop = async () => { clearInterval(hold); await client?.close(); };
    process.once('SIGINT', () => { void stop(); }); process.once('SIGTERM', () => { void stop(); });
    process.stdout.once('error', () => { void stop(); });
  } catch (error) {
    await client?.close();
    process.stdout.write(JSON.stringify({ error: embedFailure(error) }) + '\n');
    process.exitCode = 1;
  }
}

/**
 * The synthetic demo: a Claude Code session and a Codex review of the same small repository,
 * written in each harness's real journal format, imported through the real pipeline.
 */
export async function buildDemoBundle() {
  const dir = mkdtempSync(join(tmpdir(), 'drishya-demo-'));
  const app = new App(dir);
  try {
    const fx = join(repoRoot, 'fixtures/synthetic');
    const claude = await app.ingest.importSource('claude-code', join(fx, 'claude/checkout-fix.jsonl'));
    const codex = await app.ingest.importSource('codex', join(fx, 'codex/rollout-checkout-review.jsonl'));
    for (const r of [claude, codex]) app.store.updateRecordingMeta(r.recordingId, { graphRoot: join(fx, 'workspace/shop') });
    const bundle = await app.exportBundle(`${claude.recordingId}+${codex.recordingId}`);
    // Combined exports can omit a workspace root. This demo has one known fixture
    // workspace: index its real imports rather than manufacturing graph connections.
    bundle.graph = { ...sanitize(await buildGraph(join(fx, 'workspace/shop'))).value, root: '' };
    bundle.recording.title = 'Free orders reach checkout';
    // Fixed export time keeps the committed bundle reproducible.
    bundle.exportedAt = '2026-09-22T00:00:00.000Z';
    if (bundle.graph) {
      bundle.graph.builtAt = bundle.exportedAt;
      bundle.graph.stats.ms = 0;
      // The generation hashes file mtimes, which every checkout changes.
      bundle.graph.generation = 'synthetic-demo';
    }
    bundle.recording.createdAt = bundle.recording.updatedAt = bundle.exportedAt;
    return bundle;
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeOut(path: string, value: unknown) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
  console.log(`Wrote ${path}`);
}

/**
 * SEC-3: a token chosen through the environment ends up in the link that is opened with `cmd /c start` (Windows),
 * `open` or `xdg-open`, so it may hold only URL-safe characters, and it must be long enough to be a secret.
 */
export function launchToken(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(value)) throw new Error('DRISHYA_TOKEN must be 16-128 characters from A-Z a-z 0-9 _ -');
  return value;
}

/**
 * Opens the link in the default browser, best effort. SHIP-16: where the opener is missing (`xdg-open` on a Linux server, a container
 * or a minimal WSL install) `spawn` does not throw: it emits an asynchronous 'error' event, and a child process with no 'error'
 * listener turns that into an uncaught exception that killed `drishya serve` right after it printed its link. Printing the link is enough.
 */
export function openBrowser(url: string, launch: typeof spawn = spawn, platform: string = process.platform) {
  // Run the Windows system opener without checkout-relative resolution or shell startup commands.
  const [cmd, args] = platform === 'win32'
    ? [win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'), ['/d', '/c', 'start', '""', url.replace(/&/g, '^&')]]
    : platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const child = launch(cmd, args as string[], { stdio: 'ignore', detached: true });
    child.on('error', () => { /* no opener installed: the printed link is enough */ });
    child.unref();
  } catch {
    // printing the link is enough
  }
}
