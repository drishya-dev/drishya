import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Store } from '@drishya/store';
import { createAntigravityAdapter } from '../../adapter-antigravity/src/index.ts';
import { SECRET_CUTS, cutAt } from '../../privacy/test/cut-secrets.ts';
import { Ingestor } from '../src/index.ts';

let dir: string, journal: string, store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'drishya-adapter-error-'));
  journal = join(dir, 'brain', 'parent', '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(join(journal, '..'), { recursive: true });
  store = new Store(join(dir, 'store'));
});
afterEach(() => { store.close(); if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('unsafe temporary path'); rmSync(dir, { recursive: true, force: true }); });

it('stores an adapter error without the front half of a secret', async () => {
  // One failing record per case; the error quotes 120 characters, with the cut inside the secret.
  writeFileSync(journal, SECRET_CUTS.map((_, step_index) => JSON.stringify({ step_index, type: 'GENERIC', status: 'DONE' })).join('\n') + '\n');
  const adapter = createAntigravityAdapter([dir]);
  let next = 0;
  adapter.createParser = () => ({ prime: () => {}, parse: () => { const { secret, keep } = SECRET_CUTS[next++]!; throw new Error(cutAt(secret, keep, 120)); } });
  const ingest = new Ingestor(store, [adapter]);
  try {
    const { recordingId } = await ingest.importSource('antigravity', journal);
    const gaps = store.observationsOfKinds(recordingId, ['capture.gap']).map((o) => JSON.stringify(o.payload));
    expect(gaps).toHaveLength(SECRET_CUTS.length);
    const kept = SECRET_CUTS.filter(({ head }, i) => gaps[i]!.includes(head)).map(({ name }) => name);
    expect(kept).toEqual([]);
    expect(gaps.every((gap) => gap.includes('adapter error: word word'))).toBe(true);
  } finally { await ingest.close(); }
});
