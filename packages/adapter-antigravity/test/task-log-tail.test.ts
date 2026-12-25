// 0.2.1 task-log cap: a background task log larger than 256 KiB shows its newest 256 KiB, so output written after
// the first 256 KiB keeps appearing, and every read stays one bounded read. Synthetic logs only.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { RawObservation } from '@drishya/capture-core';
import { sanitize } from '@drishya/privacy';
import { createParser } from '../src/index.ts';
import { liveParser } from '../src/live.ts';
import { HELD_MARKER, OUTPUT_LIMIT, cutMarker, omittedMarker, readOutput } from '../src/tasks.ts';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unsafe scratch cleanup');
    await rm(root, { recursive: true, force: true });
  }
});

async function scratch() {
  const root = await mkdtemp(join(tmpdir(), 'ag-task-tail-')); roots.push(root);
  const tasks = join(root, 'brain', 'one', '.system_generated', 'tasks');
  await mkdir(tasks, { recursive: true });
  return { root, log: join(tasks, 'task-1.log') };
}
/** `count` numbered lines of exactly `width` bytes each, newline included. */
const lines = (from: number, count: number, width = 64) => Array.from({ length: count }, (_, i) => `line ${String(from + i).padStart(8, '0')} `.padEnd(width - 1, '.') + '\n').join('');
const tail = (root: string, log: string, limit?: number) => readOutput(root, 'one', log, limit, { tail: true });
const shown = (text: string) => Buffer.byteLength(text.slice(text.indexOf('\n') + 1));
/** Exactly `length` bytes of plain filler lines, ending in a line break. */
const filler = (length: number) => lines(0, Math.floor(length / 64)) + (length % 64 ? 't'.repeat(length % 64 - 1) + '\n' : '');
/** What would be stored and shown: the read text through the real redaction path. */
const redacted = (text: string) => sanitize(text).value;

