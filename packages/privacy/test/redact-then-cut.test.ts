import { describe, expect, it } from 'vitest';
import { cutMarker, redactText, redactThenCut, wholeLinesEnd } from '../src/index.ts';
import { CUT_SECRETS, cutAt } from './cut-secrets.ts';

describe('text shortened after its secrets are hidden', () => {
  it.each(CUT_SECRETS)('keeps no part of a $name, wherever the cut falls', (secret) => {
    const hidden = secret.text.length - secret.from;
    for (let keep = 1; keep < hidden; keep++) {
      const out = redactThenCut(cutAt(secret, keep, 300), 300);
      expect(out, `cut after ${keep}`).not.toContain(secret.text.slice(secret.from, secret.from + 4));
      expect(out).toContain('word word');
      // The marker that says something was hidden is whole or absent, never half.
      expect(out.replace(/\[REDACTED:[a-z-]+\]/g, '')).not.toContain('[');
      expect(out.length).toBeLessThan(300 + 40);
    }
  });

  it('leaves ordinary text exactly as a plain cut would', () => {
    for (const text of ['', 'Short', 'x'.repeat(160), 'x'.repeat(161), 'word '.repeat(9_000), 'a [link] and [REDACTED: no', '日本語のテキスト。\n'.repeat(4_000)]) {
      expect(redactThenCut(text, 160)).toBe(text.slice(0, 160));
    }
  });

  it('counts UTF-16 units like slice, also in the middle of a character', () => {
    const text = 'x'.repeat(159) + '😀 tail';
    expect(redactThenCut(text, 160)).toBe(text.slice(0, 160));
  });

  it('redacts text within the limit without cutting it', () => {
    const text = `use ${CUT_SECRETS[3]!.text}`;
    expect(redactThenCut(text, text.length)).toBe(redactText(text).text);
  });

  it('keeps a marker that crosses the limit whole, and gives the same text when run again', () => {
    const out = redactThenCut(cutAt(CUT_SECRETS[0]!, 6, 300), 300);
    expect(out.endsWith('Bearer [REDACTED:bearer]')).toBe(true);
    expect(redactThenCut(out, 300)).toBe(out);
  });

  it('looks only a bounded way past the limit, and drops the word that look may have cut', () => {
    // An unbroken value longer than the look-ahead: its closing quote is never seen, so no rule can know it.
    const value = 'Zq7Rk2Lm9Xw4'.repeat(5_000);
    expect(redactThenCut(`Set this first: API_KEY="${value}" please`, 100)).toBe('Set this first: ');
    expect(redactThenCut(value, 100)).toBe('');
  });

  it('stays cheap on very long text', () => {
    const huge = 'the token count in api_key handling = wrong; '.repeat(200_000);
    const began = performance.now();
    for (let i = 0; i < 20; i++) redactThenCut(huge, 160);
    expect(performance.now() - began).toBeLessThan(1_000);
  });
});

it('ends cut bytes at their last whole line', () => {
  expect(wholeLinesEnd(Buffer.from('one\ntwo\nthr'))).toBe(8);
  expect(wholeLinesEnd(Buffer.from('10%\r20'))).toBe(4);
  expect(wholeLinesEnd(Buffer.from('no break'))).toBe(0);
  expect(redactText(cutMarker(5)).text).toBe(cutMarker(5));
});
