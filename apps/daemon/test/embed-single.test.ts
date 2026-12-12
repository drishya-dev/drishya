import {copyFile, mkdir, mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {spawn, spawnSync, type ChildProcess} from 'node:child_process';
import {createServer} from 'node:net';
import {afterEach, expect, it} from 'vitest';
import {App} from '../src/app.ts';
import {askInstance, embedClient, findInstance} from '../src/embed-instance.ts';
import {createClaim, privateDirectory} from '../src/embed-private.ts';
import {serveLockPath} from '../src/serve-lock.ts';

// One Drishya process per data folder, whichever entry point starts it first.
const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const fixture = fileURLToPath(new URL('../../../fixtures/synthetic/claude/checkout-fix.jsonl', import.meta.url));
const alive = (pid: number) => {try {process.kill(pid, 0); return true;} catch {return false;}};
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {while (cleanups.length) await cleanups.pop()!();}, 30_000); // may wait out a late worker's idle stop
// The idle stop is short only in the tests that are about it: a launcher on a slow runner must not lose its worker to it.
async function scratch(idleMs = '60000') {
  const home = await mkdtemp(join(tmpdir(), 'drishya-embed-single-'));
  const app = new App(home); const imported = await app.ingest.importSource('claude-code', fixture); await app.close();
  // Windows restricts the claim folder once, with PowerShell: seconds on a hosted runner. Paid here, before any worker's idle clock.
  await privateDirectory(home);
  const env = {...process.env, DRISHYA_HOME: home, DRISHYA_EMBED_IDLE_MS: idleMs};
  cleanups.push(async () => {
    const record = JSON.parse(await readFile(serveLockPath(home), 'utf8').catch(() => 'null')) as {pid?: number} | null;
    if (record?.pid && record.pid !== process.pid && alive(record.pid)) {try {process.kill(record.pid);} catch { /* already gone */ }}
    await wait(300);
    await rm(home, {recursive: true, force: true, maxRetries: 20, retryDelay: 200});
  });
  return {home, env, sessionId: imported.recordingId};
}
const readRecord = async (home: string) => JSON.parse(await readFile(serveLockPath(home), 'utf8')) as Record<string, unknown>;

it('launchers racing on a fresh home end with one worker, one record and one port', async () => {
  // A short idle stop: on a slow machine a losing worker can start after the cleanup has killed the winner, take the folder
  // and hold its database until it stops by itself.
  const {home, env, sessionId} = await scratch('5000');
  const launches = await Promise.all([1, 2, 3].map(() => embedClient(home, entry, env).open({sessionId})));
  expect(new Set(launches.map(l => l.port)).size).toBe(1);
  expect(launches[0]!.port !== 7878 && launches[0]!.port !== 5180).toBe(true);
  expect(new Set(launches.map(l => l.url)).size).toBe(3); // each launcher got its own one-use code
  const record = await readRecord(home);
  expect(Object.keys(record).sort()).toEqual(['instanceId', 'kind', 'phase', 'pid', 'port', 'startedAt']);
  expect(record).toMatchObject({kind: 'embed-worker', phase: 'listening', port: launches[0]!.port});
  const code = new URLSearchParams(new URL(launches[0]!.url).hash.slice(1)).get('launch')!;
  expect(JSON.stringify(record).includes(code)).toBe(false);
  // The record is the only instance file: no second discovery entry, and every claim has been consumed or removed.
  expect((await readdir(home)).filter(name => /discovery|worker/.test(name) && name !== 'embed-discovery')).toEqual([]);
  expect((await readdir(join(home, 'embed-discovery'))).filter(name => name.startsWith('claim-'))).toEqual([]);
}, 60_000);

