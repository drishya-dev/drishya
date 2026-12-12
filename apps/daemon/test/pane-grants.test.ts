import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { PANE_TTL_MS, PaneGrants, clearPaneCookie, paneCookie, paneGrantsPath, paneTokensOf } from '../src/pane-grants.ts';

const DAY = 24 * 60 * 60 * 1000;
const scratch = () => mkdtempSync(join(tmpdir(), 'drishya-pane-grants-'));

it('stores only the hash of a grant, in an owner-only file, and never lists the cookie', async () => {
  const home = scratch();
  try {
    const grants = new PaneGrants(home);
    const token = await grants.issue();
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    const file = readFileSync(paneGrantsPath(home), 'utf8');
    expect(file.includes(token)).toBe(false);
    expect(file.includes(createHash('sha256').update(token).digest('hex'))).toBe(true);
    if (process.platform !== 'win32') expect(statSync(paneGrantsPath(home)).mode & 0o077).toBe(0);
    expect(JSON.stringify(grants.list()).includes(token)).toBe(false);
    expect(grants.check(token)?.id).toMatch(/^[a-f0-9]{16}$/);
    expect(grants.check('0'.repeat(64))).toBeUndefined();
    expect(grants.check('nope')).toBeUndefined();
    expect(grants.count()).toBe(1);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it('lasts 30 days from its last use, and a use renews it (at most once a minute)', async () => {
  const home = scratch();
  try {
    let t = 1_000_000_000_000;
    const grants = new PaneGrants(home, () => t);
    const token = await grants.issue();
    t += 10_000; expect(grants.check(token)?.renewed).toBe(false); // too soon to re-stamp
    t += 20 * DAY; expect(grants.check(token)?.renewed).toBe(true); // used on day 20: lasts to day 50
    t += 29 * DAY; expect(grants.check(token)).toBeDefined();
    t += PANE_TTL_MS + 1000; expect(grants.check(token)).toBeUndefined(); // unused for 30 days
    expect(grants.count()).toBe(0);
    expect(grants.list()).toEqual([]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it('revokes one by identity or all at once, from another instance of the class (the CLI) too, and keeps at most eight', async () => {
  const home = scratch();
  try {
    const grants = new PaneGrants(home);
    const tokens = [await grants.issue(), await grants.issue()];
    const [first] = grants.list();
    expect(new PaneGrants(home).revoke(first!.id)).toBe(true); // the CLI's view of the same file
    expect(grants.check(tokens[0]!)).toBeUndefined(); // the running server sees it at once
    expect(grants.check(tokens[1]!)).toBeDefined();
    expect(grants.revoke('0123456789abcdef')).toBe(false);
    expect(new PaneGrants(home).revokeAll()).toBe(1);
    expect(grants.count()).toBe(0);
    for (let i = 0; i < 10; i++) await grants.issue();
    expect(grants.count()).toBe(8);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it('a damaged or hostile file grants nothing', async () => {
  const home = scratch();
  try {
    const grants = new PaneGrants(home);
    await grants.issue();
    const { writeFileSync } = await import('node:fs');
    for (const bad of ['not json', '{"a":1}', '[{"id":"x","hash":"y","createdAt":1,"lastUsed":1}]', '[null,1,"x"]']) {
      writeFileSync(paneGrantsPath(home), bad);
      expect(new PaneGrants(home).count()).toBe(0);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it('reads at most four well-formed grant cookies, and sets them HttpOnly, SameSite=Strict, for 30 days', () => {
  const hex = (n: number) => n.toString(16).padStart(64, '0');
  expect(paneTokensOf(`a=b; drishya_pane=${hex(1)}; drishya_pane=short; drishya_pane=${hex(2)}`)).toEqual([hex(1), hex(2)]);
  expect(paneTokensOf(Array.from({ length: 9 }, (_, i) => `drishya_pane=${hex(i)}`).join('; '))).toHaveLength(4);
  expect(paneTokensOf(`xdrishya_pane=${hex(1)}`)).toEqual([]);
  expect(paneTokensOf(undefined)).toEqual([]);
  expect(paneCookie(hex(1))).toBe(`drishya_pane=${hex(1)}; Max-Age=2592000; HttpOnly; SameSite=Strict; Path=/`);
  expect(clearPaneCookie).toMatch(/Max-Age=0/);
});

it('a grant remembers the app it was opened from, and counts per app', async () => {
  const home = scratch();
  try {
    const grants = new PaneGrants(home);
    const claude = grants.check(await grants.issue('claude-desktop'))!;
    const codex = grants.check(await grants.issue('codex-app'))!;
    const loose = grants.check(await grants.issue())!;
    expect([grants.hostOf(claude.id), grants.hostOf(codex.id), grants.hostOf(loose.id)]).toEqual(['claude-desktop', 'codex-app', undefined]);
    expect([grants.count(), grants.count('claude-desktop'), grants.count('codex-app')]).toEqual([3, 1, 1]);
    // Another process reads the same file; an unknown app name in the file is dropped, not trusted.
    expect(new PaneGrants(home).hostOf(codex.id)).toBe('codex-app');
    const file = JSON.parse(readFileSync(paneGrantsPath(home), 'utf8')) as {host?: string}[];
    file[0]!.host = 'somewhere-else';
    writeFileSync(paneGrantsPath(home), JSON.stringify(file));
    expect(new PaneGrants(home).count('claude-desktop')).toBe(0);
    expect(new PaneGrants(home).count()).toBe(3);
  } finally { rmSync(home, {recursive: true, force: true}); }
});
