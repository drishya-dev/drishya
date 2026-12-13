// A claim goes only to a listener that has proved it serves this data folder (CodeQL js/file-access-to-http #42, #43).
// The attacker here is another account on the same computer: it cannot read the folder, but once that Drishya is gone it
// can listen on the port the record still names.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../../apps/daemon/src/app.ts';
import { EmbedCodes } from '../../apps/daemon/src/embed-auth.ts';
import { askInstance, embedClient, findInstance } from '../../apps/daemon/src/embed-instance.ts';
import { askInstance as askControl } from '../../apps/daemon/src/instance-client.ts';
import { instanceKey, instanceProof } from '../../apps/daemon/src/instance-proof.ts';
import { serveLockPath } from '../../apps/daemon/src/serve-lock.ts';
import { startServer } from '../../apps/daemon/src/server.ts';
import { isolateHome, restoreHome } from './lib/scratch.ts';

const entry = fileURLToPath(new URL('../../apps/daemon/src/cli.ts', import.meta.url));
const fixture = fileURLToPath(new URL('../../fixtures/synthetic/claude/checkout-fix.jsonl', import.meta.url));

let dir: string, home: string;
const cleanups: (() => unknown)[] = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'drishya-proof-')); isolateHome(dir); home = join(dir, 'data'); mkdirSync(home, { recursive: true }); });
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  restoreHome();
  // The asynchronous remove retries while Windows releases the folder; the synchronous one does not.
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}, 30_000);

