import { expect, it } from 'vitest';
import { newestRecording } from '../src/lib/embed.ts';

it('the bare embed address goes to the session the agent wrote to last, and to nothing when there are none', () => {
  expect(newestRecording([])).toBeUndefined();
  const a = { id: 'rec_a', updatedAt: '2026-12-01T10:00:00.000Z', lastSourceTime: '2026-12-09T09:00:00.000Z' };
  const b = { id: 'rec_b', updatedAt: '2026-12-09T12:00:00.000Z' }; // imported later, but the agent's last write was earlier than a's
  const c = { id: 'rec_c', updatedAt: '2026-12-02T10:00:00.000Z', lastSourceTime: '2026-12-09T11:00:00.000Z' };
  expect(newestRecording([a, c])?.id).toBe('rec_c');
  expect(newestRecording([c, a])?.id).toBe('rec_c');
  expect(newestRecording([a, b])?.id).toBe('rec_b'); // no source time: its own update time counts
  expect(newestRecording([{ id: 'rec_x', updatedAt: 'not a date' }])?.id).toBe('rec_x');
});
