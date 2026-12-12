// #598: the local control routes. `/v1/control/status` says which sessions an instance follows, `/v1/control/unfollow`
// stops following one, and `/v1/shutdown` ends the daemon. Each takes only a one-use claim from this data folder, which no
// page can create: not the launch token, not a signed-in page, not a remembered pane.
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EmbedCodes } from '../../apps/daemon/src/embed-auth.ts';
import { createControlClaim } from '../../apps/daemon/src/claim.ts';
import { readRegistry } from '../../apps/daemon/src/registry.ts';
import { startScratch, type Scratch } from './lib/scratch.ts';

const ROUTES = ['/v1/shutdown', '/v1/control/status', '/v1/control/unfollow'];

describe.each(ROUTES)('%s', (route) => {
  let s: Scratch;
  beforeEach(async () => { s = await startScratch(); });
  afterEach(async () => { await s.close(); });

  const ask = (headers: Record<string, string> = {}, body = '{}', extra: { method?: string; host?: string } = {}) =>
    s.call(route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body, ...extra });
  const claim = async (home = s.dataDir, port = s.port) => JSON.stringify({ claim: (await createControlClaim(home, port)).nonce, recordingId: 'rec_nothing' });
  const settled = () => new Promise((ok) => setTimeout(ok, 100));

  it('is refused without a claim: nothing, the launch token, a signed-in page, a pane or made-up proof', async () => {
    const cookie = await s.signIn();
    for (const headers of [{}, s.bearer, { cookie }, { cookie: `drishya_pane=${'0'.repeat(48)}` }, { authorization: 'Bearer wrong' }] as Record<string, string>[])
      expect((await ask(headers)).status).toBe(401);
    expect((await ask({}, JSON.stringify({ claim: '0'.repeat(64) }))).status).toBe(401);
    await settled();
    expect(s.stops).toBe(0);
  });

  it('refuses a claim made for another data folder or another port', async () => {
    expect((await ask({}, await claim(s.home))).status).toBe(401);
    expect((await ask({}, await claim(s.dataDir, s.port + 1))).status).toBe(401);
    await settled();
    expect(s.stops).toBe(0);
  });

  it('is refused to a page, another host name and a form post, even with a claim, and takes only a POST', async () => {
    const body = await claim();
    expect((await ask({ origin: 'http://evil.example' }, body)).status).toBe(403);
    expect((await ask({ origin: `http://127.0.0.1:${s.port}` }, body)).status).toBe(403);
    expect((await ask({}, body, { host: `evil.example:${s.port}` })).status).toBe(421);
    expect((await s.call(route, { method: 'POST', headers: { 'content-type': 'text/plain' }, body })).status).toBe(415);
    expect((await s.call(route)).status).toBe(401); // nothing to read without signing in, and no route when signed in
    expect((await s.call(route, { headers: s.bearer })).status).toBe(404);
    await settled();
    expect(s.stops).toBe(0);
  });
});