describe('Antigravity task-log reads past the cap', () => {
  it('reads a small log whole, with no marker', async () => {
    const { root, log } = await scratch();
    await writeFile(log, 'first\nsecond\n');
    expect(await tail(root, log)).toMatchObject({ available: true, text: 'first\nsecond\n', bytes: 13, truncated: false });
    expect(await tail(root, log)).not.toHaveProperty('omittedBytes');
  });

  it('reads a log of exactly the limit whole', async () => {
    const { root, log } = await scratch();
    const body = lines(0, OUTPUT_LIMIT / 64);
    expect(Buffer.byteLength(body)).toBe(OUTPUT_LIMIT);
    await writeFile(log, body);
    const result = await tail(root, log);
    expect(result).toMatchObject({ available: true, bytes: OUTPUT_LIMIT, truncated: false });
    expect(result.available && result.text === body).toBe(true);
  });

  it('one byte past the limit shows the newest whole lines behind a marker, within the limit', async () => {
    const { root, log } = await scratch();
    const body = 'x' + lines(0, OUTPUT_LIMIT / 64);
    await writeFile(log, body);
    const result = await tail(root, log);
    if (!result.available) throw new Error('unavailable');
    // The byte before the window is the 'x', so the first, partial line is dropped and line 1 is the first shown.
    expect(result.omittedBytes).toBe(1 + 64);
    expect(result.text).toBe(omittedMarker(65, OUTPUT_LIMIT + 1) + body.slice(65));
    expect(result).toMatchObject({ truncated: true, bytes: OUTPUT_LIMIT + 1 });
    expect(shown(result.text)).toBeLessThanOrEqual(OUTPUT_LIMIT);
  });

  it('keeps the first shown line when the window already starts at a whole line', async () => {
    const { root, log } = await scratch();
    const body = lines(0, OUTPUT_LIMIT / 64 + 3);
    await writeFile(log, body);
    const result = await tail(root, log);
    if (!result.available) throw new Error('unavailable');
    expect(result.omittedBytes).toBe(3 * 64);
    expect(result.text.split('\n')[1]).toBe(lines(3, 1).trimEnd());
    expect(shown(result.text)).toBe(OUTPUT_LIMIT);
  });

  it('starts after the first line break even when it is more than 16 KiB into the newest part', async () => {
    const { root, log } = await scratch();
    // The cut falls 100 bytes into a long line that ends 100 KiB later.
    const rest = 'word '.repeat(20 * 1024) + '\n', kept = filler(OUTPUT_LIMIT - rest.length);
    await writeFile(log, 'first\n' + 'p'.repeat(100) + rest + kept);
    const result = await tail(root, log);
    if (!result.available) throw new Error('unavailable');
    const omitted = 6 + 100 + rest.length;
    expect(result.omittedBytes).toBe(omitted);
    expect(result.text).toBe(omittedMarker(omitted, 106 + OUTPUT_LIMIT) + kept);
  });

  it('leaves the newest part out when it has no line break, and the note says nothing follows', async () => {
    const { root, log } = await scratch();
    const total = 5 * 60_000;
    await writeFile(log, 'word '.repeat(60_000));
    const result = await tail(root, log);
    if (!result.available) throw new Error('unavailable');
    expect(result).toMatchObject({ bytes: total, omittedBytes: total, truncated: true });
    expect(result.text).toBe(`[Output not shown: all ${total} bytes. The newest part has no safe place to start.]\n`);
  });

  it('starts at a whole line in a log with CRLF line ends, wherever the cut falls', async () => {
    const { root, log } = await scratch();
    const line = (i: number) => `line ${String(i).padStart(8, '0')} `.padEnd(62, '.') + '\r\n';
    // Extra bytes at the end move the cut: mid-line, just before CR, between CR and LF, just after LF.
    for (const [cut, first] of [[30, 11], [62, 11], [63, 11], [64, 11]] as const) {
      const body = Array.from({ length: 10 + OUTPUT_LIMIT / 64 }, (_, i) => line(i)).join('') + 'e'.repeat(cut);
      await writeFile(log, body);
      const result = await tail(root, log);
      if (!result.available) throw new Error('unavailable');
      expect(result.omittedBytes).toBe(first * 64);
      expect(result.text).toBe(omittedMarker(first * 64, body.length) + body.slice(first * 64));
    }
  });

  it('never splits a character at the cut, and holds back an unfinished one at the end', async () => {
    const { root, log } = await scratch();
    const long = Buffer.from('€'.repeat(8 * 1024) + '\n'); // 24 KiB on one line
    const kept = Buffer.from('é'.repeat(31) + '\n'), unfinished = Buffer.from([0xe2, 0x82]);
    // The cut falls 1 and then 2 bytes into a three-byte character of the long line.
    for (const into of [1, 2]) {
      const room = OUTPUT_LIMIT - (long.length - 3 - into) - unfinished.length, count = Math.floor(room / kept.length);
      const pad = Buffer.from('p'.repeat(room - count * kept.length));
      await writeFile(log, Buffer.concat([long, ...Array.from({ length: count }, () => kept), pad, unfinished]));
      const result = await tail(root, log);
      if (!result.available) throw new Error('unavailable');
      expect(result.text).not.toContain('\uFFFD');
      expect(result.omittedBytes).toBe(long.length);
      expect(result.text.slice(result.text.indexOf('\n') + 1)).toBe(kept.toString().repeat(count) + pad.toString());
    }
  });

  it('keeps the first-bytes read for persisted step output', async () => {
    const { root, log } = await scratch();
    await writeFile(log, 'head\n' + lines(0, 5000));
    const result = await readOutput(root, 'one', log);
    expect(result.available && result.text === 'head\n' + lines(0, OUTPUT_LIMIT / 64 - 1)).toBe(true);
    expect(result).toMatchObject({ truncated: true });
    expect(result).not.toHaveProperty('omittedBytes');
  });
});

