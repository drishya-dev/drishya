import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect, it } from 'vitest';
import { Ingestor } from '../../ingest/src/index.ts';
import { Store } from '../../store/src/index.ts';
import { stripPrintedLineNumbers } from '../src/shell.ts';

// BUG #588: a number column printed by `nl` / `cat -n` must not become a second gutter.
it('strips one consistent, consecutive number column and nothing ambiguous', () => {
  expect(stripPrintedLineNumbers('     3\tconst a = 1;\n     4\t\n     5\t  return a;\n')).toEqual({ content: 'const a = 1;\n\n  return a;', start: 3 });
  expect(stripPrintedLineNumbers('   1 │ one\n   2 │ two')).toEqual({ content: 'one\ntwo', start: 1 });
  expect(stripPrintedLineNumbers('7: a\n8: b')).toEqual({ content: 'a\nb', start: 7 });
  expect(stripPrintedLineNumbers('     1\tone\r\n     2\ttwo\r\n')).toEqual({ content: 'one\ntwo', start: 1 });
  // Claude Code appends a cwd note after the output of a command that moved the directory.
  expect(stripPrintedLineNumbers('     1\talpha\n     2\tbeta\nShell cwd was reset to /tmp/x')).toEqual({ content: 'alpha\nbeta', start: 1 });
  // A gap, a repeat, an unnumbered line or a mix of shapes is left exactly as captured.
  expect(stripPrintedLineNumbers('1\tone\n3\tthree')).toBeUndefined();
  expect(stripPrintedLineNumbers('1\tone\n1\tone')).toBeUndefined();
  expect(stripPrintedLineNumbers('1\tone\nplain')).toBeUndefined();
  expect(stripPrintedLineNumbers('1\tone\n2: two')).toBeUndefined();
  expect(stripPrintedLineNumbers('const a = 1;\nconst b = 2;')).toBeUndefined();
  expect(stripPrintedLineNumbers('1 foo\n2 bar')).toBeUndefined();
});

async function readArtifact(command: string, stdout: string) {
  const dir = mkdtempSync(join(tmpdir(), 'drishya-shell-read-'));
  const store = new Store(join(dir, 'store'));
  const ingest = new Ingestor(store);
  try {
    const base = { sessionId: 'shell-read', timestamp: '2026-11-09T00:00:00Z', cwd: dir };
    const rows = [
      { ...base, type: 'assistant', uuid: 'call', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'read', name: 'Bash', input: { command } }] } },
      { ...base, type: 'user', uuid: 'result', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read', content: stdout }] }, toolUseResult: { stdout, stderr: '' } },
    ];
    const journal = join(dir, 'fixture.jsonl');
    writeFileSync(journal, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const { recordingId } = await ingest.importSource('claude-code', journal);
    const projection = ingest.projection(recordingId);
    const op = projection.operations.find(operation => operation.detail.kind === 'read');
    if (!op || op.detail.kind !== 'read') throw new Error('Fixture read was not projected');
    const excerptId = op.detail.excerptArtifactId;
    const artifact = projection.artifacts.find(a => a.id === excerptId);
    if (!artifact) throw new Error('Fixture read has no excerpt');
    const text = artifact.blob ? store.blobs.get(artifact.blob) : undefined;
    return { detail: op.detail, artifact, text, provenance: op.classification.kind };
  } finally {
    await ingest.close();
    store.close();
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unsafe fixture cleanup');
    rmSync(dir, { recursive: true, force: true });
  }
}

it('keeps the file text and the first source line of a numbered shell read, still derived', async () => {
  const r = await readArtifact('nl -ba src/a.ts', '    10\tconst a = 1;\n    11\tconst b = 2;\n');
  expect(r.text).toBe('const a = 1;\nconst b = 2;');
  expect(r.detail).toMatchObject({ startLine: 10, lineCount: 2 });
  expect(r.artifact).toMatchObject({ harnessLineNumbers: true, range: { start: 10, end: 11 } });
  expect(r.provenance).toBe('derived');
});

it('leaves output untouched when the command does not number or the numbers are ambiguous', async () => {
  const plain = '1\tone\n2\ttwo\n';
  expect((await readArtifact('cat data.tsv', plain)).text).toBe(plain);
  const gap = '     1\tone\n     3\tthree\n';
  expect((await readArtifact('nl -ba src/a.ts', gap)).text).toBe(gap);
});
