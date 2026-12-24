// #598 (0.2.1): Settings → About stops this Drishya with `POST /v1/instance/stop`. Unlike `/v1/shutdown` (a CLI claim only),
// this route is for the page, so it sits behind the sign-in. Only a full sign-in on a server the CLI started may use it: never
// nobody, a remembered (read-only) pane, a page signed in by an agent pane's launch link, another site, or a form post. Every
// refusal leaves the server running; nothing here ends a process by its PID.
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EmbedCodes } from '../../apps/daemon/src/embed-auth.ts';
import { startScratch, type Scratch } from './lib/scratch.ts';

const ROUTE = '/v1/instance/stop';
const CONFIRM = JSON.stringify({ confirm: true });
const json = { 'content-type': 'application/json' };
const settled = () => new Promise((ok) => setTimeout(ok, 100));
const journal = fileURLToPath(new URL('../../fixtures/synthetic/claude/checkout-fix.jsonl', import.meta.url));

describe(ROUTE, () => {
  let s: Scratch;
  let codes: EmbedCodes;
  beforeEach(async () => { codes = new EmbedCodes(); s = await startScratch({ embedCodes: codes }); });
  afterEach(async () => { await s.close(); });

  const stop = (headers: Record<string, string> = {}, body = CONFIRM, extra: { method?: string; host?: string } = {}) =>
    s.call(ROUTE, { method: 'POST', headers: { ...json, ...headers }, body, ...extra });
  const config = async (headers: Record<string, string>) => (await s.call('/v1/config', { headers })).json as { stoppable?: boolean };
  /** An agent pane's sign-in: its session cookie and its remembered-pane cookie, from one launch link. */
  const paneCookies = async (host?: 'claude-desktop') => {
    const rec = (await s.run.app.ingest.importSource('claude-code', journal)).recordingId;
    const opened = await s.call('/v1/embed/session', { method: 'POST', headers: json, body: JSON.stringify({ code: codes.mint(rec, host), recordingId: rec }) });
    expect(opened.status).toBe(200);
    const lines = ([] as string[]).concat(opened.headers['set-cookie'] ?? []);
    const pick = (name: string) => lines.find((line) => line.startsWith(`${name}=`))!.split(';')[0]!;
    return { session: pick('drishya_session'), pane: pick('drishya_pane') };
  };

  it('is refused without a sign-in, with a wrong token or a made-up cookie', async () => {
    for (const headers of [{}, { authorization: 'Bearer wrong' }, { cookie: `drishya_session=${'0'.repeat(48)}` }] as Record<string, string>[])
      expect((await stop(headers)).status).toBe(401);
    await settled();
    expect(s.stops).toBe(0);
  });

  it('is refused to a remembered pane, and the pane is told it cannot stop', async () => {
    const { pane } = await paneCookies();
    expect((await stop({ cookie: pane })).status).toBe(403);
    expect((await config({ cookie: pane })).stoppable).toBe(false);
    await settled();
    expect(s.stops).toBe(0);
  });

  it('is refused to a page signed in by an agent pane launch link, with or without an app', async () => {
    for (const host of [undefined, 'claude-desktop'] as const) {
      const { session, pane } = await paneCookies(host);
      expect((await stop({ cookie: session })).status).toBe(403);
      expect((await stop({ cookie: `${session}; ${pane}` })).status).toBe(403);
      expect((await config({ cookie: session })).stoppable).toBe(false);
    }
    await settled();
    expect(s.stops).toBe(0);
  });

  it('is refused to another site, another host name, a form post and a body without the confirmation', async () => {
    const cookie = await s.signIn();
    expect((await stop({ cookie, origin: 'http://evil.example' })).status).toBe(403);
    expect((await stop({ cookie }, CONFIRM, { host: `evil.example:${s.port}` })).status).toBe(421);
    expect((await s.call(ROUTE, { method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body: CONFIRM })).status).toBe(415);
    expect((await s.call(ROUTE, { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'confirm=true' })).status).toBe(415);
    for (const body of ['{}', '{"confirm":"true"}', '{"confirm":1}', '[true]', 'null'])
      expect((await stop({ cookie }, body)).status).toBe(400);
    expect((await s.call(ROUTE, { headers: { cookie } })).status).toBe(404); // only a POST
    await settled();
    expect(s.stops).toBe(0);
  });

  it('stops a server the CLI started, for a full sign-in, after the reply, and says nothing secret', async () => {
    const cookie = await s.signIn();
    expect((await config({ cookie })).stoppable).toBe(true);
    const res = await stop({ cookie });
    expect(res.status).toBe(202);
    expect(res.json).toEqual({ stopping: true });
    expect(res.text).not.toContain(s.token);
    await settled();
    expect(s.stops).toBe(1);
  });

  it('stops for the launch token too', async () => {
    expect((await config(s.bearer)).stoppable).toBe(true);
    expect((await stop(s.bearer)).status).toBe(202);
    await settled();
    expect(s.stops).toBe(1);
  });

  it('leaves the CLI-only routes as they were: a signed-in page still cannot use /v1/shutdown', async () => {
    const cookie = await s.signIn();
    expect((await s.call('/v1/shutdown', { method: 'POST', headers: { ...json, cookie }, body: CONFIRM })).status).toBe(401);
    expect((await s.call('/v1/shutdown', { method: 'POST', headers: { ...json, cookie, origin: `http://127.0.0.1:${s.port}` }, body: CONFIRM })).status).toBe(403);
    await settled();
    expect(s.stops).toBe(0);
  });
});

describe('a server that was not started by the CLI', () => {
  it('cannot be stopped from the page, and says so in its config', async () => {
    const s = await startScratch({ onShutdownRequest: undefined });
    try {
      const cookie = await s.signIn();
      expect(((await s.call('/v1/config', { headers: { cookie } })).json as { stoppable?: boolean }).stoppable).toBe(false);
      expect((await s.call(ROUTE, { method: 'POST', headers: { ...json, cookie }, body: CONFIRM })).status).toBe(404);
      await settled();
      expect(s.stops).toBe(0);
    } finally { await s.close(); }
  });
});
