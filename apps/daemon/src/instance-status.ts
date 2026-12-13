// #598: what a running instance says about itself to `drishya ps`: its own cost, and the sessions it is following live.
// Titles were redacted before they were stored. Nothing from a journal's body is included.

import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { App } from './app.ts';
import { VERSION } from './version.ts';

export interface FollowedSession {
  id: string;
  harness: string;
  title: string;
  project?: string;
  lastActivity: string;
}

export interface InstanceStatus {
  pid: number;
  port: number;
  version: string;
  /** Processor time used over a short sample, as a percentage of one core. */
  cpuPercent: number;
  rssBytes: number;
  sessions: FollowedSession[];
}

export async function instanceStatus(app: App, port: number, sampleMs = 150): Promise<InstanceStatus> {
  const usage = process.cpuUsage(), from = performance.now();
  await sleep(sampleMs);
  const used = process.cpuUsage(usage), elapsed = performance.now() - from;
  const sessions = app.store.listRecordings().filter((r) => app.ingest.isLive(r.id)).map((r) => {
    const root = r.repositoryRoot ?? r.workspaceRoot;
    return { id: r.id, harness: r.harness, title: r.title.slice(0, 200), ...(root ? { project: basename(root.replace(/\\/g, '/')) } : {}), lastActivity: r.lastSourceTime ?? r.updatedAt };
  });
  return { pid: process.pid, port, version: VERSION, cpuPercent: Math.round((used.user + used.system) / elapsed) / 10, rssBytes: process.memoryUsage.rss(), sessions };
}