// Yash's review of #639: the cut must never leave the back half of a secret that redaction only knows by its front.
// Made-up keys and tokens only.
describe('Antigravity task-log cut and secrets', () => {
  const BEGIN = '-----BEGIN RSA PRIVATE KEY-----\n', END = '-----END RSA PRIVATE KEY-----\n';
  /** A made-up 25-line key: BEGIN, 23 body lines of 64 characters, END. */
  const body = Array.from({ length: 23 }, (_, i) => `FAKEKEY${String(i).padStart(2, '0')}`.padEnd(64, 'QmFkS2V5Tm90UmVhbA') + '\n');
  const key = BEGIN + body.join('') + END;
  const keyLines = (text: string) => text.split('\n').filter(line => line.includes('FAKEKEY') || line.includes('PRIVATE KEY')).length;

  it('a made-up 25-line key across the cut leaves no key line after redaction', async () => {
    const { root, log } = await scratch();
    // The newest 256 KiB starts halfway into body line 11, so body lines 12-22 and END are inside it.
    const into = BEGIN.length + 11 * 65 + 30;
    expect(key.split('\n').filter(Boolean)).toHaveLength(25);
    await writeFile(log, lines(0, 100) + key + filler(OUTPUT_LIMIT - key.length + into));
    const result = await tail(root, log);
    if (!result.available) throw new Error('unavailable');
    expect(keyLines(redacted(result.text))).toBe(0);
    expect(result.text).not.toContain('FAKEKEY');
    // Only the key's back half is dropped: the shown part starts at the line after END.
    expect(result.text.split('\n')[1]).toBe('line 00000000 '.padEnd(63, '.'));
    expect(result.omittedBytes).toBe(100 * 64 + key.length);
  });

  it('a whole key inside the newest part is still redacted, not dropped', async () => {
    const { root, log } = await scratch();
    await writeFile(log, lines(0, 5000) + key + 'after the key\n');
    const result = await tail(root, log);
    if (!result.available) throw new Error('unavailable');
    expect(result.text).toContain('FAKEKEY');
    const clean = redacted(result.text);
    expect(keyLines(clean)).toBe(0);
    expect(clean).toContain('[REDACTED:private-key]');
    expect(clean.trimEnd().endsWith('after the key')).toBe(true);
  });

  it('a token on a very long line with no line break near the cut keeps none of its back half', async () => {
    const { root, log } = await scratch();
    const token = 'ghp_' + 'FakeTokenForTests0123456789abcdefghij'.slice(0, 36);
    // The cut falls 20 characters into the token, and no line break follows for 20 KiB.
    const after = ' ' + 'w'.repeat(20 * 1024) + '\n' + filler(OUTPUT_LIMIT - (token.length - 20) - 20 * 1024 - 2);
    await writeFile(log, lines(0, 10) + 'export GITHUB_TOKEN_LIKE=' + token + after);
    const result = await tail(root, log);
    if (!result.available) throw new Error('unavailable');
    const clean = redacted(result.text);
    expect(clean).not.toContain(token.slice(20));
    expect(clean).not.toContain(token.slice(30));
    // The rest of that line is dropped: the shown part starts at the line after it.
    expect(result.text.split('\n')[1]).toBe('line 00000000 '.padEnd(63, '.'));
  });

  // Redaction knows these values only by the label before them, and a space separates the two. Starting after a space
  // dropped the label and kept the value (#639 review).
  describe.each([
    ['Authorization: Bearer ', 'FakeBearerForTests-0123456789.abcdefXYZ'],
    ['AWS_SECRET_ACCESS_KEY = ', 'FakeAwsSecretForTests/0123456789+abcdXYZ'],
  ])('a value whose label "%s" is just before the cut', (label, value) => {
    it('is redacted when the line is whole', () => {
      expect(redacted(`${label}${value} more`)).not.toContain(value);
    });

    it('is not kept when its line is longer than 16 KiB', async () => {
      const { root, log } = await scratch();
      const rest = value + ' ' + 'w'.repeat(20 * 1024) + '\n';
      await writeFile(log, lines(0, 10) + label + rest + filler(OUTPUT_LIMIT - rest.length));
      const result = await tail(root, log);
      if (!result.available) throw new Error('unavailable');
      expect(redacted(result.text)).not.toContain(value);
      expect(result.omittedBytes).toBe(640 + label.length + rest.length);
    });

    it('is not kept when no line break follows', async () => {
      const { root, log } = await scratch();
      const rest = (value + ' ').padEnd(OUTPUT_LIMIT, 'w ');
      await writeFile(log, lines(0, 10) + label + rest);
      const result = await tail(root, log);
      if (!result.available) throw new Error('unavailable');
      expect(redacted(result.text)).not.toContain(value);
      expect(result.omittedBytes).toBe(result.bytes);
    });
  });

  it('normal output across the cut is unchanged apart from the marker', async () => {
    const { root, log } = await scratch();
    const text = lines(0, 6000) + 'build finished in 4.2 s\n';
    await writeFile(log, text);
    const result = await tail(root, log);
    if (!result.available) throw new Error('unavailable');
    const omitted = result.omittedBytes!;
    expect(result.text).toBe(omittedMarker(omitted, text.length) + text.slice(omitted));
    expect(redacted(result.text)).toBe(result.text);
    expect(shown(result.text)).toBeGreaterThan(OUTPUT_LIMIT - 64);
  });
});

