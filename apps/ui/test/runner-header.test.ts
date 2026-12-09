import { describe, expect, it } from 'vitest';
import { splitRunnerHeader } from '../src/lib/runner-header.ts';

describe('Antigravity runner header', () => {
  it('splits the created/completed pair from the result', () => {
    const header = splitRunnerHeader('Created At: 2026-11-13T10:00:00Z\nCompleted At: 2026-11-13T10:00:02Z\n\n# Result\n\nbody');
    expect(header).toMatchObject({ created: '2026-11-13T10:00:00Z', completed: '2026-11-13T10:00:02Z', body: '# Result\n\nbody' });
    expect(header!.lines).toHaveLength(2);
  });
  it('drops a pair repeated back to back and keeps the first values', () => {
    const header = splitRunnerHeader('Created At: A\nCompleted At: B\n\nCreated At: C\nCompleted At: D\nAvailable text');
    expect(header).toMatchObject({ created: 'A', completed: 'B', body: 'Available text' });
    expect(header!.lines).toHaveLength(4);
  });
  it('tolerates CRLF and leaves text without a leading header alone', () => {
    expect(splitRunnerHeader('Created At: A\r\nCompleted At: B\r\nbody')).toMatchObject({ body: 'body' });
    expect(splitRunnerHeader('body\nCreated At: A')).toBeUndefined();
    expect(splitRunnerHeader('Created At:\nbody')).toBeUndefined();
    expect(splitRunnerHeader('')).toBeUndefined();
  });
  it('does not take later lines that merely resemble the header', () => {
    expect(splitRunnerHeader('Created At: A\nbody\nCompleted At: B')).toMatchObject({ body: 'body\nCompleted At: B' });
  });
});
