// Exercise the actual tarball away from the workspace. Only invented fixture data enters it.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkPackage, foreignImports, localIdentity, outboundProblems } from './lib/package-contents.ts';

const root = resolve(import.meta.dirname, '..');
const scratch = mkdtempSync(join(tmpdir(), 'drishya-package-'));
const installed = join(scratch, 'installed');
const entry = join(installed, 'node_modules', 'drishya', 'apps', 'daemon', 'src', 'cli.mjs');
const env = { ...process.env, DRISHYA_HOME: join(scratch, 'data'),DRISHYA_CLAUDE_HOME:join(scratch,'claude'),DRISHYA_CODEX_HOME:join(scratch,'codex'),DRISHYA_ANTIGRAVITY_HOME:join(scratch,'antigravity'),DRISHYA_RUNTIME_DIR:join(scratch,'run') };
// SEC-5: the packed server runs with a recorder preloaded; every network attempt it makes is checked at the end.
const netLog = join(scratch, 'network-attempts.log');
const serverEnv = { ...env, DRISHYA_NET_LOG: netLog, NODE_OPTIONS: `--import ${pathToFileURL(join(root, 'scripts/lib/net-recorder.mjs')).href}` };
const nodeDir = dirname(process.execPath);
const npmCli = [
  join(nodeDir, 'node_modules/npm/bin/npm-cli.js'),
  join(nodeDir, '../lib/node_modules/npm/bin/npm-cli.js'),
].find(existsSync);
assert.ok(npmCli, 'npm bundled with Node is required for packed-install verification');
function command(executable: string, args: string[], cwd = root): string {
  const result = spawnSync(executable, args, { cwd, env, encoding: 'utf8', timeout: 90_000 });
  if (result.status !== 0) throw new Error(`${executable} ${args.join(' ')} failed: ${result.stderr}\n${result.stdout}`);
  return result.stdout;
}

let server: ReturnType<typeof spawn> | undefined;
async function stopServer() {
  if (!server || server.exitCode !== null) return;
  const stopping = server;
  await new Promise<void>((done) => {
    stopping.once('close', () => done());
    stopping.kill();
    setTimeout(done, 5_000).unref();
  });
  server = undefined;
}

async function launchServer(): Promise<{ base: string; cookie: string }> {
  server = spawn(process.execPath, [entry, 'serve', '--port', '0', '--no-open'], { env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  server.stdout!.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  server.stderr!.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const deadline = Date.now() + 10_000;
  while (!output.includes('Open:') && Date.now() < deadline && server.exitCode === null) await new Promise((r) => setTimeout(r, 50));
  const launch = /Open:\s+(http:\/\/127\.0\.0\.1:\d+\/#token=([a-f0-9]+))/.exec(output);
  assert.ok(launch, `packed server did not start: ${output}`);
  const base = launch[1]!.split('/#')[0]!;
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<div id="root"><\/div>/);
  const session = await fetch(`${base}/v1/session`, { method: 'POST', headers: { authorization: `Bearer ${launch[2]}` } });
  assert.equal(session.status, 200);
  const cookie = session.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  return { base, cookie };
}

async function verifyRecordings(base: string, cookie: string) {
  const discovered=await fetch(`${base}/v1/sources`,{headers:{cookie}});
  assert.equal(discovered.status,200);
  const discovery=await discovered.json() as {sources:{adapterId:string}[];errors:unknown[]};
  assert.deepEqual(discovery.errors,[]);
  assert.deepEqual(discovery.sources.map(source=>source.adapterId).sort(),['claude-code','codex'],'installed discovery worker reads both synthetic homes');
  const recordings = await fetch(`${base}/v1/recordings`, { headers: { cookie } });
  assert.equal(recordings.status, 200);
  const body = await recordings.text();
  assert.match(body, /claude-code/);
  assert.match(body, /codex/);
  const id = JSON.parse(body).recordings[0].id;
  const history = await fetch(`${base}/v1/recordings/${id}/history`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ count: 1 }) });
  assert.equal(history.status, 200, await history.clone().text());
  assert.equal((await history.json()).loadedPassageIds.length, 1);
}