it('the pane link exchanges once for a cookie; the open route refuses a page, a replay and a missing claim', async () => {
  const {home, env, sessionId} = await scratch();
  const a = await embedClient(home, entry, env).open({sessionId});
  const u = new URL(a.url);
  const code = new URLSearchParams(u.hash.slice(1)).get('launch')!;
  const exchange = await fetch(u.origin + '/v1/embed/session', {method: 'POST', headers: {'content-type': 'application/json', origin: u.origin}, body: JSON.stringify({code, recordingId: a.recordingId})});
  expect(exchange.status).toBe(200);
  const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!;
  expect((await fetch(u.origin + '/v1/config', {headers: {cookie}})).status).toBe(200);
  const post = (body: unknown, headers: Record<string, string> = {}) => fetch(u.origin + '/v1/embed/open', {method: 'POST', headers: {'content-type': 'application/json', ...headers}, body: JSON.stringify(body)});
  expect((await post({sessionId})).status).toBe(401); // no claim
  expect((await post({claim: 'a'.repeat(32), sessionId})).status).toBe(401); // a claim nobody made
  const claim = await createClaim(home);
  expect((await post({claim: claim.nonce, sessionId}, {origin: u.origin})).status).toBe(400); // a page always carries an Origin
  expect((await post({claim: claim.nonce, sessionId}, {cookie})).status).toBe(400); // and a signed-in page is no launcher either
  const used = await post({claim: claim.nonce, sessionId});
  expect(used.status).toBe(200); await used.text();
  expect((await post({claim: claim.nonce, sessionId})).status).toBe(401); // a replay
  await claim.release();
}, 60_000);

it('a worker stops by itself when nobody looks, and removes the one record', async () => {
  const {home, env, sessionId} = await scratch('1000');
  const client = embedClient(home, entry, env);
  await client.open({sessionId});
  const pid = (await readRecord(home)).pid as number;
  const deadline = Date.now() + 30_000;
  while (alive(pid) && Date.now() < deadline) await wait(200);
  expect(alive(pid)).toBe(false);
  expect(existsSync(serveLockPath(home))).toBe(false);
}, 60_000);

it('a view opened while `drishya serve` runs reuses it, and a second serve reuses it too', async () => {
  const {home, env, sessionId} = await scratch();
  const serve: ChildProcess = spawn(process.execPath, [entry, 'serve', '--no-open', '--port', '0'], {env, stdio: 'ignore', windowsHide: true});
  cleanups.push(() => {serve.kill();});
  const deadline = Date.now() + 40_000;
  let instance = undefined;
  while (!instance && Date.now() < deadline) {instance = await findInstance(home).catch(() => undefined); if (!instance) await wait(150);}
  expect(instance).toMatchObject({pid: serve.pid, kind: 'serve'});
  const launched = await embedClient(home, entry, env).open({sessionId});
  expect(launched.port).toBe(instance!.port); // no worker started: the serve answered
  expect((await readRecord(home)).pid).toBe(serve.pid);
  const second = spawnSync(process.execPath, [entry, 'serve', '--no-open'], {env, encoding: 'utf8', timeout: 40_000, windowsHide: true});
  expect(second.status).toBe(0);
  expect(second.stdout).toContain('already running');
  expect(second.stdout).toContain(`port ${instance!.port}`);
  expect((await readRecord(home)).pid).toBe(serve.pid);
  const conflicting = spawnSync(process.execPath, [entry, 'serve', '--no-open', '--dev'], {env, encoding: 'utf8', timeout: 40_000, windowsHide: true});
  expect(conflicting.status).toBe(1);
}, 120_000);

it('`drishya serve` started while a worker runs reuses the worker', async () => {
  const {home, env, sessionId} = await scratch('60000');
  const launched = await embedClient(home, entry, env).open({sessionId});
  const worker = (await readRecord(home)).pid as number;
  const serve = spawnSync(process.execPath, [entry, 'serve', '--no-open'], {env, encoding: 'utf8', timeout: 40_000, windowsHide: true});
  expect(serve.status).toBe(0);
  expect(serve.stdout).toContain('already running');
  expect(serve.stdout).toContain('stops by itself');
  expect((await readRecord(home)).pid).toBe(worker);
  expect((await readRecord(home)).port).toBe(launched.port);
}, 120_000);

it('an instance that was killed without cleaning up is replaced by the next launcher', async () => {
  const {home, env, sessionId} = await scratch('60000');
  await embedClient(home, entry, env).open({sessionId});
  const first = (await readRecord(home)).pid as number;
  process.kill(first); // on Windows this runs no cleanup: the record stays
  const gone = Date.now() + 15_000;
  while (alive(first) && Date.now() < gone) await wait(100);
  const second = await embedClient(home, entry, env).open({sessionId});
  expect(second.recordingId).toBe(sessionId);
  expect((await readRecord(home)).pid).not.toBe(first);
}, 120_000);

