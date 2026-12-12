// #598: `/v1/shutdown` ends the daemon, so it takes local proof: the launch token, a signed-in session, or a one-use claim
// that only a process able to write the data folder can make. No page on another origin can use it.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStopClaim } from '../../apps/daemon/src/stop.ts';
import { startScratch, type Scratch } from './lib/scratch.ts';

describe('the shutdown request', () => {
  let s: Scratch;
  let stops: number;
  beforeEach(async () => { stops = 0; s = await startScratch({ onShutdownRequest: () => { stops++; } }); });
  afterEach(async () => { await s.close(); });

  const json = { 'content-type': 'application/json' };
  const ask = (headers: Record<string, string> = {}, body = '{}', extra: { method?: string; host?: string } = {}) =>
    s.call('/v1/shutdown', { method: 'POST', headers: { ...json, ...headers }, body, ...extra });
  const settled = () => new Promise((ok) => setTimeout(ok, 100));

  it('is refused without proof, with a wrong token, a made-up session or claim', async () => {
    expect((await ask()).status).toBe(401);
    expect((await ask({ authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await ask({ cookie: `drishya_session=${'0'.repeat(48)}` })).status).toBe(401);
    expect((await ask({ cookie: `drishya_pane=${'0'.repeat(48)}` })).status).toBe(401);
    expect((await ask({}, JSON.stringify({ claim: '0'.repeat(32) }))).status).toBe(401);
    await settled();
    expect(stops).toBe(0);
  });

  it('is refused to another origin, another host name, a form post and another method, even signed in', async () => {
    const cookie = await s.signIn();
    expect((await ask({ cookie, origin: 'http://evil.example' })).status).toBe(403);
    expect((await ask({ cookie, origin: `http://127.0.0.1:${s.port + 1}` })).status).toBe(403);
    expect((await ask({ cookie }, '{}', { host: `evil.example:${s.port}` })).status).toBe(421);
    expect((await s.call('/v1/shutdown', { method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body: '{}' })).status).toBe(415);
    expect((await s.call('/v1/shutdown', { headers: { cookie } })).status).toBe(405);
    await settled();
    expect(stops).toBe(0);
  });

  it('stops once for the signed-in page, and says what it stopped', async () => {
    const res = await ask({ cookie: await s.signIn(), origin: `http://127.0.0.1:${s.port}` });
    expect(res.status).toBe(202);
    expect(res.json).toEqual({ stopping: true, pid: process.pid, port: s.port });
    await settled();
    expect(stops).toBe(1);
  });

  it('takes the launch token, or a claim for this data folder exactly once', async () => {
    expect((await ask(s.bearer)).status).toBe(202);
    const claim = await createStopClaim(s.dataDir);
    expect((await ask({}, JSON.stringify({ claim: claim.nonce }))).status).toBe(202);
    expect((await ask({}, JSON.stringify({ claim: claim.nonce }))).status).toBe(401);
    const elsewhere = await createStopClaim(s.home);
    expect((await ask({}, JSON.stringify({ claim: elsewhere.nonce }))).status).toBe(401);
    await settled();
    expect(stops).toBe(2);
  });
});

describe('a server that was not started by the CLI', () => {
  it('has no shutdown route', async () => {
    const s = await startScratch();
    try {
      const res = await s.call('/v1/shutdown', { method: 'POST', headers: { ...s.bearer, 'content-type': 'application/json' }, body: '{}' });
      expect(res.status).toBe(404);
    } finally { await s.close(); }
  });
});
