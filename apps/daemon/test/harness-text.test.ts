import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { cutMarker } from '@drishya/privacy';
import { readHarnessText } from '../src/harness-text.ts';
import { SECRET_CUTS } from '../../../packages/privacy/test/cut-secrets.ts';

const LIMIT = 4 * 1024 * 1024;
let dir: string, file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'drishya-harness-text-')); file = join(dir, 'output.txt'); });
afterEach(() => { if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('unsafe temporary path'); rmSync(dir, { recursive: true, force: true }); });
const read = async () => { const out = await readHarnessText(file, dir, () => true); if (!out.available) throw new Error(out.reason); return out; };
/** Whole lines, then `last`, whose character `keep` is the last one inside the 4 MiB limit. */
const overLimit = (last: string, keep: number) => {
  const room = LIMIT - keep, lines = 'a line of output\n'.repeat(Math.floor(room / 17) - 1);
  return `${lines}${'x'.repeat(room - lines.length - 1)}\n${last}\nmore output\n`;
};

it.each(SECRET_CUTS)('never shows the front half of a secret at the 4 MiB cut: $name', async ({ secret, keep, head }) => {
  writeFileSync(file, overLimit(secret.text, secret.from + keep));
  const out = await read();
  expect(out.truncated).toBe(true);
  expect(out.text.includes(head)).toBe(false);
  expect(out.text.endsWith('x\n')).toBe(true);
});

it('ends a long output at a whole line, also when the cut falls inside a character', async () => {
  writeFileSync(file, overLimit('😀 done', 2));
  const out = await read();
  expect(out.text.includes('\ufffd')).toBe(false);
  expect(out.text.length).toBe(LIMIT - 2);
});

it('says so when a long output has no line to end at', async () => {
  writeFileSync(file, 'x'.repeat(LIMIT + 5));
  expect(await read()).toEqual({ available: true, text: cutMarker(LIMIT + 5), bytes: LIMIT + 5, truncated: true, redacted: false });
});

it('shows an output within the limit unchanged, with or without a last line break', async () => {
  for (const text of ['', 'one line', 'two\nlines 😀\n', 'x'.repeat(LIMIT)]) {
    writeFileSync(file, text);
    const out = await read();
    expect(out.text === text).toBe(true);
    expect(out).toMatchObject({ truncated: false, redacted: false });
  }
});