// The other end (#639 review): a read that stops inside a secret keeps a front half too short for redaction to know.
// Made-up secrets only.
describe('Antigravity output that ends inside a secret', () => {
  const SECRETS: [string, string, string][] = [
    ['a bearer token', 'Authorization: Bearer ', 'FakeBearerForTests-0123456789.abcdefXYZ'],
    ['KEY = value', 'AWS_SECRET_ACCESS_KEY = ', 'FakeAwsSecretForTests/0123456789+abcdXYZ'],
    ['KEY="value"', 'API_KEY="', 'FakeQuotedValueForTests-0123456789abcdXYZ"'],
    ['a ghp_ token', 'token is ', 'ghp_FakeTokenForTests0123456789abcdefghijkl'],
    ['a JWT', 'jwt ', 'eyJhbGciOiJGQUtFIn0.eyJzdWIiOiJmYWtlLXRlc3QifQ.FakeSignatureForTests0123456789'],
    ['a password in a URL', 'db ', 'postgres://fakeuser:FakePassForTests0123@db.example.test/x'],
    ['a private key', '', '-----BEGIN RSA PRIVATE KEY-----\nFAKEKEYbody0123456789\nFAKEKEYmore0123456789\n-----END RSA PRIVATE KEY-----'],
  ];
  const running = (root: string, log: string) => readOutput(root, 'one', log, undefined, { tail: true, running: true });
  /** The part of the secret before the cut, or for a key its first body line: what must not be left after redaction. */
  const half = (secret: string, cut: number) => secret.startsWith('-----') ? 'FAKEKEY' : secret.startsWith('postgres') ? secret.slice(20, cut) : secret.slice(0, cut);

  describe.each([['LF', '\n'], ['CRLF', '\r\n']])('with %s line ends', (_, eol) => {
    it.each(SECRETS)('%s: the first 256 KiB of a step output keeps no half, wherever the cut falls', async (_name, label, secret) => {
      const { root, log } = await scratch();
      const whole = secret.replaceAll('\n', eol);
      for (let cut = 4; cut < whole.length; cut += 3) {
        const pad = OUTPUT_LIMIT - label.length - cut - 'shown'.length - eol.length;
        const lead = 'p'.repeat(pad - eol.length) + eol + 'shown' + eol;
        await writeFile(log, lead + label + whole + eol + 'after' + eol);
        const result = await readOutput(root, 'one', log);
        if (!result.available) throw new Error('unavailable');
        expect(result).toMatchObject({ truncated: true, bytes: Buffer.byteLength(lead + label + whole + eol + 'after' + eol) });
        expect(result.text.startsWith(lead)).toBe(true);
        const kept = half(whole, cut);
        if (kept) expect(redacted(result.text).slice(lead.length).includes(kept), `cut at ${cut}`).toBe(false);
      }
    });

    it.each(SECRETS)('%s: a log still being written keeps no half, then shows its redacted line when complete', async (_name, label, secret) => {
      const { root, log } = await scratch();
      const whole = secret.replaceAll('\n', eol), lead = 'shown' + eol;
      for (let cut = 4; cut <= whole.length; cut += 3) {
        await writeFile(log, lead + label + whole.slice(0, cut));
        const result = await running(root, log);
        if (!result.available) throw new Error('unavailable');
        expect(result.text.startsWith(lead)).toBe(true);
        const kept = half(whole, cut);
        if (kept) expect(redacted(result.text).includes(kept), `cut at ${cut}`).toBe(false);
      }
      await writeFile(log, lead + label + whole + eol);
      const complete = await running(root, log);
      if (!complete.available) throw new Error('unavailable');
      expect(complete.text).toBe(lead + label + whole + eol);
      expect(complete).not.toHaveProperty('heldBytes');
      expect(redacted(complete.text)).toContain('[REDACTED:');
    });
  });

  it('leaves out a first part with no line break, and says so', async () => {
    const { root, log } = await scratch();
    await writeFile(log, 'x'.repeat(OUTPUT_LIMIT - 20) + ' ghp_FakeTokenForTests0123456789abcdefghijkl');
    const result = await readOutput(root, 'one', log), total = OUTPUT_LIMIT + 24;
    expect(result).toMatchObject({ available: true, text: cutMarker(total), bytes: total, truncated: true });
  });

  it('shows a step output of exactly the limit in full, though its last line has no line break', async () => {
    const { root, log } = await scratch();
    const body = lines(0, OUTPUT_LIMIT / 64 - 1) + 'e'.repeat(64);
    expect(Buffer.byteLength(body)).toBe(OUTPUT_LIMIT);
    await writeFile(log, body);
    const result = await readOutput(root, 'one', log);
    expect(result).toMatchObject({ available: true, bytes: OUTPUT_LIMIT, truncated: false });
    expect(result.available && result.text === body).toBe(true);
  });

  it('holds back an unfinished line of a running log at and past the limit', async () => {
    const { root, log } = await scratch();
    const at = lines(0, OUTPUT_LIMIT / 64 - 1) + 'e'.repeat(64);
    await writeFile(log, at);
    expect(await running(root, log)).toMatchObject({ text: at.slice(0, -64) + HELD_MARKER, bytes: OUTPUT_LIMIT, truncated: false, heldBytes: 64 });
    await appendFile(log, 'e');
    const past = await running(root, log);
    expect(past).toMatchObject({ text: omittedMarker(64, OUTPUT_LIMIT + 1) + at.slice(64, -64) + HELD_MARKER, bytes: OUTPUT_LIMIT + 1, truncated: true, omittedBytes: 64, heldBytes: 65 });
  });

  it('says a running log has only an unfinished line, and shows a progress line up to its last redraw', async () => {
    const { root, log } = await scratch();
    await writeFile(log, 'Overwrite? [y/N] ');
    expect(await running(root, log)).toMatchObject({ text: HELD_MARKER, bytes: 17, heldBytes: 17 });
    await writeFile(log, 'start\n10%\r20%\r30');
    expect(await running(root, log)).toMatchObject({ text: 'start\n10%\r20%\r' + HELD_MARKER, heldBytes: 2 });
  });

  it('shows a finished log in full, though its last line has no line break', async () => {
    const { root, log } = await scratch();
    await writeFile(log, 'first\r\nlast words é');
    expect(await tail(root, log)).toMatchObject({ text: 'first\r\nlast words é', bytes: 20, truncated: false });
  });

  it('never splits a character when it cuts a step output', async () => {
    const { root, log } = await scratch();
    for (const shift of [0, 1, 2]) {
      const lead = 'é\n' + 's'.repeat(shift);
      await writeFile(log, lead + '€'.repeat(100_000));
      expect(await readOutput(root, 'one', log)).toMatchObject({ text: 'é\n', truncated: true });
    }
  });
});

