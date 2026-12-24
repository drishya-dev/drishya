import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {closeSync, fstatSync, openSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {privateDirectory} from './embed-private.ts';
import {isPaneHost, type PaneHost} from './embed-host.ts';
import {replaceFile} from './replace-file.ts';

/**
 * EMBED remembered panes. A pane that redeemed a one-use launch code also gets `drishya_pane`: 32 random bytes in an HttpOnly,
 * SameSite=Strict cookie, so a saved Browser-pane tab at the same address signs in again after a restart without a new link.
 *
 * What is stored is only the SHA-256 of the cookie, in the owner-only folder next to the claim files; the cookie itself is
 * never written anywhere on this side. The grant authenticates read-only embed requests and nothing else (server.ts keeps the
 * list of routes it may call). It lasts 30 days from its last use and can be listed and revoked.
 */
export const PANE_COOKIE = 'drishya_pane';
export const PANE_TOKEN = /^[a-f0-9]{64}$/;
export const PANE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Re-stamping a grant (and the cookie) on every request would rewrite the file constantly. */
const RENEW_MS = 60_000;
const MAX_GRANTS = 8;

/** `host`: the app whose launcher issued the link this pane was opened with. A grant from before this field has none. */
interface Stored {id: string; hash: string; createdAt: number; lastUsed: number; host?: PaneHost}
export interface PaneGrantInfo {id: string; createdAt: number; lastUsed: number}

export const paneGrantsPath = (home: string): string => join(home, 'embed-discovery', 'pane-grants-v1.json');
const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex');

export class PaneGrants {
  private cache: {key: string; list: Stored[]} | undefined;
  private readonly home: string;
  private readonly now: () => number;
  constructor(home: string, now: () => number = Date.now) { this.home = home; this.now = now; }

  private read(): Stored[] {
    const path = paneGrantsPath(this.home);
    // One open file for both the cache key and the content, so they always describe the same version.
    let file: number;
    try {file = openSync(path, 'r');} catch {this.cache = undefined; return [];}
    let key = '';
    let list: Stored[] = [];
    try {
      const info = fstatSync(file);
      key = `${info.mtimeMs}:${info.size}`;
      if (this.cache?.key === key) return this.cache.list;
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (Array.isArray(raw)) list = raw.filter((r): r is Stored => !!r && typeof r === 'object'
        && /^[a-f0-9]{16}$/.test((r as Stored).id) && /^[a-f0-9]{64}$/.test((r as Stored).hash)
        && Number.isFinite((r as Stored).createdAt) && Number.isFinite((r as Stored).lastUsed))
        .map(r => (r.host !== undefined && !isPaneHost(r.host) ? (({host: _host, ...rest}) => rest)(r) : r)).slice(0, MAX_GRANTS);
    } catch { list = []; } finally {closeSync(file);}
    this.cache = {key, list};
    return list;
  }
  private write(list: Stored[]): void {
    const path = paneGrantsPath(this.home);
    const temporary = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(list), {mode: 0o600});
      replaceFile(temporary, path);
    } catch (error) {
      rmSync(temporary, {force: true});
      throw error;
    }
    this.cache = undefined;
  }
  private live(grant: Stored): boolean {return this.now() - grant.lastUsed <= PANE_TTL_MS;}

  /** A new grant. Returns the cookie value, which is not kept: only its hash is. */
  async issue(host?: PaneHost): Promise<string> {
    await privateDirectory(this.home); // owner-only on every platform before anything is written there
    const token = randomBytes(32).toString('hex');
    const t = this.now();
    const list = this.read().filter(g => this.live(g));
    while (list.length >= MAX_GRANTS) list.splice(list.indexOf([...list].sort((a, b) => a.lastUsed - b.lastUsed)[0]!), 1);
    list.push({id: randomBytes(8).toString('hex'), hash: hashOf(token), createdAt: t, lastUsed: t, ...(host ? {host} : {})});
    this.write(list);
    return token;
  }
  /** The grant this cookie value belongs to, if it is still good. `renewed` says the cookie's lifetime should be extended. */
  check(token: string): {id: string; renewed: boolean} | undefined {
    if (!PANE_TOKEN.test(token)) return undefined;
    const want = Buffer.from(hashOf(token), 'hex');
    const list = this.read();
    const found = list.find(g => timingSafeEqual(Buffer.from(g.hash, 'hex'), want));
    if (!found || !this.live(found)) return undefined;
    const t = this.now();
    if (t - found.lastUsed < RENEW_MS) return {id: found.id, renewed: false};
    try {this.write(list.map(g => g.id === found.id ? {...g, lastUsed: t} : g));} catch { return {id: found.id, renewed: false}; }
    return {id: found.id, renewed: true};
  }
  has(id: string): boolean {return this.read().some(g => g.id === id && this.live(g));}
  /** Live grants; with `host`, only those opened from that app. */
  count(host?: PaneHost): number {return this.read().filter(g => this.live(g) && (host === undefined || g.host === host)).length;}
  /** The app this grant's pane belongs to, if it was opened from one. */
  hostOf(id: string): PaneHost | undefined {return this.read().find(g => g.id === id && this.live(g))?.host;}
  list(): PaneGrantInfo[] {return this.read().filter(g => this.live(g)).map(({id, createdAt, lastUsed}) => ({id, createdAt, lastUsed}));}
  revoke(id: string): boolean {
    const list = this.read();
    if (!list.some(g => g.id === id)) return false;
    this.write(list.filter(g => g.id !== id));
    return true;
  }
  revokeAll(): number {
    const list = this.read();
    if (list.length) this.write([]);
    return list.length;
  }
}

/** Every `drishya_pane` value the request carries (at most 4: a cookie flood from another port costs nothing). */
export function paneTokensOf(cookieHeader: string | undefined): string[] {
  const found: string[] = [];
  for (const m of (cookieHeader ?? '').matchAll(/(?:^|;\s*)drishya_pane=([a-f0-9]{64})(?=;|$)/g)) if (found.length < 4) found.push(m[1]!);
  return found;
}
export const paneCookie = (token: string): string => `${PANE_COOKIE}=${token}; Max-Age=${Math.floor(PANE_TTL_MS / 1000)}; HttpOnly; SameSite=Strict; Path=/`;
export const clearPaneCookie = `${PANE_COOKIE}=; Max-Age=0; HttpOnly; SameSite=Strict; Path=/`;
