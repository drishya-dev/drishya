// #598: how `drishya ps` and its watch view print the running instances. Pure text: no I/O. Titles and paths come from
// journals and folders, so anything that could drive a terminal is removed before it is printed.

import { homedir } from 'node:os';
import { sep } from 'node:path';
import type { Instance } from './instances.ts';

/** Removes escape sequences, control characters and bidirectional overrides. */
export const clean = (text: string) => text
  .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|.)?/g, '')
  .replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ');

export function shortHome(path: string, home: string = homedir()): string {
  const under = path === home || path.startsWith(home + sep);
  return clean(under ? `~${path.slice(home.length)}` : path);
}

/** Keeps the start of a title; keeps the end of a path, which is what tells two folders apart. */
export function fit(text: string, width: number, keep: 'start' | 'end' = 'start'): string {
  const chars = [...text];
  if (chars.length <= width) return text + ' '.repeat(width - chars.length);
  if (width < 1) return '';
  return keep === 'start' ? `${chars.slice(0, width - 1).join('')}…` : `…${chars.slice(chars.length - width + 1).join('')}`;
}

export function uptime(sinceMs: number, nowMs: number): string {
  const s = Math.max(0, Math.floor((nowMs - sinceMs) / 1000));
  if (!Number.isFinite(s)) return '?';
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86_400)}d ${Math.floor((s % 86_400) / 3600)}h`;
}

export function age(iso: string, nowMs: number): string {
  const s = Math.floor((nowMs - Date.parse(iso)) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86_400)} d ago`;
}

export const sessionKey = (id: string) => id.replace(/^rec_/, '').slice(0, 8);

export interface Row {
  text: string;
  /** Absent on headings and notes, which cannot be selected. */
  instance?: string;
  session?: string;
}

export interface TableOptions { width: number; now: number; home?: string }

export function tableRows(instances: Instance[], { width, now, home }: TableOptions): Row[] {
  const wide = Math.max(60, width);
  const head = `${fit('ID', 7)} ${fit('KIND', 5)} ${fit('PORT', 5)} ${fit('UPTIME', 7)} ${fit('CPU', 5)} ${fit('MEMORY', 7)} HOME`;
  const rows: Row[] = [{ text: head }];
  for (const i of instances) {
    const cost = i.state === 'running'
      ? `${fit(`${Math.round(i.cpuPercent ?? 0)}%`, 5)} ${fit(`${Math.round((i.rssBytes ?? 0) / 1024 / 1024)} MB`, 7)}`
      : fit(i.state === 'starting' ? 'starting' : 'not answering', 13);
    const lead = `${fit(i.id, 7)} ${fit(i.kind, 5)} ${fit(i.port === undefined ? '-' : String(i.port), 5)} ${fit(uptime(Date.parse(i.startedAt), now), 7)} ${cost} `;
    rows.push({ text: lead + fit(shortHome(i.home, home), Math.max(12, wide - lead.length), 'end').trimEnd(), instance: i.id });
    // Under each instance, what it is following live: id, harness, title, project, last activity.
    const projectWidth = Math.min(20, Math.max(0, ...i.sessions.map((s) => clean(s.project ?? '').length)));
    const titleWidth = Math.max(12, wide - 2 - 9 - 12 - (projectWidth ? projectWidth + 1 : 0) - 11);
    for (const s of i.sessions) {
      const project = projectWidth ? `${fit(clean(s.project ?? ''), projectWidth)} ` : '';
      rows.push({ text: `  ${fit(sessionKey(s.id), 8)} ${fit(clean(s.harness), 11)} ${fit(clean(s.title), titleWidth)} ${project}${age(s.lastActivity, now)}`.trimEnd(), instance: i.id, session: s.id });
    }
    if (i.state === 'running' && !i.sessions.length) rows.push({ text: '  following no session' });
  }
  return rows;
}

export const NOTHING = 'No Drishya is running.';
export const psText = (instances: Instance[], options: TableOptions) => (instances.length ? tableRows(instances, options).map((r) => r.text).join('\n') : NOTHING);
