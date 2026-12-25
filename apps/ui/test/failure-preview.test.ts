import { describe, expect, it } from 'vitest';
import { failurePreview } from '../src/lib/failure-preview.ts';

describe('captured failure excerpt', () => {
  it('surfaces a buried error without rewriting it or showing the entire log', () => {
    const lines = [...Array.from({ length: 40 }, (_, n) => `build step ${n}`), 'TypeError: cannot read cart.total', '  at checkout.ts:42', ...Array(12).fill('cleanup')];
    const selected = failurePreview(lines.join('\n'))!;
    expect(selected.start).toBe(40);
    expect(selected.text).toContain('TypeError: cannot read cart.total');
    expect(selected.text).toContain('checkout.ts:42');
    expect(selected.text.split('\n').length).toBeLessThanOrEqual(6);
    expect(selected.text).toBe(lines.slice(selected.start - 1, selected.end).join('\n'));
  });
  it('does not create a diagnosis when no recognizable error is exposed', () => {
    expect(failurePreview('process exited\nno further output')).toBeUndefined();
  });
  it('skips the harness\'s exit code line and shows the failing test', () => {
    const output = ['Error: Exit code 1', '', '> invoices@0.3.0 test', '> node --test', '', 'TAP version 13', 'ok 1 - adds up the lines', 'not ok 2 - never pays the customer to buy', '# expected 0, got -500', '1..2', '# tests 2', '# pass 1', '# fail 1'];
    const selected = failurePreview(output.join('\n'))!;
    expect(selected.text).toBe(output.slice(7, 12).join('\n'));
    expect(selected).toMatchObject({ start: 8, end: 12, total: 13 });
  });
  it('never opens on the exit code line, in either harness\'s wording', () => {
    for (const exit of ['Error: Exit code 2', 'Exit code: 2', 'Process exited with code 2'])
      expect(failurePreview([exit, 'src/a.ts(3,1): error TS2322: no', ...Array(9).fill('more')].join('\n'))!.text).toMatch(/^src\/a\.ts/);
    expect(failurePreview(['Error: Exit code 1', ...Array(10).fill('nothing said why')].join('\n'))).toBeUndefined();
  });
  it('does not take a passed test or a zero total for the failure', () => {
    const output = ['✓ shows an error when the card is empty', 'ok 4 - failed payments are retried', '0 errors, no failures', 'context', '\u001b[31mTypeError: bad\u001b[39m', ...Array(5).fill('more')];
    expect(failurePreview(output.join('\n'))!.start).toBe(4);
  });
  it('prefers the error over the runtime line printed before it', () => {
    const output = ['node:internal/process/promises:394', '    triggerUncaughtException(err, true);', '    ^', '', ...Array(6).fill('  context'), 'page.click: waiting', 'TimeoutError: page.click: Timeout 5000ms exceeded.', ...Array(4).fill('    at a.js:1')];
    expect(failurePreview(output.join('\n'))!.text.split('\n')[1]).toBe('TimeoutError: page.click: Timeout 5000ms exceeded.');
  });
  it('shows where a Python traceback ends, which is the error itself', () => {
    const output = ['Exit code 1', 'Traceback (most recent call last):', ...Array.from({ length: 6 }, (_, n) => [`  File "a.py", line ${n}, in f`, '    g()']).flat(), 'ValueError: bad value', 'after'];
    const selected = failurePreview(output.join('\n'))!;
    expect(selected.text).toBe(output.slice(-5).join('\n'));
  });
});
