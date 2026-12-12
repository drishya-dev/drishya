// One Drishya process per data folder. Every entry point (`serve`, `open`, `embed`, the hook, `embed-mcp`) finds the running
// one through the single instance record (`<home>/serve.pid`, written by serve-lock.ts) and asks it for a one-use link.
// Only when none runs does a launcher start one, detached. The record holds a pid, a port and a kind: no credential.
import {spawn} from 'node:child_process';
import {request} from 'node:http';
import {rmSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import type {EmbedLaunch, EmbedSelection} from './embed-launch.ts';
import {EmbedError, safeDetail, selection} from './embed-launch.ts';
import {createClaim} from './embed-private.ts';
import {PaneGrants} from './pane-grants.ts';
import type {PaneHost} from './embed-host.ts';
import {readServeLock, serveLockPath, type ServeLockInfo} from './serve-lock.ts';

export interface Instance {pid: number; port: number; kind?: ServeLockInfo['kind']}

/** A GET to the instance's own health route. `refused` means nothing listens there: the record is stale whatever its pid says. */
function probe(port: number, timeoutMs: number): Promise<'ok' | 'refused' | 'unresponsive'> {
  return new Promise(resolve => {
    const req = request({host: '127.0.0.1', port, path: '/v1/health', method: 'GET', timeout: timeoutMs, agent: false}, res => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => {if (chunks.length < 8) chunks.push(c);});
      res.on('end', () => {
        try {resolve(res.statusCode === 200 && JSON.parse(Buffer.concat(chunks).toString('utf8')).ok === true ? 'ok' : 'unresponsive');}
        catch {resolve('unresponsive');}
      });
    });
    req.on('timeout', () => {req.destroy(); resolve('unresponsive');});
    req.on('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'ECONNREFUSED' ? 'refused' : 'unresponsive'));
    req.end();
  });
}

/**
 * The running instance for this home, or undefined. A record whose process is gone, or whose port refuses connections, is
 * removed (a killed process on Windows never cleans up). With `waitMs`, a record still in its `starting` phase is awaited.
 */
export async function findInstance(home: string, waitMs = 0): Promise<Instance | undefined> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const record = readServeLock(home);
    if (!record) return undefined;
    if (!record.alive) {
      pruneRecord(home, record.info.pid);
      return undefined;
    }
    if (record.info.phase === 'listening' && record.info.port) {
      const state = await probe(record.info.port, 2000);
      if (state === 'ok') return {pid: record.info.pid, port: record.info.port, kind: record.info.kind};
      if (state === 'refused') {pruneRecord(home, record.info.pid); return undefined;}
      throw new EmbedError('EMBED_UNAVAILABLE', 'instance not answering');
    }
    if (Date.now() >= deadline) throw new EmbedError('EMBED_UNAVAILABLE', 'instance still starting');
    await sleep(100);
  }
}
function pruneRecord(home: string, pid: number) {
  const again = readServeLock(home, () => true);
  if (again?.info.pid === pid) {try {rmSync(serveLockPath(home), {force: true});} catch { /* the next launcher retries */ }}
}

/** Starts the worker detached. It claims the instance record itself, so two launchers starting one at once end with one. */
function spawnWorker(entry: string, env: NodeJS.ProcessEnv, exitWith?: number): {exited: () => boolean} {
  const child = spawn(process.execPath, [entry, 'embed-worker', ...(exitWith ? ['--exit-with', String(exitWith)] : [])],
    {stdio: 'ignore', windowsHide: true, env, detached: true});
  let exited = false;
  child.on('error', () => {exited = true;}); child.on('exit', () => {exited = true;});
  child.unref();
  return {exited: () => exited};
}

