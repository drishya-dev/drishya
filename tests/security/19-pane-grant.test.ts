// EMBED remembered panes: the `drishya_pane` cookie signs in read-only embed requests and nothing else. Synthetic data only;
// a cookie value is never printed (expectations compare booleans).
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EmbedCodes } from '../../apps/daemon/src/embed-auth.ts';
import { PaneGrants, paneGrantsPath } from '../../apps/daemon/src/pane-grants.ts';
import { paneMayCall } from '../../apps/daemon/src/server.ts';
import { extractRoutes } from './lib/routes.ts';
import { startScratch, type Scratch } from './lib/scratch.ts';

let s: Scratch, rec: string, codes: EmbedCodes;
const routes = extractRoutes();
const fixture = new URL('../../fixtures/synthetic/claude/checkout-fix.jsonl', import.meta.url);
const jsonHeaders = { 'content-type': 'application/json' };

beforeAll(async () => {
  codes = new EmbedCodes();
  s = await startScratch({ embedCodes: codes });
  rec = (await s.run.app.ingest.importSource('claude-code', fixture.pathname.replace(/^\/([A-Za-z]:)/, '$1'))).recordingId;
});
afterAll(async () => { await s.close(); });

/** Redeems a one-use launch code, the way a pane does; returns the Set-Cookie lines. */
async function redeem() {
  const reply = await s.call('/v1/embed/session', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ code: codes.mint(rec), recordingId: rec }) });
  expect(reply.status).toBe(200);
  const lines = ([] as string[]).concat(reply.headers['set-cookie'] ?? []);
  const pane = lines.find((l) => l.startsWith('drishya_pane='))!;
  return { lines, pane, token: pane.split(';')[0]!.split('=')[1]!, session: lines.find((l) => l.startsWith('drishya_session='))!.split(';')[0]! };
}