try {
  // SEC-5: what `npm pack` would publish is compared with the allowlist before anything is installed.
  const dry = JSON.parse(command(process.execPath, [npmCli, 'pack', '--dry-run', '--json'], join(root, 'dist/package'))) as { files: { path: string }[] }[];
  const packedPaths = dry[0]!.files.map((file) => file.path);
  assert.ok(packedPaths.includes('README.md'), 'the package carries its npm README');
  const contents = checkPackage(join(root, 'dist/package'), packedPaths, localIdentity(root));
  assert.deepEqual(contents, [], `package contents:\n${contents.join('\n')}`);
  for (const path of packedPaths.filter((name) => /^apps\/daemon\/src\/.+\.mjs$/.test(name))) {
    assert.deepEqual(foreignImports(readFileSync(join(root, 'dist/package', path), 'utf8')), [], `${path}: the bundled daemon imports only node: built-ins`);
  }
  // An older Node must reach the version check: ESM parses every static import before running any code, so the
  // entry may load nothing statically, and the check must run before its first dynamic import.
  const cliSource = readFileSync(join(root, 'dist/package/apps/daemon/src/cli.mjs'), 'utf8');
  assert.doesNotMatch(cliSource, /^\s*import\s*(?:[\w{*]|["'])/m, 'cli.mjs has no static import, so an old Node reaches the version check');
  assert.ok(cliSource.indexOf('nodeVersionProblem(process.version') >= 0 && cliSource.indexOf('nodeVersionProblem(process.version') < cliSource.indexOf('import('), 'cli.mjs checks the Node version before loading anything');
  const packed = JSON.parse(command(process.execPath, [npmCli, 'pack', '--json', '--pack-destination', scratch], join(root, 'dist/package'))) as { filename: string }[];
  const tarball = join(scratch, packed[0]!.filename);
  command(process.execPath, [npmCli, 'install', '--prefix', installed, tarball, '--ignore-scripts', '--offline', '--no-audit', '--no-fund']);
  const packageRoot = join(installed, 'node_modules/drishya');
  for (const line of readFileSync(join(packageRoot, 'SHA256SUMS'), 'utf8').trim().split('\n')) {
    const [, hash, name] = /^([0-9a-f]{64})  (.+)$/.exec(line)!;
    assert.equal(createHash('sha256').update(readFileSync(join(packageRoot, name!))).digest('hex'), hash, `installed checksum: ${name}`);
  }
  // Bare `drishya` opens a session (and can start a detached worker), so the help is asked for by name.
  const help = command(process.execPath, [entry, '--help']);
  assert.match(help, /drishya serve/);
  const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { version: string };
  assert.equal(help.split(' ')[1], manifest.version, 'installed CLI help version');
  const fixture = join(installed, 'node_modules', 'drishya', 'fixtures', 'synthetic');
  mkdirSync(join(env.DRISHYA_CLAUDE_HOME,'projects','synthetic'),{recursive:true});
  mkdirSync(join(env.DRISHYA_CODEX_HOME,'sessions'),{recursive:true});
  cpSync(join(fixture,'claude/checkout-fix.jsonl'),join(env.DRISHYA_CLAUDE_HOME,'projects','synthetic','session.jsonl'));
  cpSync(join(fixture,'codex/rollout-checkout-review.jsonl'),join(env.DRISHYA_CODEX_HOME,'sessions','rollout-synthetic.jsonl'));
  const claude = command(process.execPath, [entry, 'import', join(fixture, 'claude/checkout-fix.jsonl')]);
  const codex = command(process.execPath, [entry, 'import', join(fixture, 'codex/rollout-checkout-review.jsonl')]);
  // The fixture also retains its three captured assistant end_turn boundaries.
  assert.match(claude, /\+37 observations, 0 capture gaps/);
  // 18 records plus the one `turn.detail` DATA-3 keeps for the fixture's recorded turn.
  assert.match(codex, /\+19 observations, 0 capture gaps/);
  assert.match(command(process.execPath, [entry, 'list']), /claude-code[\s\S]*codex|codex[\s\S]*claude-code/);
  const demo = join(scratch, 'demo.json');
  command(process.execPath, [entry, 'demo-bundle', '--out', demo]);
  assert.equal(JSON.parse(readFileSync(demo, 'utf8')).recording.title, 'Free orders reach checkout');
  const first = await launchServer();
  await verifyRecordings(first.base, first.cookie);
  await stopServer();
  const second = await launchServer();
  await verifyRecordings(second.base, second.cookie);
  const outbound = outboundProblems(existsSync(netLog) ? readFileSync(netLog, 'utf8') : '');
  assert.deepEqual(outbound.problems, [], `the packed server tried to reach beyond loopback:\n${outbound.problems.join('\n')}`);
  console.log(`Packed CLI network walk: ${outbound.attempts} attempt(s), all loopback; programs started: ${outbound.programs.join(', ') || 'none'}.`);
  console.log('Packed CLI: isolated offline install, Claude/Codex discovery/import, demo bundle, authenticated API and persisted restart passed.');
} finally {
  await stopServer();
  if (!resolve(scratch).startsWith(resolve(tmpdir()) + sep)) throw new Error('test directory escaped system temp');
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