/** The running instance, started if none runs. `spawned` says whether this call started it (for `--attach`). */
export async function ensureInstance(home: string, entry: string, env: NodeJS.ProcessEnv, options: {exitWith?: number; startMs?: number} = {}): Promise<Instance & {spawned: boolean}> {
  // Another launcher's worker may be starting right now: wait for it as long as for one of our own.
  const startMs = options.startMs ?? 30_000;
  const found = await findInstance(home, startMs);
  if (found) return {...found, spawned: false};
  const worker = spawnWorker(entry, env, options.exitWith);
  const deadline = Date.now() + startMs;
  for (;;) {
    await sleep(75);
    const record = readServeLock(home);
    if (record?.alive && record.info.phase === 'listening' && record.info.port) {
      const instance = await findInstance(home, 2000);
      // Another launcher's worker may have won the record: it is the one instance, so use it.
      if (instance) return {...instance, spawned: instance.kind === 'embed-worker' && !!options.exitWith};
    }
    if (Date.now() > deadline || (worker.exited() && !readServeLock(home)?.alive)) throw new EmbedError('EMBED_UNAVAILABLE', 'no instance started');
  }
}

const validLaunch = (value: unknown, port: number): value is EmbedLaunch => {
  const v = value as EmbedLaunch | undefined;
  if (!v || v.mode !== 'top-level' || v.port !== port || typeof v.recordingId !== 'string') return false;
  try {const u = new URL(v.url); return u.origin === `http://127.0.0.1:${port}` && u.searchParams.get('recording') === v.recordingId && /^#launch=[A-Za-z0-9_-]{43}$/.test(u.hash);} catch {return false;}
};

export interface AskOptions {idleMs?: number; maxMs?: number; /** Tell the open panes to show this session, instead of making a link. */ switch?: boolean;
  /** The app the launcher runs in. A link carries it to the pane it opens; a switch reaches only panes of this app. */ host?: PaneHost}
/**
 * Asks the running instance to open one session, and returns its one-use pane link. The request carries a claim (see
 * embed-private.ts), never a token. The reply is a stream: the instance says it is still working every few seconds, so a
 * first import of a large journal is not mistaken for a hang; it is abandoned only when it goes quiet, or at the ceiling,
 * and the import continues where it stopped on the next try.
 */
export async function askInstance(instance: Instance, home: string, wanted: EmbedSelection | {app: true}, options: AskOptions = {}): Promise<unknown> {
  const idleMs = options.idleMs ?? 60_000, maxMs = options.maxMs ?? 15 * 60_000;
  if (!('app' in wanted)) selection(wanted);
  const claim = await createClaim(home);
  try {
    const payload = JSON.stringify({claim: claim.nonce, ...wanted, ...(options.switch ? {switch: true} : {}), ...(options.host && !('app' in wanted) ? {host: options.host} : {})});
    return await new Promise<unknown>((resolve, reject) => {
      let settled = false, idle: ReturnType<typeof setTimeout> | undefined;
      const finish = (error: Error | undefined, value?: unknown) => {
        if (settled) return;
        settled = true; clearTimeout(idle); clearTimeout(ceiling); req.destroy();
        if (error) reject(error); else resolve(value);
      };
      const ceiling = setTimeout(() => finish(new EmbedError('IMPORT_IN_PROGRESS')), maxMs);
      const quiet = () => {clearTimeout(idle); idle = setTimeout(() => finish(new EmbedError('EMBED_UNAVAILABLE', 'instance went quiet')), idleMs);};
      const req = request({host: '127.0.0.1', port: instance.port, path: '/v1/embed/open', method: 'POST', agent: false,
        headers: {'content-type': 'application/json', 'content-length': Buffer.byteLength(payload)}}, res => {
        if (res.statusCode !== 200) {res.resume(); return finish(new EmbedError('EMBED_UNAVAILABLE', `instance refused ${res.statusCode}`));}
        let pending = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          quiet(); pending += chunk;
          if (pending.length > 16_384) return finish(new EmbedError('EMBED_UNAVAILABLE'));
          for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
            const line = pending.slice(0, end); pending = pending.slice(end + 1);
            let r: {progress?: unknown; result?: unknown; error?: {code?: unknown; detail?: unknown}};
            try {r = JSON.parse(line);} catch {return finish(new EmbedError('EMBED_UNAVAILABLE'));}
            if (r.progress === true) continue;
            if (r.error) return finish(new EmbedError(typeof r.error.code === 'string' && /^[A-Z_]{1,64}$/.test(r.error.code) ? r.error.code : 'EMBED_UNAVAILABLE', safeDetail(r.error.detail)));
            if (options.switch) {
              const result = r.result as {switched?: unknown; recordingId?: unknown; grants?: unknown} | undefined;
              const ok = !!result && Number.isSafeInteger(result.switched) && (result.switched as number) >= 0 && Number.isSafeInteger(result.grants) && (result.grants as number) >= 0 && typeof result.recordingId === 'string' && /^rec_[a-f0-9]{8,64}$/.test(result.recordingId);
              return finish(ok ? undefined : new EmbedError('EMBED_UNAVAILABLE'), result);
            }
            if ('app' in wanted) {
              const url = (r.result as {url?: unknown} | undefined)?.url;
              try {return finish(typeof url === 'string' && new URL(url).origin === `http://127.0.0.1:${instance.port}` ? undefined : new EmbedError('EMBED_UNAVAILABLE'), url);}
              catch {return finish(new EmbedError('EMBED_UNAVAILABLE'));}
            }
            return finish(validLaunch(r.result, instance.port) ? undefined : new EmbedError('EMBED_UNAVAILABLE'), r.result);
          }
        });
        res.on('end', () => finish(new EmbedError('EMBED_UNAVAILABLE')));
        res.on('error', () => finish(new EmbedError('EMBED_UNAVAILABLE')));
      });
      req.on('error', () => finish(new EmbedError('EMBED_UNAVAILABLE')));
      quiet();
      req.end(payload);
    });
  } finally {await claim.release();}
}

