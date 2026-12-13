import { useEffect, useRef, useState } from 'react';
import { HttpError, workspaceApi } from '../api.ts';
import type { FolderListing } from './folder-explorer.ts';

/** The first page shows at once; the rest of a large folder follows in bigger pages while the person already reads. */
const FIRST_PAGE = 1_000, NEXT_PAGE = 5_000;
/** A refresh re-lists open folders up to this size; a larger one keeps its listing until it is opened again. */
const REFRESH_LIMIT = 20_000;

const parentOf = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const groupKey = (path: string) => path.includes('\u0000');

/**
 * FILES (#602): the listings of the folders a person has open, loaded as they open them. A folder loads only once its parent
 * lists it as a folder, so a remembered open path that no longer exists costs nothing. `refresh` re-lists what is open (a live
 * agent creates files) without clearing it first, so nothing flickers.
 */
export function useFolderListings(id: string | undefined, enabled: boolean, opened: ReadonlySet<string>, refresh: number) {
  const [listings, setListings] = useState<ReadonlyMap<string, FolderListing>>(() => new Map());
  const store = useRef({ generation: 0, map: new Map<string, FolderListing>(), inflight: new Set<string>() });
  const commit = () => setListings(new Map(store.current.map));

  useEffect(() => {
    const s = store.current;
    s.generation++; s.map = new Map(); s.inflight = new Set();
    setListings(new Map());
  }, [id, enabled]);

  const load = async (path: string, replace: boolean) => {
    const s = store.current, generation = s.generation;
    if (!id || s.inflight.has(path)) return;
    s.inflight.add(path);
    try {
      if (!replace) { s.map.set(path, { state: 'loading', entries: [], total: 0 }); commit(); }
      let entries: FolderListing['entries'] = [];
      for (let start = 0; ;) {
        const page = await workspaceApi.folder(id, path, start, start ? NEXT_PAGE : FIRST_PAGE);
        if (generation !== s.generation) return;
        entries = start ? entries.concat(page.entries) : page.entries;
        const done = !page.hasMore || !page.entries.length;
        // A first load shows each page as it lands; a refresh swaps the whole listing in once.
        if (!replace || done) { s.map.set(path, { state: done ? 'ready' : 'loading', entries, total: page.total, ignored: page.ignored, truncated: page.truncated }); commit(); }
        if (done) break;
        start += page.entries.length;
      }
    } catch (error) {
      if (generation !== s.generation) return;
      const status = error instanceof HttpError ? error.status : 0;
      // A refresh that fails for a passing reason keeps what is shown; a folder that is gone says so.
      if (replace && status !== 404 && status !== 403) return;
      s.map.set(path, { state: status === 404 ? 'missing' : status === 403 ? 'refused' : 'error', entries: [], total: 0, error: (error as Error).message });
      commit();
    } finally {
      if (generation === s.generation) s.inflight.delete(path);
    }
  };

  useEffect(() => {
    if (!enabled || !id) return;
    const s = store.current;
    if (!s.map.has('')) { void load('', false); return; }
    for (const path of opened) {
      if (!path || groupKey(path) || s.map.has(path)) continue;
      const parent = s.map.get(parentOf(path));
      if (parent?.entries.some(entry => entry.name === nameOf(path) && entry.kind === 'folder' && !entry.protected)) void load(path, false);
    }
  }, [enabled, id, opened, listings]);

  const openedRef = useRef(opened); openedRef.current = opened;
  useEffect(() => {
    if (!enabled || !id || !refresh) return;
    const timer = setTimeout(() => {
      const s = store.current, open = openedRef.current;
      // Closed folders reload when opened again; open ones are listed afresh, one at a time.
      for (const path of [...s.map.keys()]) if (path && !open.has(path) && !s.inflight.has(path)) s.map.delete(path);
      commit();
      void (async () => {
        const generation = s.generation;
        for (const [path, listing] of [...s.map]) {
          if (generation !== s.generation) return;
          if (listing.state !== 'loading' && listing.total <= REFRESH_LIMIT) await load(path, true);
        }
      })();
    }, 900);
    return () => clearTimeout(timer);
  }, [refresh, enabled, id]);

  return listings;
}

/** Which of the session's paths exist in the folder now: the Not on disk group is decided by the disk, not guessed. */
export function usePresentPaths(id: string | undefined, enabled: boolean, paths: readonly string[], refresh: number): ReadonlyMap<string, boolean> {
  const [present, setPresent] = useState<{ id?: string; map: ReadonlyMap<string, boolean> }>({ map: new Map() });
  const key = enabled && id ? JSON.stringify(paths) : '';
  useEffect(() => {
    if (!key || !id) { setPresent({ map: new Map() }); return; }
    let active = true;
    const list = JSON.parse(key) as string[];
    const timer = setTimeout(() => {
      void (async () => {
        const map = new Map<string, boolean>();
        for (let i = 0; i < list.length; i += 5_000) {
          const batch = list.slice(i, i + 5_000);
          const reply = await workspaceApi.presentPaths(id, batch);
          batch.forEach((path, index) => map.set(path, reply.present[index] === true));
        }
        if (active) setPresent({ id, map });
      })().catch(() => {});
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [key, id, refresh]);
  return present.id === id ? present.map : new Map();
}

export interface FindState { query: string; paths: string[]; partial: boolean; limited: boolean; pending: boolean; error?: string }

/** Find by path across the folder, not just what is open. */
export function useFolderFind(id: string | undefined, enabled: boolean, query: string): FindState {
  const q = query.trim();
  const [state, setState] = useState<FindState>({ query: '', paths: [], partial: false, limited: false, pending: false });
  useEffect(() => {
    if (!enabled || !id || !q) { setState({ query: q, paths: [], partial: false, limited: false, pending: false }); return; }
    let active = true;
    setState(previous => ({ ...previous, query: q, pending: true }));
    const timer = setTimeout(() => {
      void workspaceApi.findFiles(id, q).then(
        reply => { if (active) setState({ query: q, paths: reply.paths.map(item => item.path), partial: reply.partial, limited: reply.limited, pending: false }); },
        error => { if (active) setState({ query: q, paths: [], partial: false, limited: false, pending: false, error: (error as Error).message }); },
      );
    }, 160);
    return () => { active = false; clearTimeout(timer); };
  }, [enabled, id, q]);
  return state;
}
