// #611: the daemon asks for a followed session's title and workspace after every update, on its own thread. None of those
// reads may walk the whole recording, which the planner chooses for an ordered read unless it is told the index.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Store } from '../src/index.ts';

it('reads title and workspace through the kind index, never by walking the recording', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drishya-meta-plan-'));
  const store = new Store(dir);
  const prepare = vi.spyOn(store.db, 'prepare');
  try {
    expect(store.captureMetadata('rec_none')).toEqual({ title: undefined, workspaceRoot: undefined });
    const reads = prepare.mock.calls.map(([sql]) => sql).filter((sql) => /FROM observations/.test(sql));
    expect(reads.length).toBeGreaterThanOrEqual(3);
    for (const sql of reads) {
      const plan = (store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('rec_none') as { detail: string }[]).map((row) => row.detail).join(' | ');
      expect(plan).toContain('obs_rec_kind');
    }
  } finally {
    prepare.mockRestore();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
