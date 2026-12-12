// #598: the local control routes. `/v1/control/status` says which sessions an instance follows, `/v1/control/unfollow`
// stops following one, and `/v1/shutdown` ends the daemon. Each takes only a one-use claim from this data folder, which no
// page can create: not the launch token, not a signed-in page, not a remembered pane.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createControlClaim } from '../../apps/daemon/src/claim.ts';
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
