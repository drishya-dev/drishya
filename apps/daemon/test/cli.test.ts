import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { buildDemoBundle } from '../src/commands.ts';

// B1 (audit A09): `drishya import --live` used to import once and exit, ignoring the flag.
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'drishya-cli-'));
// Windows keeps a killed child's files locked for a moment, so cleanup retries.
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

const line = (uuid: string, text: string) =>
  JSON.stringify({ type: 'user', uuid, sessionId: 's', cwd: '/w', version: '2.1.0', timestamp: '2026-10-02T10:00:00Z', message: { role: 'user', content: text } }) + '\n';

it('indexes actual fixture imports in the portable demo instead of exporting isolated points', async () => {
  const bundle = await buildDemoBundle();
  expect(bundle.graph?.root).toBe('');
  expect(bundle.graph?.temporal).toBe('current');
  expect(bundle.graph?.edges).toEqual(expect.arrayContaining([
    expect.objectContaining({ from: 'src/checkout/guard.ts', to: 'src/cart/types.ts', relation: 'static-import', basis: 'deterministic-rule' }),
  ]));
});

describe('drishya import --live', () => {
  it('keeps following the journal and reports what arrives', async () => {
    const file = join(dir, 'live.jsonl');
    writeFileSync(file, line('l1', 'start'));
    const child = spawn(process.execPath, [cli, 'import', file, '--live'], { env: { ...process.env, DRISHYA_HOME: join(dir, 'home') }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    const waitFor = async (text: string) => {
      const end = Date.now() + 15_000;
      while (!out.includes(text)) {
        if (Date.now() > end || child.exitCode !== null) throw new Error(`never saw "${text}"; output:\n${out}`);
        await new Promise((ok) => setTimeout(ok, 50));
      }
    };
    try {
      await waitFor('Following.');
      appendFileSync(file, line('l2', 'more'));
      await waitFor('+1 observations');
      expect(child.exitCode).toBeNull(); // still running, not imported-and-gone
    } finally {
      const exited = new Promise((ok) => child.once('exit', ok));
      child.kill();
      await exited;
    }
  }, 30_000);
});

describe('the short form of `drishya open`', () => {
  const shortDir = mkdtempSync(join(tmpdir(), 'drishya-short-'));
  afterAll(async () => {
    // An open starts a detached Drishya for this home, even when it finds no session: stop it so its files can go.
    try { process.kill(JSON.parse(readFileSync(join(shortDir, 'home', 'serve.pid'), 'utf8')).pid); } catch { /* none running */ }
    await new Promise((r) => setTimeout(r, 500));
    rmSync(shortDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const run = (args: string[]) => new Promise<{ status: number | null; stdout: string }>((resolve) => {
    const home = join(shortDir, 'home');
    const cwd = join(shortDir, 'empty');
    mkdirSync(cwd, { recursive: true });
    const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, DRISHYA_HOME: home, HOME: dir, USERPROFILE: dir }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let stdout = '';
    child.stdout.on('data', (c) => { stdout += String(c); });
    child.on('close', (status) => resolve({ status, stdout }));
  });

  it('opens for a first argument that is an open option, and prints help for --help and --version', async () => {
    // No session exists in the empty folder, so an open says so, where the help would list the commands.
    for (const args of [[], ['--print'], ['--session', 'abc-12345678'], ['--harness', 'codex', '--print']]) {
      const out = await run(args);
      expect(out.stdout, args.join(' ')).toMatch(/Drishya: /);
      expect(out.stdout, args.join(' ')).not.toContain('drishya serve');
    }
    for (const args of [['--help'], ['--version']]) expect((await run(args)).stdout, args.join(' ')).toContain('drishya serve');
  }, 60_000);
});