describe('Antigravity live task logs past the cap', () => {
  async function live() {
    const { root, log } = await scratch();
    const ctx = { recordingId: 'r', sourceId: 's', sourcePath: join(root, 'brain', 'one', '.system_generated', 'logs', 'transcript.jsonl') };
    let now = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const parser = liveParser(createParser(ctx), ctx, root, 'one', () => undefined, () => 2);
    const ingest = async (row: Record<string, unknown>) => { await parser.prepare?.(row); return parser.parse(row); };
    await ingest({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify('synthetic build') } }] });
    await ingest({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Running in background with Task ID: task-1' });
    // 20 s between looks: a log near the read limit is looked at again after about 16 s (#642).
    const receipts = async () => { now += 20_000; return ((await parser.refresh?.()) ?? []).filter((r: RawObservation) => r.payload.nativeTaskId === 'task-1'); };
    return { log, receipts };
  }
  const textOf = (raws: RawObservation[]) => { expect(raws).toHaveLength(1); return String(raws[0]!.payload.text); };

  it('a log that grows past the limit across refreshes keeps showing its new output', async () => {
    const { log, receipts } = await live();
    await writeFile(log, lines(0, 2000) + 'MARK-A\n');
    const first = textOf(await receipts());
    expect(first.startsWith('line 00000000')).toBe(true);
    expect(first).toContain('MARK-A');
    expect(await receipts()).toEqual([]); // unchanged file: no read, no new receipt (#593)

    await appendFile(log, lines(2000, 5000) + 'MARK-B\n');
    const second = await receipts();
    const text = textOf(second);
    expect(text.startsWith('[Earlier output not shown: the first ')).toBe(true);
    expect(text.trimEnd().endsWith('MARK-B')).toBe(true);
    expect(text).not.toContain('MARK-A');
    expect(shown(text)).toBeLessThanOrEqual(OUTPUT_LIMIT);
    expect(second[0]!.availability).toBe('partial');
    expect(second[0]!.payload.outputSource).toMatchObject({ truncated: true, bytes: 7000 * 64 + 14, omittedBytes: expect.any(Number) });

    await appendFile(log, 'MARK-C\n');
    expect(textOf(await receipts()).trimEnd().endsWith('MARK-B\nMARK-C')).toBe(true);
  });

  it('a log truncated or replaced by a small one is read whole again', async () => {
    const { log, receipts } = await live();
    await writeFile(log, lines(0, 6000));
    expect(textOf(await receipts())).toContain('Earlier output not shown');
    await writeFile(log, 'restarted\n');
    const after = await receipts();
    expect(textOf(after)).toBe('restarted\n');
    expect(after[0]!.payload.outputSource).toMatchObject({ truncated: false, bytes: 10 });
    expect(after[0]!.payload.outputSource).not.toHaveProperty('omittedBytes');
  });
});
