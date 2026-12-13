import {spawn} from 'node:child_process';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {existsSync, mkdirSync, utimesSync, writeFileSync} from 'node:fs';
import {createServer, type IncomingMessage, type Server, type ServerResponse} from 'node:http';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach, expect, it} from 'vitest';
import {askInstance, ensureInstance, findInstance} from '../src/embed-instance.ts';
import {consumeClaim, createClaim} from '../src/embed-private.ts';
import {instanceProof} from '../src/instance-proof.ts';
import {readServeLock, serveLockPath} from '../src/serve-lock.ts';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {while (cleanups.length) await cleanups.pop()!();});
const scratch = async () => {
  const home = await mkdtemp(join(tmpdir(), 'drishya-embed-instance-'));
  cleanups.push(() => rm(home, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  return home;
};
const record = (home: string, value: Record<string, unknown>) => {mkdirSync(home, {recursive: true}); writeFileSync(serveLockPath(home), JSON.stringify(value) + '\n');};
const listening = (home: string, port: number, pid = process.pid) => record(home, {pid, port, startedAt: new Date().toISOString(), phase: 'listening', kind: 'embed-worker'});

/** Answers the launcher's question as a real instance of `home` does; false for any other request. */
function proves(home: string, req: IncomingMessage, res: ServerResponse): boolean {
  const url = new URL(req.url!, 'http://x');
  if (url.pathname !== '/v1/proof') return false;
  void instanceProof(home, req.socket.localPort!, url.searchParams.get('nonce')).then(proof => res.end(JSON.stringify({proof})));
  return true;
}

// A stand-in instance: proves itself, and answers /v1/embed/open with a progress line every `beat` ms for `work` ms, then (maybe) a result.
async function standIn(home: string, beat: number, work: number, answer: boolean): Promise<{port: number; server: Server}> {
  const server = createServer((req, res) => {
    if (proves(home, req, res)) return;
    req.resume();
    res.writeHead(200, {'content-type': 'application/x-ndjson'});
    const timer = setInterval(() => res.write('{"progress":true}\n'), beat);
    setTimeout(() => {
      clearInterval(timer);
      if (!answer) return;
      const port = (server.address() as {port: number}).port;
      res.end(JSON.stringify({result: {url: `http://127.0.0.1:${port}/?embed=1&recording=rec_aaaaaaaa#launch=` + 'a'.repeat(43), port, recordingId: 'rec_aaaaaaaa', mode: 'top-level'}}) + '\n');
    }, work);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>(resolve => {server.closeAllConnections(); server.close(() => resolve());}));
  return {port: (server.address() as {port: number}).port, server};
}

it('a slow first import completes while the instance keeps saying it is working', async () => {
  const home = await scratch(), {port} = await standIn(home, 100, 1500, true);
  listening(home, port);
  const instance = (await findInstance(home))!;
  // The quiet period is 600 ms and the import takes 1500 ms: only the progress lines keep the request alive.
  expect(await askInstance(instance, home, {sessionId: 'rec_aaaaaaaa'}, {idleMs: 600})).toMatchObject({port, recordingId: 'rec_aaaaaaaa'});
}, 30_000);

it('an instance that goes quiet is abandoned after the quiet period', async () => {
  const home = await scratch(), {port} = await standIn(home, 10_000, 10_000, false);
  listening(home, port);
  await expect(askInstance((await findInstance(home))!, home, {sessionId: 'rec_aaaaaaaa'}, {idleMs: 400})).rejects.toMatchObject({code: 'EMBED_UNAVAILABLE'});
}, 30_000);

it('an import still running at the ceiling says so, so the caller can try again', async () => {
  const home = await scratch(), {port} = await standIn(home, 100, 60_000, false);
  listening(home, port);
  await expect(askInstance((await findInstance(home))!, home, {sessionId: 'rec_aaaaaaaa'}, {idleMs: 600, maxMs: 1200})).rejects.toMatchObject({code: 'IMPORT_IN_PROGRESS'});
}, 30_000);

it('a reply naming another port or a link without a one-use code is refused', async () => {
  const home = await scratch();
  const server = createServer((req, res) => {
    if (proves(home, req, res)) return;
    req.resume();
    res.end(JSON.stringify({result: {url: 'http://127.0.0.1:1/?embed=1&recording=rec_aaaaaaaa#launch=' + 'a'.repeat(43), port: 1, recordingId: 'rec_aaaaaaaa', mode: 'top-level'}}) + '\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>(resolve => {server.closeAllConnections(); server.close(() => resolve());}));
  listening(home, (server.address() as {port: number}).port);
  await expect(askInstance((await findInstance(home))!, home, {sessionId: 'rec_aaaaaaaa'})).rejects.toMatchObject({code: 'EMBED_UNAVAILABLE'});
}, 30_000);

it('the instance record is skipped and pruned when its process is gone or its port refuses, and kept when live', async () => {
  const home = await scratch();
  record(home, {pid: 2 ** 22 + 12345, port: 4000, startedAt: new Date().toISOString(), phase: 'listening'}); // far beyond any pid in use
  expect(await findInstance(home)).toBeUndefined();
  expect(existsSync(serveLockPath(home))).toBe(false);
  // A live pid (pid reuse by an unrelated process) with nothing listening on the port is just as stale.
  const {port, server} = await standIn(home, 100, 0, false);
  await new Promise<void>(resolve => {server.closeAllConnections(); server.close(() => resolve());});
  listening(home, port);
  expect(await findInstance(home)).toBeUndefined();
  expect(existsSync(serveLockPath(home))).toBe(false);
  const live = await standIn(home, 100, 0, false);
  listening(home, live.port);
  expect(await findInstance(home)).toMatchObject({pid: process.pid, port: live.port, kind: 'embed-worker'});
  expect(existsSync(serveLockPath(home))).toBe(true);
}, 30_000);

it('a claim works once, only inside its minute, and only by exact name', async () => {
  const home = await scratch();
  const claim = await createClaim(home);
  expect(await consumeClaim(home, claim.nonce)).toBe(true);
  expect(await consumeClaim(home, claim.nonce)).toBe(false);
  for (const bad of ['', 'x', '../claim', 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(32), undefined, 7]) expect(await consumeClaim(home, bad)).toBe(false);
  const second = await createClaim(home);
  await second.release();
  expect(await consumeClaim(home, second.nonce)).toBe(false);
  expect((await readdir(join(home, 'embed-discovery'))).filter(name => name.startsWith('claim-'))).toEqual([]);
}, 30_000);

it('a new claim sweeps what earlier launchers and the earlier per-worker discovery files left, and nothing else', async () => {
  const home = await scratch();
  const directory = join(home, 'embed-discovery');
  mkdirSync(directory, {recursive: true});
  const old = new Date(Date.now() - 10 * 60_000);
  const make = (name: string, aged: boolean) => {writeFileSync(join(directory, name), '{}'); if (aged) utimesSync(join(directory, name), old, old);};
  const legacy = 'a'.repeat(32) + '.json', staleClaim = 'claim-' + 'b'.repeat(32), freshClaim = 'claim-' + 'c'.repeat(32), freshLegacy = 'd'.repeat(32) + '.json.tmp';
  make(legacy, true); make(staleClaim, true); make(freshClaim, false); make(freshLegacy, false); make('notes.txt', true);
  const claim = await createClaim(home);
  const left = (await readdir(directory)).filter(name => name !== '.private-v1' && name !== `claim-${claim.nonce}`).sort();
  expect(left).toEqual([freshClaim, freshLegacy, 'notes.txt'].sort()); // old ones go; a fresh one may be mid-write; other files are never touched
  await claim.release();
}, 30_000);

it('a launcher that finds another launcher\'s worker still starting waits for it, not just a few seconds', async () => {
  const home = await mkdtemp(join(tmpdir(), 'drishya-instance-starting-'));
  const health = createServer((req, res) => {if (!proves(home, req, res)) res.end('{}');});
  await new Promise<void>(done => health.listen(0, '127.0.0.1', () => done()));
  const port = (health.address() as {port: number}).port;
  record(home, {pid: process.pid, startedAt: new Date().toISOString(), phase: 'starting'});
  // A slow machine opening a large store: longer than the 5 s such a launcher used to wait.
  const ready = setTimeout(() => record(home, {pid: process.pid, port, startedAt: new Date().toISOString(), phase: 'listening', kind: 'embed-worker'}), 6000);
  try {
    expect(await ensureInstance(home, 'never-started', process.env)).toEqual({pid: process.pid, port, kind: 'embed-worker', spawned: false});
  } finally {
    clearTimeout(ready); health.close();
    await rm(home, {recursive: true, force: true});
  }
}, 20_000); // it waits out a 6 s start

it('a port outside 1-65535 in the record is not a port', async () => {
  const home = await mkdtemp(join(tmpdir(), 'drishya-instance-port-'));
  try {
    for (const port of [0, -1, 1.5, 65_536, '8080']) {
      record(home, {pid: process.pid, port, startedAt: new Date().toISOString(), phase: 'listening'});
      expect(readServeLock(home)?.info.port).toBeUndefined();
    }
    record(home, {pid: process.pid, port: 65_535, startedAt: new Date().toISOString(), phase: 'listening'});
    expect(readServeLock(home)?.info.port).toBe(65_535);
  } finally {await rm(home, {recursive: true, force: true});}
});

/** An instance of `home` that holds every proof for `holdMs` (a long import), then answers; it records the claims it gets. */
async function busy(home: string, holdMs: number) {
  const claims: string[] = [];
  const server = createServer((req, res) => {
    if (req.url!.startsWith('/v1/proof')) {setTimeout(() => proves(home, req, res), holdMs); return;}
    let body = '';
    req.on('data', chunk => {body += chunk;});
    req.on('end', () => {
      claims.push((JSON.parse(body) as {claim: string}).claim);
      const port = req.socket.localPort!;
      res.end(JSON.stringify({result: {url: `http://127.0.0.1:${port}/?embed=1&recording=rec_aaaaaaaa#launch=` + 'a'.repeat(43), port, recordingId: 'rec_aaaaaaaa', mode: 'top-level'}}) + '\n');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>(resolve => {server.closeAllConnections(); server.close(() => resolve());}));
  return {port: (server.address() as {port: number}).port, claims};
}

it('an instance too busy to answer for seconds is waited for, and then gets the claim', async () => {
  const home = await scratch(), {port, claims} = await busy(home, 4000);
  listening(home, port);
  const instance = (await findInstance(home))!;
  expect(instance).toMatchObject({port});
  expect(await askInstance(instance, home, {sessionId: 'rec_aaaaaaaa'})).toMatchObject({port, recordingId: 'rec_aaaaaaaa'});
  expect(claims).toHaveLength(1);
}, 60_000);

it('one that never answers fails as busy after the wait, keeps its record and is sent nothing', async () => {
  const home = await scratch(), {port, claims} = await busy(home, 10 * 60_000);
  listening(home, port);
  const started = Date.now();
  await expect(findInstance(home)).rejects.toThrow('instance is busy');
  expect(Date.now() - started).toBeGreaterThanOrEqual(14_000);
  expect(existsSync(serveLockPath(home))).toBe(true);
  expect(claims).toEqual([]);
}, 60_000);

it('nothing is waited for when the record is stale: a dead process, a refused port, or a PID another program took', async () => {
  const home = await scratch(), {port} = await busy(home, 10 * 60_000);
  const quick = async () => {
    const started = Date.now();
    expect(await findInstance(home)).toBeUndefined();
    expect(existsSync(serveLockPath(home))).toBe(false);
    expect(Date.now() - started).toBeLessThan(10_000); // far inside the 15 s wait; reading process facts takes a while on Windows
  };
  listening(home, port, 2 ** 22 + 12345);
  await quick();
  const gone = await standIn(home, 100, 0, false);
  await new Promise<void>(resolve => {gone.server.closeAllConnections(); gone.server.close(() => resolve());});
  listening(home, gone.port);
  await quick();
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  cleanups.push(() => {other.kill();});
  record(home, {pid: other.pid, port, startedAt: '2020-01-01T00:00:00.000Z', phase: 'listening', kind: 'embed-worker'});
  await quick();
}, 60_000);
