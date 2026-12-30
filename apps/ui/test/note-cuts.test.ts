import { describe, expect, it } from 'vitest';
import { SECRET_CUTS, cutAt } from '../../../packages/privacy/test/cut-secrets.ts';
import { readReviewMarks, updateReviewMark } from '../src/lib/git-review-marks.ts';
import { readQuestions } from '../src/lib/review-questions.ts';
import { readMoments } from '../src/lib/saved-moments.ts';
import { readNotes } from '../src/lib/step-notes.ts';

// A reader's notes are redacted before they are saved in the browser. Each store also has a length limit.
const stores: { name: string; limit: number; note: (text: string) => string }[] = [
  { name: 'step note', limit: 3000, note: (note) => readNotes(JSON.stringify([{ operationId: 'op', sequence: 1, title: 'Read', note }]))[0]!.note },
  { name: 'saved moment', limit: 1000, note: (note) => readMoments(JSON.stringify([{ operationId: 'op', sequence: 1, title: 'Read', note }]))[0]!.note },
  { name: 'review question', limit: 2000, note: (question) => readQuestions(JSON.stringify([{ id: 'q', operationId: 'op', sequence: 1, title: 'Read', question }]))[0]!.question },
  { name: 'review mark', limit: 2000, note: (note) => updateReviewMark(undefined, 'print', { note }).note },
  { name: 'stored review mark', limit: 2000, note: (note) => readReviewMarks(JSON.stringify({ 'a.ts': { fingerprint: 'print', note } }))['a.ts']!.note },
  { name: 'earlier review mark', limit: 2000, note: (note) => readReviewMarks(JSON.stringify({ 'a.ts': { fingerprint: 'print', note: '', previous: { fingerprint: 'old', note } } }))['a.ts']!.previous!.note },
];

describe.each(stores)('a $name longer than its limit', ({ limit, note }) => {
  it.each(SECRET_CUTS)('keeps no front half of a secret: $name', ({ secret, keep, head }) => {
    const kept = note(cutAt(secret, keep, limit));
    expect(kept).not.toContain(head);
    expect(note(kept)).toBe(kept);
  });
  it('is otherwise cut where it always was', () => {
    const text = 'Check the 😀 rounding here. '.repeat(200);
    expect(note(text)).toBe(text.slice(0, limit));
    expect(note('Short note')).toBe('Short note');
  });
});