describe('a claim', () => {
  let s: Scratch;
  beforeEach(async () => { s = await startScratch(); });
  afterEach(async () => { await s.close(); });
  const post = (route: string, body: object) => s.call(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const nonce = async () => (await createControlClaim(s.dataDir, s.port)).nonce;

  it('reads the status once, and the reply carries no token', async () => {
    const claim = await nonce();
    const res = await post('/v1/control/status', { claim });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ pid: process.pid, port: s.port, sessions: [] });
    expect(res.text).not.toContain(s.token);
    expect((await post('/v1/control/status', { claim })).status).toBe(401);
  });

  it('stops the server once, and says what it stopped', async () => {
    const claim = await nonce();
    const res = await post('/v1/shutdown', { claim });
    expect(res.status).toBe(202);
    expect(res.json).toEqual({ stopping: true, pid: process.pid, port: s.port });
    expect((await post('/v1/shutdown', { claim })).status).toBe(401);
    await new Promise((ok) => setTimeout(ok, 100));
    expect(s.stops).toBe(1);
  });

  it('reads what is followed, and stop-following ends it without touching the journal', async () => {
    const journal = fileURLToPath(new URL('../../fixtures/synthetic/claude/checkout-fix.jsonl', import.meta.url));
    const before = statSync(journal);
    const rec = (await s.run.app.ingest.importSource('claude-code', journal)).recordingId;
    s.run.app.ingest.startLive(rec);
    const followed = async () => (await post('/v1/control/status', { claim: await nonce() })).json.sessions as { id: string; harness: string }[];
    expect((await followed()).map((x) => [x.id, x.harness])).toEqual([[rec, 'claude-code']]);
    const res = await post('/v1/control/unfollow', { claim: await nonce(), recordingId: rec });
    expect(res.json).toEqual({ live: false });
    expect(await followed()).toEqual([]);
    expect([statSync(journal).size, statSync(journal).mtimeMs]).toEqual([before.size, before.mtimeMs]);
  });

  it('does not count as activity, so `ps --watch` cannot hold an embed worker open', async () => {
    const before = s.run.activity().lastRequestAt;
    await new Promise((ok) => setTimeout(ok, 20));
    expect((await post('/v1/control/status', { claim: await nonce() })).status).toBe(200);
    expect(s.run.activity().lastRequestAt).toBe(before);
    await s.call('/v1/health');
    expect(s.run.activity().lastRequestAt).toBeGreaterThan(before);
  });

  it('cannot stop following a session that is not followed', async () => {
    expect((await post('/v1/control/unfollow', { claim: await nonce(), recordingId: 'rec_nothing' })).status).toBe(404);
    expect((await post('/v1/control/unfollow', { claim: await nonce() })).status).toBe(404);
  });
});

describe('a server that was not started by the CLI', () => {
  it('has no control route', async () => {
    const s = await startScratch({ onShutdownRequest: undefined });
    try {
      for (const route of ROUTES) {
        const res = await s.call(route, { method: 'POST', headers: { ...s.bearer, 'content-type': 'application/json' }, body: '{}' });
        expect(res.status).toBe(404);
      }
    } finally { await s.close(); }
  });
});

describe('the registry of running instances', () => {
  it("does not take an entry another user could have written", async () => {
    const s = await startScratch();
    try {
      const dir = join(s.home, 'run');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, '4242.json'), JSON.stringify({ id: 'abc123', pid: 4242, startedMs: 1, home: s.home, port: 4000 }), { mode: 0o600 });
      expect(readRegistry(dir)).toHaveLength(1);
      // Unix names the owner, so another account's folder is refused. Windows has no owner here: the folder is in the profile.
      if (process.getuid) expect(readRegistry(dir, process.getuid() + 1)).toEqual([]);
    } finally { await s.close(); }
  });
});

describe('a real remembered pane', () => {
  it('is refused every control route, and nothing stops', async () => {
    const codes = new EmbedCodes();
    const s = await startScratch({ embedCodes: codes });
    try {
      const rec = (await s.run.app.ingest.importSource('claude-code', fileURLToPath(new URL('../../fixtures/synthetic/claude/checkout-fix.jsonl', import.meta.url)))).recordingId;
      const json = { 'content-type': 'application/json' };
      const opened = await s.call('/v1/embed/session', { method: 'POST', headers: json, body: JSON.stringify({ code: codes.mint(rec), recordingId: rec }) });
      const pane = ([] as string[]).concat(opened.headers['set-cookie'] ?? []).find((line) => line.startsWith('drishya_pane='))!.split(';')[0]!;
      for (const route of ROUTES) expect((await s.call(route, { method: 'POST', headers: { ...json, cookie: pane }, body: '{}' })).status).toBe(403);
      await new Promise((ok) => setTimeout(ok, 100));
      expect(s.stops).toBe(0);
    } finally { await s.close(); }
  });
});
