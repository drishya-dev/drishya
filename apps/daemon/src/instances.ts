// #598: every Drishya running for this person, each asked what it is doing. An entry whose process has exited, or whose PID
// now belongs to something else, is removed; one that does not answer is shown as such and never assumed gone.

import { resolve } from 'node:path';
import { isPidAlive, readServeLock } from './serve-lock.ts';
import { readRegistry, removeEntry, type InstanceEntry } from './registry.ts';
import { askInstance } from './instance-client.ts';
import { ownsEntry, ownsRecord, processFacts, type ProcessFacts, type Target } from './stop.ts';
import type { FollowedSession, InstanceStatus } from './instance-status.ts';

export interface Instance extends Omit<InstanceEntry, 'startedMs'> {
  /** Absent for an instance that never listed itself (a Drishya from before the registry), known from its folder's record. */
  startedMs?: number;
  state: 'running' | 'starting' | 'not-answering';
  cpuPercent?: number;
  rssBytes?: number;
  sessions: FollowedSession[];
}

export interface ListDeps {
  alive: (pid: number) => boolean;
  facts: (pid: number) => Promise<ProcessFacts | undefined>;
  status: (home: string, port: number) => Promise<InstanceStatus | undefined>;
}

const defaults: ListDeps = {
  alive: (pid) => isPidAlive(pid),
  facts: (pid) => processFacts(pid),
  status: async (home, port) => {
    const reply = await askInstance(home, port, '/v1/control/status');
    const body = reply?.body as Partial<InstanceStatus> | undefined;
    return reply?.status === 200 && body && typeof body.pid === 'number' && Array.isArray(body.sessions) ? body as InstanceStatus : undefined;
  },
};

/** The instance `home`'s own record names, when it did not list itself. */
function unlisted(home: string, entries: InstanceEntry[], alive: (pid: number) => boolean): (InstanceEntry & { startedMs: number }) | undefined {
  const record = readServeLock(home, alive);
  if (!record?.alive || entries.some((e) => e.pid === record.info.pid)) return undefined;
  const { pid, port, startedAt } = record.info;
  return { id: `p${pid}`, pid, startedMs: Number.NaN, home: resolve(home), ...(port === undefined ? {} : { port }), kind: 'serve', version: '', startedAt };
}

export async function listInstances(home: string, overrides: Partial<ListDeps> = {}): Promise<Instance[]> {
  const deps = { ...defaults, ...overrides };
  const entries: InstanceEntry[] = readRegistry();
  const extra = unlisted(home, entries, deps.alive);
  const all = await Promise.all((extra ? [...entries, extra] : entries).map(async (entry): Promise<Instance | undefined> => {
    if (!deps.alive(entry.pid)) { removeEntry(entry.pid); return undefined; }
    const known = Number.isFinite(entry.startedMs);
    const { startedMs, ...rest } = entry;
    const base = { ...rest, ...(known ? { startedMs } : {}), sessions: [] as FollowedSession[] };
    const status = entry.port === undefined ? undefined : await deps.status(entry.home, entry.port);
    if (status && status.pid === entry.pid) return { ...base, state: 'running', cpuPercent: status.cpuPercent, rssBytes: status.rssBytes, sessions: status.sessions, version: status.version };
    const facts = await deps.facts(entry.pid);
    const owner = known ? ownsEntry(startedMs, facts) : ownsRecord(entry.startedAt, facts);
    if (owner === 'recycled') { removeEntry(entry.pid); return undefined; }
    // An unlisted record that cannot be shown to be Drishya's is not reported as one.
    if (!known && owner !== 'owned') return undefined;
    return { ...base, state: entry.port === undefined ? 'starting' : 'not-answering' };
  }));
  return all.filter((i): i is Instance => !!i).sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.pid - b.pid);
}

export function targetOf(instance: Instance): Target {
  return { home: instance.home, pid: instance.pid, ...(instance.port === undefined ? {} : { port: instance.port }), kind: instance.kind,
    owns: (facts) => (instance.startedMs === undefined ? ownsRecord(instance.startedAt, facts) : ownsEntry(instance.startedMs, facts)) };
}

export const samePath = (a: string, b: string, platform: string = process.platform) =>
  platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

/** What a person typed after `drishya stop`: an id from `drishya ps`, a port, or a data folder. */
export function matchInstances(instances: Instance[], target: string): Instance[] {
  const byId = instances.filter((i) => i.id === target.toLowerCase());
  if (byId.length) return byId;
  if (/^\d{1,5}$/.test(target)) return instances.filter((i) => i.port === Number(target));
  return instances.filter((i) => samePath(i.home, target));
}

/** A session by its recording id, or a leading part of it, with or without `rec_`. */
export function matchSessions(instances: Instance[], wanted: string): { instance: Instance; session: FollowedSession }[] {
  const needle = wanted.toLowerCase().replace(/^rec_/, '');
  if (needle.length < 4) return [];
  return instances.flatMap((instance) => instance.sessions.filter((s) => s.id.toLowerCase().replace(/^rec_/, '').startsWith(needle)).map((session) => ({ instance, session })));
}

/** Stops following one session in one instance, as the app's own control does. */
export async function unfollow(instance: Instance, sessionId: string): Promise<boolean> {
  if (instance.port === undefined) return false;
  const reply = await askInstance(instance.home, instance.port, '/v1/control/unfollow', { recordingId: sessionId }, 30_000);
  return reply?.status === 200;
}
