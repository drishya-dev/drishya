// FILES (#602): the Files tree lists the approved folder. Names only, only inside the approved root, never through a link,
// never a path that climbs out, and never to a remembered (read-only) pane.
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { grantAccess, importHostile, makeRepo, write } from './lib/seed.ts';
import { startScratch, type Scratch } from './lib/scratch.ts';

const OUTSIDE_NAME = 'outside-canary-91c2.txt';
let s: Scratch, repo: string, rec: string, other: string;
const links: string[] = [];
const enc = encodeURIComponent;
const list = (id: string, path = '') => s.call(`/v1/recordings/${enc(id)}/workspace/folder?path=${enc(path)}`, { headers: s.bearer });
const find = (id: string, q: string) => s.call(`/v1/recordings/${enc(id)}/workspace/find?q=${enc(q)}`, { headers: s.bearer });
const present = (id: string, paths: string[]) => s.call(`/v1/recordings/${enc(id)}/workspace/present`, { method: 'POST', headers: { ...s.bearer, 'content-type': 'application/json' }, body: JSON.stringify({ paths }) });

beforeAll(async () => {
  s = await startScratch();
  repo = makeRepo(join(s.dir, 'repo'));
  write(join(s.dir, 'outside', OUTSIDE_NAME), 'x\n');
  write(join(s.dir, OUTSIDE_NAME), 'x\n');
  write(join(repo, '.env'), 'TOKEN=x\n');
  mkdirSync(join(repo, 'empty'));
  try { symlinkSync(join(s.dir, 'outside'), join(repo, 'link-dir'), process.platform === 'win32' ? 'junction' : 'dir'); links.push('link-dir'); } catch { /* links unavailable here */ }
  try { symlinkSync(join(repo, 'src'), join(repo, 'inner-link'), process.platform === 'win32' ? 'junction' : 'dir'); links.push('inner-link'); } catch { /* links unavailable here */ }
  rec = await importHostile(s, 'claude-code', repo);
  other = await importHostile(s, 'codex', makeRepo(join(s.dir, 'other-repo')));
});
afterAll(async () => { await s.close(); });

describe('folder listing', () => {
  it('lists nothing before the person approves reading this folder', async () => {
    expect((await list(rec)).status).toBe(403);
    expect((await find(rec, 'a')).status).toBe(403);
    expect((await present(rec, ['src/a.ts'])).status).toBe(403);
  });

  it('lists the approved root only, and never another session’s folder', async () => {
    await grantAccess(s, rec);
    const root = await list(rec);
    expect(root.status).toBe(200);
    const names = root.json.entries.map((entry: { name: string }) => entry.name);
    expect(names).toEqual(expect.arrayContaining(['src', 'empty', 'README.md', '.env']));
    expect(names).not.toContain('.git');
    expect(root.json.entries.find((entry: { name: string }) => entry.name === '.env')).toEqual({ name: '.env', kind: 'file', protected: true });
    expect((await list(other)).status).toBe(403);
    expect(root.text).not.toContain(OUTSIDE_NAME);
  });

  it('refuses every path that climbs out, is absolute, or names Git internals', async () => {
    for (const path of ['..', '../outside', 'src/../..', 'src/..', './src', '/', '/etc', 'C:/', 'C:\\Windows', 'src\\..\\..', '.git', 'src//a', '%2e%2e']) {
      const reply = await list(rec, path);
      expect(reply.status, path).toBeGreaterThanOrEqual(400);
      expect(reply.text, path).not.toContain(OUTSIDE_NAME);
    }
    const reply = await s.call(`/v1/recordings/${enc(rec)}/workspace/folder?path=..%2Foutside`, { headers: s.bearer });
    expect(reply.status).toBeGreaterThanOrEqual(400);
    expect((await present(rec, ['../' + OUTSIDE_NAME, '../outside/' + OUTSIDE_NAME])).json.present).toEqual([false, false]);
  });

  it('shows links as links and never lists, finds or confirms through them', async () => {
    if (!links.length) return;
    const root = await list(rec);
    for (const name of links) {
      expect(root.json.entries.find((entry: { name: string }) => entry.name === name)).toEqual({ name, kind: 'link' });
      expect((await list(rec, name)).status, name).toBe(403);
    }
    expect((await find(rec, 'canary')).json.paths).toEqual([]);
    expect((await present(rec, ['link-dir/' + OUTSIDE_NAME, 'inner-link/a.ts'])).json.present).toEqual([false, false]);
  });

  it('is closed to a remembered, read-only pane', async () => {
    // The pane allow-list lives with the embed pane grant (#595). The listing is part of the working tree, which a pane may
    // not reach; this checks the allow-list's own decision whenever it is present.
    const server = await import('../../apps/daemon/src/server.ts') as { paneMayCall?: (method: string, path: string) => boolean };
    if (!server.paneMayCall) return;
    expect(server.paneMayCall('GET', `/v1/recordings/${rec}/workspace/folder`)).toBe(false);
    expect(server.paneMayCall('GET', `/v1/recordings/${rec}/workspace/find`)).toBe(false);
    expect(server.paneMayCall('POST', `/v1/recordings/${rec}/workspace/present`)).toBe(false);
  });
});
