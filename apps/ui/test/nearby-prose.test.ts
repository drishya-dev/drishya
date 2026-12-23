import { describe, expect, it } from 'vitest';
import type { Artifact, Prose } from '@drishya/contracts';
import type { ScenePassage } from '@drishya/scene';
import { nearbyProse } from '../src/lib/nearby-prose.ts';
import { ArtifactCache } from '../src/lib/artifact-cache.ts';

const count = 60;
const passages = Array.from({ length: count }, (_, i) => ({ id: `p${i}`, prose: [{ id: `m${i}` }], ops: [], unloaded: i < 10 })) as unknown as ScenePassage[];
const prose = (long: (i: number) => boolean) => new Map(passages.map((_, i) => [`m${i}`, { id: `m${i}`, ...(long(i) ? { truncated: true } : {}) } as unknown as Prose]));
const artifacts = (bytes: (i: number) => number = () => 9_000) => new Map(passages.map((_, i) => [`art_m${i}_prose`, { id: `art_m${i}_prose`, blob: `b${i}`, bytes: bytes(i) } as unknown as Artifact]));
const ids = (found: { id: string }[]) => found.map(({ id }) => Number(id.match(/\d+/)![0]));

describe('messages read ahead of the reader', () => {
  it('takes the nearest first, earlier before later, and only a few', () => {
    expect(ids(nearbyProse(passages, 30, 32, prose(() => true), artifacts()))).toEqual([29, 33, 28, 34, 27, 35]);
  });
  it('skips short, very large, mounted and not loaded messages', () => {
    expect(ids(nearbyProse(passages, 12, 14, prose((i) => i !== 11), artifacts((i) => i === 15 ? 5_000_000 : 9_000)))).toEqual([10, 16, 17, 18, 19, 20]);
    expect(nearbyProse(passages, 30, 32, prose(() => false), artifacts())).toEqual([]);
  });
  it('a message already here is in the first drawing, and a failed one is asked for again', async () => {
    const cache = new ArtifactCache(), slice = { text: 'whole', available: true } as never;
    await expect(cache.get('a', 'reader', () => Promise.reject(new Error('away')))).rejects.toThrow('away');
    expect(cache.settled('a')).toBeUndefined();
    const read = cache.get('a', 'reader', () => Promise.resolve(slice));
    expect(cache.settled('a')).toBeUndefined();
    await read;
    expect(cache.settled('a')).toBe(slice);
  });
});
