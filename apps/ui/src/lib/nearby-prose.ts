import { useEffect, useRef } from 'react';
import type { Artifact, Prose } from '@drishya/contracts';
import type { ScenePassage } from '@drishya/scene';
import type { DataSource } from '../api.ts';
import { useApp } from '../state.ts';
import { materialCache } from './artifact-cache.ts';
import { readFullProse } from './full-prose.ts';

const sources = new WeakMap<DataSource, number>();
let nextSource = 0;
/** Where a complete message is kept. `version` is its content, or the session's revision when the record has no content id. */
export function fullProseKey(source: DataSource, recording: string, id: string, version: string | undefined): string {
  if (!sources.has(source)) sources.set(source, ++nextSource);
  return `full-prose/${sources.get(source)}/${recording}/${id}/${version}`;
}

/** Messages read ahead each time the reader stops, and the largest one worth it. */
const AHEAD = 6, LARGEST = 1024 * 1024;

/** The shortened messages of loaded passages outside the mounted range, nearest first, earlier before later at one distance. */
export function nearbyProse(passages: readonly ScenePassage[], first: number, last: number, prose: ReadonlyMap<string, Prose>, artifacts: ReadonlyMap<string, Artifact>): { id: string; blob: string }[] {
  const found: { id: string; blob: string }[] = [];
  const take = (index: number) => {
    const passage = passages[index];
    if (!passage || passage.unloaded) return;
    for (const { id } of passage.prose) {
      if (!prose.get(id)?.truncated) continue;
      const artifact = artifacts.get(`art_${id}_prose`);
      if (artifact?.blob && !((artifact.bytes ?? 0) > LARGEST)) found.push({ id: artifact.id, blob: artifact.blob });
    }
  };
  // No further than one page of history either way.
  for (let away = 1; away <= 32 && found.length < AHEAD; away++) { take(first - away); take(last + away); }
  return found.slice(0, AHEAD);
}

/**
 * Reads long messages before the reader reaches them. A message first appears shortened and grows when its whole text
 * arrives; for a reader who scrolls back into its end, that growth pushes the page away under them. It runs one request at
 * a time, once scrolling has paused, never in a hidden tab, and stops when the reader moves on.
 */
export function useNearbyProse(passages: readonly ScenePassage[], first: number, last: number, prose: ReadonlyMap<string, Prose>, artifacts: ReadonlyMap<string, Artifact>) {
  const source = useApp((s) => s.source), recording = useApp((s) => s.recordingId), lowResource = useApp((s) => s.lowResource);
  const latest = useRef({ passages, prose, artifacts });
  latest.current = { passages, prose, artifacts };
  const loaded = useApp((s) => s.projection);
  useEffect(() => {
    if (!source?.artifactChunk || !recording || lowResource || first < 0) return;
    let active = true;
    const timer = setTimeout(async () => {
      const now = latest.current;
      for (const { id, blob } of nearbyProse(now.passages, first, last, now.prose, now.artifacts)) {
        if (!active || document.hidden) return;
        // A failure stays quiet here: the message itself asks again, and says so, when it is on screen.
        try { await materialCache.get(fullProseKey(source, recording, id, blob), 'reader', () => readFullProse(source, recording, id)); } catch { return; }
      }
    }, 120);
    return () => { active = false; clearTimeout(timer); };
  }, [source, recording, lowResource, first, last, loaded]);
}
