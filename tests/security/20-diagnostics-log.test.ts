// #603: the local diagnostics log. It is redacted before it is written, it never leaves the machine (there is no
// telemetry), and the only action on it opens Drishya's own log folder, which no request can redirect.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { errorFields, reportDiagnostic } from '../../packages/contracts/src/index.ts';
import { installDiagnostics, logDir, type Diagnostics } from '../../apps/daemon/src/diagnostics.ts';
import { startScratch, type Scratch } from './lib/scratch.ts';

const opened = vi.hoisted(() => [] as string[]);
vi.mock('../../apps/daemon/src/open-folder.ts', () => ({ openFolder: async (folder: string) => { opened.push(folder); return true; } }));

const root = process.cwd();
const SECRETS = ['ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8', 'AKIA' + 'IOSFODNN7EXAMPLE', 'sk-ant-api03-' + 'x'.repeat(40)];

describe('the diagnostics log', () => {
  let s: Scratch;
  let diagnostics: Diagnostics;
  beforeAll(async () => {
    s = await startScratch();
    const target = new (await import('node:events')).EventEmitter() as unknown as NodeJS.Process;
    diagnostics = installDiagnostics(s.dataDir, { target, exit: () => undefined });
  });
  afterAll(async () => { diagnostics.stop(); await s.close(); });

  it('holds no secret from an error, a rejection, a stack or a nested field', () => {
    for (const secret of SECRETS) {
      const error = new Error(`request failed with ${secret}`);
      reportDiagnostic('task-failed', { task: 'read', ...errorFields(error), headers: { authorization: `Bearer ${secret}` }, token: secret });
      reportDiagnostic('unhandled-rejection', { ...errorFields(new Error(secret)) });
    }
    const dir = logDir(s.dataDir);
    const text = readdirSync(dir).filter((name) => name.endsWith('.log')).map((name) => readFileSync(join(dir, name), 'utf8')).join('');
    expect(text.length).toBeGreaterThan(0);
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    expect(text).toContain('[REDACTED');
  });

  it('is written only to the data folder: the diagnostics code has no network client and names no host', () => {
    for (const file of ['apps/daemon/src/diagnostics.ts', 'packages/contracts/src/diagnostics.ts', 'packages/store/src/busy.ts', 'apps/daemon/src/open-folder.ts']) {
      const source = readFileSync(join(root, file), 'utf8');
      expect(source, file).not.toMatch(/(?<![.\w])fetch\s*\(|node:https?'|node:net'|node:dgram'|node:dns'|https?:\/\//);
    }
  });

  it('opens only its own folder, whatever the request says, and only for a signed-in page', async () => {
    const anonymous = await s.call('/v1/diagnostics/open-log-folder', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(anonymous.status).toBe(401);
    expect(opened).toEqual([]);
    const cookie = await s.signIn();
    const reply = await s.call('/v1/diagnostics/open-log-folder', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ path: 'C:\\Windows\\System32', folder: '/etc' }) });
    expect(reply.status).toBe(200);
    expect(opened).toEqual([logDir(s.dataDir)]);
  });

  it('tells the page where the log is, and nothing about its content', async () => {
    const reply = await s.call('/v1/config', { headers: s.bearer });
    expect(reply.json.logDir).toBe(logDir(s.dataDir));
    expect(JSON.stringify(reply.json)).not.toContain('drishya.log');
  });
});