it('`drishya serve --port N` for another port reuses the running worker and says which port it is on', async () => {
  const {home, env, sessionId} = await scratch('60000');
  const launched = await embedClient(home, entry, env).open({sessionId});
  const asked = launched.port === 7878 ? '7879' : '7878'; // nothing is started on it: the running Drishya is reused
  const serve = spawnSync(process.execPath, [entry, 'serve', '--no-open', '--port', asked], {env, encoding: 'utf8', timeout: 40_000, windowsHide: true});
  expect(serve.status).toBe(0);
  expect(serve.stdout).toContain('already running');
  expect(serve.stdout).toContain(`you asked for port ${asked}`);
  expect((await readRecord(home)).port).toBe(launched.port);
}, 120_000);

it('`open` in an app with its own pane prints a link and starts no window; --home and --home-if-missing give the home page', async () => {
  const {home, env} = await scratch('60000');
  const run = (args: string[], extra: Record<string, string> = {}) => {
    const out = spawnSync(process.execPath, [entry, 'open', '--json', ...args], {env: {...env, ...extra}, encoding: 'utf8', timeout: 60_000, windowsHide: true, cwd: home});
    return {status: out.status, json: JSON.parse(out.stdout.trim().split('\n').pop() ?? '{}') as Record<string, unknown>};
  };
  const pane = {DRISHYA_HOST: 'pane'};
  const homePage = run(['--home'], pane);
  expect(homePage.status).toBe(0);
  expect(homePage.json).toMatchObject({pane: true, what: 'home'});
  expect(homePage.json.opened).toBeUndefined(); // nothing was started
  expect(String(homePage.json.url)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
  // A session that does not exist: an error, unless the home page was asked for as the fallback.
  const missing = run(['--session', 'no-such-session-12345678', '--harness', 'claude-code'], pane);
  expect(missing.status).toBe(1);
  expect(missing.json.error).toMatchObject({code: 'SESSION_NOT_FOUND'});
  const fallback = run(['--session', 'no-such-session-12345678', '--harness', 'claude-code', '--home-if-missing'], pane);
  expect(fallback.status).toBe(0);
  expect(fallback.json).toMatchObject({pane: true, what: 'home'});
}, 180_000);

it('a launcher can switch the open embed panes to a session, with a typed event that carries no link, and only embed panes hear it', async () => {
  const {home, env, sessionId} = await scratch('60000');
  const a = await embedClient(home, entry, env).open({sessionId});
  const u = new URL(a.url);
  const code = new URLSearchParams(u.hash.slice(1)).get('launch')!;
  const exchange = await fetch(u.origin + '/v1/embed/session', {method: 'POST', headers: {'content-type': 'application/json', origin: u.origin}, body: JSON.stringify({code, recordingId: a.recordingId})});
  const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!;
  const instance = (await findInstance(home))!;
  const ask = () => askInstance(instance, home, {sessionId}, {switch: true}) as Promise<{switched: number; recordingId: string}>;

  // No pane is connected yet: nobody is told, and nothing is made.
  expect(await ask()).toEqual({switched: 0, grants: 1, recordingId: sessionId}); // the pane that redeemed its link was remembered

  // An ordinary viewer (no ?embed=1) is connected: still nobody to switch.
  const plain = await fetch(u.origin + '/v1/changes', {headers: {cookie}});
  expect(await ask()).toEqual({switched: 0, grants: 1, recordingId: sessionId}); // the pane that redeemed its link was remembered

  // An embed pane connects: it is told, and the event is exactly one recording id.
  const pane = await fetch(u.origin + '/v1/changes?embed=1', {headers: {cookie}});
  const reader = pane.body!.getReader();
  let heard = '';
  const read = (async () => { const decoder = new TextDecoder(); while (!/event: embed-switch\ndata: .*\n\n/.test(heard)) { const {value, done} = await reader.read(); if (done) return; heard += decoder.decode(value); } })();
  expect(await ask()).toEqual({switched: 1, grants: 1, recordingId: sessionId});
  await Promise.race([read, wait(5000)]);
  const event = /event: embed-switch\ndata: (.*)\n/.exec(heard);
  expect(event).not.toBeNull();
  expect(JSON.parse(event![1]!)).toEqual({recordingId: sessionId});
  expect(heard.slice(heard.indexOf('event: embed-switch'))).not.toMatch(/launch|token|http|code/i);
  await reader.cancel(); await plain.body!.cancel();

  // The switch route is the launcher route: a missing claim is refused, and a page's Origin is refused outright.
  const post = (body: unknown, headers: Record<string, string> = {}) => fetch(u.origin + '/v1/embed/open', {method: 'POST', headers: {'content-type': 'application/json', ...headers}, body: JSON.stringify(body)});
  expect((await post({sessionId, switch: true})).status).toBe(401);
  expect((await post({sessionId, switch: true, claim: 'a'.repeat(32)}, {origin: u.origin})).status).toBe(400);
  // A session that is not in this data folder cannot be switched to.
  await expect(askInstance(instance, home, {sessionId: 'rec_00000000deadbeef'}, {switch: true})).rejects.toMatchObject({code: 'SESSION_NOT_FOUND'});
}, 120_000);

const freePort = () => new Promise<number>((ok, fail) => { const s = createServer(); s.once('error', fail); s.listen(0, '127.0.0.1', () => { const p = (s.address() as {port: number}).port; s.close(() => ok(p)); }); });

it('the one Drishya prefers a stable port, so a saved pane tab stays valid across restarts, and says so when it has to use another', async () => {
  const wanted = await freePort();
  const a = await scratch('60000');
  const env = {...a.env, DRISHYA_EMBED_PORT: String(wanted)};
  const first = await embedClient(a.home, entry, env).open({sessionId: a.sessionId});
  expect(first.port).toBe(wanted);
  // It stops and starts again: the same address.
  const record = await readRecord(a.home);
  process.kill(record.pid as number);
  await wait(800);
  const again = await embedClient(a.home, entry, env).open({sessionId: a.sessionId});
  expect(again.port).toBe(wanted);
  // Another data folder wants the same port while the first still holds it: it listens elsewhere, and the caller can tell.
  const b = await scratch('60000');
  const other = await embedClient(b.home, entry, {...b.env, DRISHYA_EMBED_PORT: String(wanted)}).open({sessionId: b.sessionId});
  expect(other.port).not.toBe(wanted);
  expect(other.port > 0).toBe(true);
  // DRISHYA_EMBED_PORT=0 means a random port, which is what every test run uses.
  const c = await scratch('60000');
  expect((await embedClient(c.home, entry, {...c.env, DRISHYA_EMBED_PORT: '0'}).open({sessionId: c.sessionId})).port).not.toBe(7878);
}, 120_000);

it('switching: nothing remembered and nothing running starts nothing; a remembered pane gets the session as pending focus', async () => {
  const {home, env, sessionId} = await scratch('60000');
  const client = embedClient(home, entry, env);
  // No grant and no instance: nothing is started.
  expect(await client.switchView({sessionId})).toEqual({switched: 0, grants: 0});
  expect(existsSync(serveLockPath(home))).toBe(false);
  // A pane redeems its link, which remembers it.
  const opened = await client.open({sessionId});
  const u = new URL(opened.url);
  const code = new URLSearchParams(u.hash.slice(1)).get('launch')!;
  const exchange = await fetch(u.origin + '/v1/embed/session', {method: 'POST', headers: {'content-type': 'application/json', origin: u.origin}, body: JSON.stringify({code, recordingId: opened.recordingId})});
  const cookies = exchange.headers.getSetCookie().map(c => c.split(';')[0]!);
  expect(cookies.some(c => c.startsWith('drishya_pane='))).toBe(true);
  // With no pane connected, a switch is kept for the one that comes back, and only once.
  expect(await client.switchView({sessionId})).toMatchObject({switched: 0, grants: 1, recordingId: opened.recordingId});
  const focus = () => fetch(u.origin + '/v1/embed/focus', {headers: {cookie: cookies.join('; ')}}).then(r => r.json()) as Promise<{recordingId: string | null}>;
  expect(await focus()).toEqual({recordingId: opened.recordingId});
  expect(await focus()).toEqual({recordingId: null});
  // After Drishya stops, a remembered pane means the next switch starts it again.
  process.kill((await readRecord(home)).pid as number);
  await wait(800);
  expect(await client.switchView({sessionId})).toMatchObject({switched: 0, grants: 1, recordingId: opened.recordingId});
  expect(existsSync(serveLockPath(home))).toBe(true);
}, 120_000);

it('with a remembered pane the worker outlives the idle timer (so the fixed address keeps answering); with none it stops as before', async () => {
  const redeem = async (link: {url: string; recordingId: string}) => {
    const u = new URL(link.url);
    const code = new URLSearchParams(u.hash.slice(1)).get('launch')!;
    const res = await fetch(u.origin + '/v1/embed/session', {method: 'POST', headers: {'content-type': 'application/json', origin: u.origin}, body: JSON.stringify({code, recordingId: link.recordingId})});
    expect(res.status).toBe(200); await res.text();
  };
  // No pane was ever remembered: the idle timer applies.
  const a = await scratch('1000');
  const envA = {...a.env, DRISHYA_EMBED_KEEP_ALIVE_MS: '60000'};
  await embedClient(a.home, entry, envA).open({sessionId: a.sessionId});
  const pidA = (await readRecord(a.home)).pid as number;
  for (let i = 0; i < 40 && alive(pidA); i++) await wait(250);
  expect(alive(pidA)).toBe(false);
  // A remembered pane exists: the worker is still there well past the idle time.
  const b = await scratch('1000');
  const envB = {...b.env, DRISHYA_EMBED_KEEP_ALIVE_MS: '60000'};
  const link = await embedClient(b.home, entry, envB).open({sessionId: b.sessionId});
  await redeem(link);
  const pidB = (await readRecord(b.home)).pid as number;
  await wait(4000);
  expect(alive(pidB)).toBe(true);
  // Keep-alive off: back to the ordinary stop, even with a remembered pane.
  const c = await scratch('1000');
  const envC = {...c.env, DRISHYA_EMBED_KEEP_ALIVE_MS: '0'};
  const linkC = await embedClient(c.home, entry, envC).open({sessionId: c.sessionId});
  await redeem(linkC);
  const pidC = (await readRecord(c.home)).pid as number;
  for (let i = 0; i < 40 && alive(pidC); i++) await wait(250);
  expect(alive(pidC)).toBe(false);
}, 120_000);

it('a pane belongs to the app whose launcher opened it: each app\'s switch reaches only its own pane, and a page cannot choose its app', async () => {
  const {home, env, sessionId} = await scratch('60000');
  /** Opens a pane the way an app does: a link from that app's launcher, redeemed, its change stream connected. */
  const openPane = async (host?: 'claude-desktop' | 'codex-app') => {
    const link = await embedClient(home, entry, env, {host}).open({sessionId});
    const u = new URL(link.url);
    const code = new URLSearchParams(u.hash.slice(1)).get('launch')!;
    const exchange = await fetch(u.origin + '/v1/embed/session', {method: 'POST', headers: {'content-type': 'application/json', origin: u.origin}, body: JSON.stringify({code, recordingId: link.recordingId})});
    expect(exchange.status).toBe(200);
    const cookie = exchange.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    const stream = await fetch(u.origin + '/v1/changes?embed=1', {headers: {cookie}});
    const reader = stream.body!.getReader();
    const pane = {origin: u.origin, cookie, heard: 0, close: () => reader.cancel()};
    void (async () => { const decoder = new TextDecoder(); let text = ''; for (;;) { const {value, done} = await reader.read().catch(() => ({value: undefined, done: true})); if (done) return; text += decoder.decode(value); pane.heard = (text.match(/event: embed-switch/g) ?? []).length; } })();
    return pane;
  };
  const claude = await openPane('claude-desktop');
  const codex = await openPane('codex-app');
  const ask = (host?: 'claude-desktop' | 'codex-app') => embedClient(home, entry, env, {host}).switchView({sessionId});
  const settle = () => wait(400);

  // Each app's hook moves only its own pane.
  expect(await ask('claude-desktop')).toMatchObject({switched: 1, grants: 1});
  await settle();
  expect([claude.heard, codex.heard]).toEqual([1, 0]);
  expect(await ask('codex-app')).toMatchObject({switched: 1, grants: 1});
  await settle();
  expect([claude.heard, codex.heard]).toEqual([1, 1]);
  // A request that names no app reaches neither: it is never "any pane".
  expect(await ask()).toMatchObject({switched: 0});
  await settle();
  expect([claude.heard, codex.heard]).toEqual([1, 1]);

  // An app with no connected pane switches nothing, and the other app's pane is not told in its place.
  await codex.close(); await wait(500);
  expect(await ask('codex-app')).toMatchObject({switched: 0});
  await settle();
  expect([claude.heard, codex.heard]).toEqual([1, 1]);
  // What it left for a pane that comes back is for that app only.
  const focus = async (pane: {origin: string; cookie: string}) => ((await (await fetch(pane.origin + '/v1/embed/focus', {headers: {cookie: pane.cookie}})).json()) as {recordingId: string | null}).recordingId;
  expect(await focus(claude)).toBeNull();
  expect(await focus(codex)).toBe(sessionId);
  expect(await focus(codex)).toBeNull(); // and only once
  await claude.close();

  // The host comes from the launcher's request, never from the page: a page that adds one to its exchange is refused.
  const link = await embedClient(home, entry, env).open({sessionId});
  const u = new URL(link.url);
  const code = new URLSearchParams(u.hash.slice(1)).get('launch')!;
  const forged = await fetch(u.origin + '/v1/embed/session', {method: 'POST', headers: {'content-type': 'application/json', origin: u.origin}, body: JSON.stringify({code, recordingId: link.recordingId, host: 'claude-desktop'})});
  expect(forged.status).toBe(401);
  // A link opened with no app makes an unbound pane: no app's switch reaches it, only a request that names no app.
  const loose = await openPane(undefined);
  expect(await ask('claude-desktop')).toMatchObject({switched: 0});
  expect(await ask('codex-app')).toMatchObject({switched: 0});
  await settle();
  expect(loose.heard).toBe(0);
  expect(await ask()).toMatchObject({switched: 1});
  await settle();
  expect(loose.heard).toBe(1);
  await loose.close();
}, 120_000);

it('`open --switch --link-if-none` (the hook\'s call) makes the pane link only when no pane of the app took the session, bound to that app', async () => {
  const {home, env: base, sessionId} = await scratch('60000');
  // The hook asks by the harness's own session id, which is found as a journal file name under the harness's home.
  const fixtureId = (await readFile(fixture, 'utf8')).match(/"sessionId":"([^"]+)"/)![1]!;
  const claudeHome = join(home, 'claude-home');
  await mkdir(join(claudeHome, 'projects', 'p'), {recursive: true});
  await copyFile(fixture, join(claudeHome, 'projects', 'p', fixtureId + '.jsonl'));
  const env = {...base, DRISHYA_CLAUDE_HOME: claudeHome};
  const run = (args: string[]) => {
    const out = spawnSync(process.execPath, [entry, 'open', '--json', ...args], {env: {...env, DRISHYA_HOST: 'pane'}, encoding: 'utf8', timeout: 60_000, windowsHide: true, cwd: home});
    return {status: out.status, json: JSON.parse(out.stdout.trim().split('\n').pop() ?? '{}') as Record<string, unknown>};
  };
  const args = ['--switch', '--link-if-none', '--session', fixtureId, '--harness', 'claude-code'];
  // Nothing connected: the answer carries a one-use link for this session, made for the app named, and the plain switch result.
  const none = run([...args, '--host', 'claude-desktop']);
  expect(none.status).toBe(0);
  expect(none.json).toMatchObject({switched: 0, pane: true});
  expect(String(none.json.recordingId)).toMatch(/^rec_[a-f0-9]{8,64}$/);
  expect(String(none.json.url)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?embed=1&recording=rec_[a-f0-9]+#launch=[A-Za-z0-9_-]{43}$/);
  // Without the flag no link is made; an unknown app is refused.
  expect(run(['--switch', '--session', fixtureId, '--harness', 'claude-code', '--host', 'claude-desktop']).json.url).toBeUndefined();
  expect(run([...args, '--host', 'somewhere-else']).json).toMatchObject({error: {code: 'INVALID_SELECTION'}});
  // The link opens a pane of that app: once it is connected, the same call switches it and makes no link.
  const u = new URL(String(none.json.url));
  const exchange = await fetch(u.origin + '/v1/embed/session', {method: 'POST', headers: {'content-type': 'application/json', origin: u.origin}, body: JSON.stringify({code: new URLSearchParams(u.hash.slice(1)).get('launch')!, recordingId: none.json.recordingId})});
  const cookie = exchange.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  const stream = await fetch(u.origin + '/v1/changes?embed=1', {headers: {cookie}});
  const reader = stream.body!.getReader();
  await wait(300);
  const same = run([...args, '--host', 'claude-desktop']);
  expect(same.json).toMatchObject({switched: 1});
  expect(same.json.url).toBeUndefined();
  // The other app asking gets its own link: that pane is not its pane.
  const other = run([...args, '--host', 'codex-app']);
  expect(other.json).toMatchObject({switched: 0, pane: true});
  expect(String(other.json.url)).toContain('#launch=');
  await reader.cancel();
}, 120_000);