/** What the CLI, the hook and the MCP server use: find or start the one instance, then ask it. */
export interface EmbedClient {
  open(value: EmbedSelection): Promise<EmbedLaunch>;
  /**
   * Model-free: show this session in a pane that is already open, or leave it as the pending focus for a remembered pane that
   * comes back. With no remembered pane and no running Drishya it starts nothing and reports `{switched: 0, grants: 0}`.
   */
  switchView(value: EmbedSelection): Promise<{switched: number; grants: number; recordingId?: string}>;
  /** A one-use link to Drishya's own home page, for when no session can be named: the person picks one there. */
  home(): Promise<string>;
  /** With `attach`, a worker this client started stops with it; one that already ran is left alone. */
  close(): Promise<void>;
  readonly pid: number | undefined;
}
export function embedClient(home: string, entry = process.argv[1]!, env = process.env, options: {attach?: boolean} & AskOptions & {startMs?: number} = {}): EmbedClient {
  let started: Instance & {spawned: boolean} | undefined;
  return {
    get pid() {return started?.pid;},
    async open(value) {
      selection(value);
      started = await ensureInstance(home, entry, env, {exitWith: options.attach ? process.pid : undefined, startMs: options.startMs});
      return await askInstance(started, home, value, options) as EmbedLaunch;
    },
    async switchView(value) {
      selection(value);
      const grants = new PaneGrants(home).count(options.host);
      let instance: Instance | undefined = await findInstance(home).catch(() => undefined);
      if (!instance && grants === 0) return {switched: 0, grants: 0};
      if (!instance) {started = await ensureInstance(home, entry, env, {startMs: options.startMs}); instance = started;}
      return await askInstance(instance, home, value, {...options, switch: true}) as {switched: number; grants: number; recordingId?: string};
    },
    async home() {
      started = await ensureInstance(home, entry, env, {exitWith: options.attach ? process.pid : undefined, startMs: options.startMs});
      return await askInstance(started, home, {app: true}, options) as string;
    },
    async close() {
      if (!started?.spawned || !options.attach) return;
      try {process.kill(started.pid);} catch { /* already gone */ }
    },
  };
}