describe('how the grant is issued', () => {
  it('comes only from redeeming a one-use launch code, as an HttpOnly SameSite=Strict 30-day cookie with 32 random bytes', async () => {
    const { pane, token } = await redeem();
    expect(/^[a-f0-9]{64}$/.test(token)).toBe(true);
    expect(pane).toMatch(/; HttpOnly/); expect(pane).toMatch(/; SameSite=Strict/); expect(pane).toMatch(/; Path=\//); expect(pane).toMatch(/; Max-Age=2592000(;|$)/);
    // The ordinary token sign-in and the one-use home link never mint one.
    const plain = await s.call('/v1/session', { method: 'POST', headers: { authorization: `Bearer ${s.token}` } });
    expect(([] as string[]).concat(plain.headers['set-cookie'] ?? []).some((l) => l.startsWith('drishya_pane='))).toBe(false);
    // A request that already carries a grant cannot mint another without a launch code.
    const again = await s.call('/v1/embed/session', { method: 'POST', headers: { ...jsonHeaders, cookie: `drishya_pane=${token}` }, body: JSON.stringify({ code: 'x'.repeat(43), recordingId: rec }) });
    expect(again.status).toBe(401);
  });
  it('is stored only as its SHA-256, in the owner-only folder, and appears nowhere else on disk', async () => {
    const { token } = await redeem();
    const file = readFileSync(paneGrantsPath(s.dataDir), 'utf8');
    expect(file.includes(token)).toBe(false);
    expect(file.includes(createHash('sha256').update(token).digest('hex'))).toBe(true);
    if (process.platform !== 'win32') expect(statSync(paneGrantsPath(s.dataDir)).mode & 0o077).toBe(0);
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
    const leaked = walk(s.dataDir).filter((f) => { try { const bytes = readFileSync(f); return bytes.length < 20e6 && bytes.includes(token); } catch { return false; } });
    expect(leaked).toEqual([]);
  });
  it('is never in a response body, a header other than its own Set-Cookie, a URL or the daemon log', async () => {
    const { token } = await redeem();
    const cookie = `drishya_pane=${token}`;
    const seen: string[] = [];
    for (const path of ['/v1/recordings', `/v1/recordings/${rec}`, '/v1/config', '/v1/embed/focus', `/v1/recordings/${rec}/nothing`]) {
      const r = await s.call(path, { headers: { cookie } });
      seen.push(r.text, JSON.stringify({ ...r.headers, 'set-cookie': undefined }));
    }
    expect(seen.some((t) => t.includes(token))).toBe(false);
    expect(s.logs.some((l) => l.includes(token))).toBe(false);
    const listed = await s.call('/v1/pane-grants', { headers: { cookie: (await redeem()).session } });
    expect(listed.text.includes(token)).toBe(false);
    expect(Object.keys(listed.json.items[0]).sort()).toEqual(['createdAt', 'id', 'lastUsed']);
  });
});

describe('what a grant can reach', () => {
  it('opens exactly the routes the scope names, and every other route the server has answers 403', async () => {
    const { token } = await redeem();
    const cookie = `drishya_pane=${token}`;
    expect(routes.length).toBeGreaterThan(80);
    let refused = 0, allowed = 0;
    for (const route of routes) {
      const path = route.path(rec);
      if (path === '/v1/changes') continue; // a stream; covered below
      if (route.template === '/v1/embed/open' || route.template === '/v1/embed/session' || route.template === '/v1/health' || route.template === '/v1/proof' || route.template === '/v1/control/proof' || route.template === '/v1/session' && route.method === 'POST') continue; // before the gate
      const reply = await s.call(path, { method: route.method, headers: route.method === 'GET' ? { cookie } : { cookie, ...jsonHeaders }, body: route.method === 'GET' ? undefined : '{}' });
      if (paneMayCall(route.method, path.split('?')[0]!)) {
        allowed++;
        expect([401, 403], `${route.method} ${route.template} must be open to a remembered pane`).not.toContain(reply.status);
      } else {
        refused++;
        expect(reply.status, `${route.method} ${route.template} must be closed to a remembered pane`).toBe(403);
      }
    }
    expect(refused).toBeGreaterThan(50); expect(allowed).toBeGreaterThan(15);
  });
  it('the table itself: reading and paging yes; acting, exporting, importing, managing, the working tree and Git no', () => {
    const yes: [string, string][] = [['GET', '/v1/recordings'], ['GET', '/v1/recordings/rec_1'], ['GET', '/v1/recordings/rec_1/projection'], ['POST', '/v1/recordings/rec_1/history'], ['GET', '/v1/changes'], ['GET', '/v1/embed/focus'], ['GET', '/v1/recordings/rec_1/controller']];
    const no: [string, string][] = [['POST', '/v1/instance/stop'], ['POST', '/v1/diagnostics/open-log-folder'], ['GET', '/v1/diagnostics/open-log-folder'], ['POST', '/v1/recordings/rec_1/controller/prompt'], ['POST', '/v1/recordings/rec_1/controller/approval'], ['POST', '/v1/recordings/rec_1/controller/stop'], ['POST', '/v1/recordings/rec_1/workspace/approve'], ['GET', '/v1/recordings/rec_1/workspace/file'], ['GET', '/v1/recordings/rec_1/git'], ['GET', '/v1/recordings/rec_1/export'], ['DELETE', '/v1/recordings/rec_1'], ['POST', '/v1/import'], ['GET', '/v1/sources'], ['GET', '/v1/pane-grants'], ['DELETE', '/v1/pane-grants/0123456789abcdef'], ['POST', '/v1/github/optin'], ['PUT', '/v1/working-locations'], ['GET', '/v1/storage'], ['GET', '/v1/recordings/rec_1~x/git'], ['GET', '/v1/recordings/rec_1/controller/settings'], ['POST', '/v1/recordings/rec_1/graph/approve'], ['GET', '/v1/embed/focus/extra'], ['POST', '/v1/embed/focus'], ['GET', '/v1/recordings/%zz/projection']];
    for (const [m, p] of yes) expect(paneMayCall(m, p), `${m} ${p}`).toBe(true);
    for (const [m, p] of no) expect(paneMayCall(m, p), `${m} ${p}`).toBe(false);
  });
  it('the change stream opens for a grant, and is dropped when the grant is revoked', async () => {
    const { token, session } = await redeem();
    const stream = await fetch(`${s.run.url}/v1/changes?embed=1`, { headers: { cookie: `drishya_pane=${token}` } });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    await reader.read();
    const id = new PaneGrants(s.dataDir).list().find(() => true)!.id; // any grant: revoke all that exist to be sure this one goes
    for (const grant of new PaneGrants(s.dataDir).list()) await s.call(`/v1/pane-grants/${grant.id}`, { method: 'DELETE', headers: { cookie: session, ...jsonHeaders }, body: '{}' });
    expect(id).toBeTruthy();
    const done = await Promise.race([(async () => { for (;;) { const r = await reader.read(); if (r.done) return true; } })(), new Promise<boolean>((ok) => setTimeout(() => ok(false), 5000))]);
    expect(done).toBe(true);
  });
});

describe('the gates a grant still goes through', () => {
  it('a page on another origin or host is refused even with the cookie; a bad or revoked cookie is the same as none', async () => {
    const { token, session } = await redeem();
    const cookie = `drishya_pane=${token}`;
    expect((await s.call('/v1/recordings', { headers: { cookie, origin: 'https://evil.invalid' } })).status).toBe(403);
    expect((await s.call('/v1/recordings', { headers: { cookie }, host: 'evil.invalid' })).status).toBe(421);
    expect((await s.call('/v1/recordings', { headers: { cookie: `drishya_pane=${'0'.repeat(64)}` } })).status).toBe(401);
    expect((await s.call('/v1/recordings', { headers: { cookie: 'drishya_pane=short' } })).status).toBe(401);
    expect((await s.call('/v1/recordings', { headers: { cookie: `drishya_pane=${'0'.repeat(64)}; ${cookie}` } })).status).toBe(200); // cookie tossing from another port
    const flood = Array.from({ length: 100 }, (_, i) => `drishya_pane=${i.toString(16).padStart(64, '0')}`).join('; ');
    const started = performance.now();
    expect((await s.call('/v1/recordings', { headers: { cookie: flood } })).status).toBe(401);
    expect(performance.now() - started).toBeLessThan(2000);
    // Revocation is immediate and by identity.
    const id = new PaneGrants(s.dataDir).list().at(-1)!.id;
    expect((await s.call(`/v1/pane-grants/${id}`, { method: 'DELETE', headers: { cookie: session, ...jsonHeaders }, body: '{}' })).json).toEqual({ revoked: true });
    const after = await s.call('/v1/recordings', { headers: { cookie } });
    expect(after.status).toBe(401);
    expect((await s.call('/v1/pane-grants/not-an-id', { method: 'DELETE', headers: { cookie: session, ...jsonHeaders }, body: '{}' })).status).toBe(400);
  });
  it('signing out clears the grant cookie in the browser, and a grant cannot sign itself out or manage grants', async () => {
    const { token, session } = await redeem();
    const out = await s.call('/v1/session', { method: 'DELETE', headers: { cookie: session } });
    expect(([] as string[]).concat(out.headers['set-cookie'] ?? []).some((l) => /^drishya_pane=;.*Max-Age=0/.test(l))).toBe(true);
    const asPane = await s.call('/v1/pane-grants', { headers: { cookie: `drishya_pane=${token}` } });
    expect(asPane.status).toBe(403);
  });
});