interface Seen { method: string; url: string; body: string }
async function listener(answer: (req: IncomingMessage, res: ServerResponse, port: number) => unknown) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => { seen.push({ method: req.method!, url: req.url!, body: Buffer.concat(chunks).toString('utf8') }); void answer(req, res, port); });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const port = (server.address() as { port: number }).port;
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  return { port, seen };
}
async function real(options: Parameters<typeof startServer>[0] = { embedCodes: new EmbedCodes(), onShutdownRequest: () => {} }) {
  const app = new App(home);
  const run = await startServer({ app, port: 0, ...options });
  cleanups.push(async () => { await run.close(); await app.close(); });
  return { app, port: Number(new URL(run.url).port) };
}
const get = (port: number, path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; text: string }>((done, fail) => {
  const req = request({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => {
    let text = '';
    res.on('data', (chunk) => { text += chunk; });
    res.on('end', () => done({ status: res.statusCode!, text }));
  });
  req.on('error', fail);
  req.end();
});
const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** Windows keeps the folder until the process is gone, not just asked to go. */
async function end(pid: number) {
  if (pid === process.pid || !running(pid)) return;
  process.kill(pid);
  for (let i = 0; i < 200 && running(pid); i++) await new Promise((done) => setTimeout(done, 50));
}
const record = (value: Record<string, unknown>) => writeFileSync(serveLockPath(home), JSON.stringify(value) + '\n');
const listening = (port: number, pid = process.pid, startedAt = new Date().toISOString()) => record({ pid, port, startedAt, phase: 'listening', kind: 'embed-worker' });
const claims = () => ['embed-discovery', 'control'].flatMap((name) => existsSync(join(home, name)) ? readdirSync(join(home, name)).filter((file) => file.startsWith('claim-')) : []);
/** Every request the impostor got was the question itself: a random nonce, no body, nothing of ours. */
const onlyAsked = (seen: Seen[]) => {
  expect(seen.length).toBeGreaterThan(0);
  for (const r of seen) {
    expect(`${r.method} ${r.url}`).toMatch(/^GET \/v1\/(control\/)?proof\?nonce=[a-f0-9]{64}$/);
    expect(r.body).toBe('');
  }
};

const impostors: [string, () => Promise<{ port: number; seen: Seen[] }>][] = [
  ['agrees to everything', () => listener((_req, res) => res.end(JSON.stringify({ ok: true, proof: 'a'.repeat(64), result: { url: 'http://127.0.0.1:1/' } })))],
  ['passes the question to the real instance on another port', async () => {
    const instance = await real();
    await instanceKey(home);
    return listener(async (req, res) => { const reply = await get(instance.port, req.url!); res.statusCode = reply.status; res.end(reply.text); });
  }],
  // The port changes hands between the proof and the request: the proof was real, the next connection is not.
  ['takes over the port right after a real proof', () => listener(async (req, res, port) => {
    const nonce = new URL(req.url!, 'http://x').searchParams.get('nonce');
    res.setHeader('connection', 'close');
    res.end(JSON.stringify({ proof: await instanceProof(home, port, nonce) }));
  })],
];

describe.each(impostors)('a listener on the recorded port that %s', (_name, start) => {
  it('gets no claim from a launcher or from ps and stop', async () => {
    const impostor = await start();
    await expect(askInstance({ pid: process.pid, port: impostor.port }, home, { app: true })).rejects.toThrow('EMBED_UNAVAILABLE');
    for (const path of ['/v1/control/status', '/v1/shutdown']) expect(await askControl(home, impostor.port, path)).toBeUndefined();
    onlyAsked(impostor.seen);
    expect(claims()).toEqual([]);
  });
});

it('a record whose process is ours but whose listener proves nothing fails explicitly and is kept', async () => {
  const impostor = await listener((_req, res) => res.end('{"ok":true}'));
  listening(impostor.port);
  await expect(findInstance(home)).rejects.toThrow('listener not proven');
  expect(existsSync(serveLockPath(home))).toBe(true);
  onlyAsked(impostor.seen);
});

it('a record left behind, its PID now another process, starts a fresh instance and gives the impostor nothing', async () => {
  const app = new App(home);
  const recordingId = (await app.ingest.importSource('claude-code', fixture)).recordingId;
  await app.close();
  const impostor = await listener((_req, res) => res.end('{"ok":true}'));
  // A program that started long after the record was written: it took the number later.
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  cleanups.push(() => end(other.pid!));
  listening(impostor.port, other.pid!, '2020-01-01T00:00:00.000Z');
  cleanups.push(async () => { if (existsSync(serveLockPath(home))) await end((JSON.parse(readFileSync(serveLockPath(home), 'utf8')) as { pid: number }).pid); });
  const env = { ...process.env, DRISHYA_HOME: home, DRISHYA_EMBED_PORT: '0', DRISHYA_EMBED_IDLE_MS: '5000', DRISHYA_EMBED_KEEP_ALIVE_MS: '0' };
  const launch = await embedClient(home, entry, env).open({ sessionId: recordingId });
  expect(launch.port).not.toBe(impostor.port);
  onlyAsked(impostor.seen);
}, 60_000);

it('the real instance proves itself, and the proof route gives nothing away', async () => {
  const instance = await real();
  listening(instance.port);
  expect(await findInstance(home)).toMatchObject({ port: instance.port });
  expect(String(await askInstance({ pid: process.pid, port: instance.port }, home, { app: true }))).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${instance.port}/`));
  expect((await askControl(home, instance.port, '/v1/control/status'))?.status).toBe(200);

  const key = readFileSync(join(home, 'embed-discovery', 'instance.key'), 'utf8');
  if (process.platform !== 'win32') expect(statSync(join(home, 'embed-discovery')).mode & 0o077).toBe(0);
  const nonce = 'b'.repeat(64);
  const reply = await get(instance.port, `/v1/proof?nonce=${nonce}`);
  expect(reply.status).toBe(200);
  expect(Object.keys(JSON.parse(reply.text))).toEqual(['proof']);
  expect(reply.text.includes(key)).toBe(false);
  expect((await get(instance.port, '/v1/proof?nonce=short')).status).toBe(404);
  expect((await get(instance.port, '/v1/proof')).status).toBe(404);
  expect((await get(instance.port, `/v1/proof?nonce=${nonce}`, { origin: 'http://evil.example' })).status).toBe(403);
});

it('a question from anyone writes nothing: with no key yet there is no answer and none is made', async () => {
  const instance = await real();
  expect((await get(instance.port, `/v1/proof?nonce=${'c'.repeat(64)}`)).status).toBe(404);
  expect(existsSync(join(home, 'embed-discovery', 'instance.key'))).toBe(false);
});

it('a server that takes no claims answers no proof', async () => {
  const instance = await real({});
  await instanceKey(home);
  expect((await get(instance.port, `/v1/proof?nonce=${'d'.repeat(64)}`)).status).toBe(404);
});
