import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {expect,it} from 'vitest';
// These tests are about a terminal host; the app that runs them (a desktop app sets its own variables) must not change them.
process.env.DRISHYA_HOST='terminal';
const hook=fileURLToPath(new URL('../../../docs/guides/drishya-hook.mjs',import.meta.url));
it('blocks /drishya with an explicit error when exact Claude session identity is unavailable',()=>{
 for(const session_id of [undefined,'','../../other','-option','short']) {
  const result=spawnSync(process.execPath,[hook],{input:JSON.stringify({prompt:'/drishya',session_id,cwd:'Z:/missing-drishya-test-checkout'}),encoding:'utf8'});
  expect(JSON.parse(result.stdout)).toMatchObject({decision:'block',reason:expect.stringMatching(/session ID/)});
 }
});
it('requires the hook checkout rather than silently using its own process directory',()=>{
 const result=spawnSync(process.execPath,[hook],{input:JSON.stringify({prompt:'/drishya',session_id:'valid-session-123'}),encoding:'utf8'});
 expect(JSON.parse(result.stdout)).toMatchObject({decision:'block',reason:expect.stringMatching(/checkout/)});
});
it('passes ordinary prompts and malformed input through without starting the launcher',()=>{
 for(const input of ['{',JSON.stringify({prompt:'explain /drishya'})]) {
  const result=spawnSync(process.execPath,[hook],{input,encoding:'utf8'});
  expect(result.status).toBe(0);expect(result.stdout).toBe('');
 }
});

it.runIf(process.platform==='win32')('runs the installed npm CLI directly, ignoring a checkout drishya.cmd',()=>{
 const root=mkdtempSync(join(tmpdir(),'drishya-hook-'));
 try {
  const cwd=join(root,'checkout'),bin=join(root,'global bin'),capture=join(root,'args.json'),attack=join(root,'shadowed');
  mkdirSync(cwd);mkdirSync(join(bin,'node_modules/drishya/apps/daemon/src'),{recursive:true});
  writeFileSync(join(cwd,'drishya.cmd'),`@echo shadowed > "${attack}"`);
  writeFileSync(join(bin,'node_modules/drishya/apps/daemon/src/cli.mjs'),"import {writeFileSync} from 'node:fs';writeFileSync(process.env.DRISHYA_TEST_ARGS,JSON.stringify(process.argv.slice(2)));console.log(JSON.stringify({opened:'system-browser'}));");
  const result=spawnSync(process.execPath,[hook],{input:JSON.stringify({prompt:'/drishya',session_id:'session-12345678',cwd}),encoding:'utf8',env:{...process.env,PATH:bin,DRISHYA_TEST_ARGS:capture}});
  expect(JSON.parse(result.stdout).reason).toMatch(/Opened/);
  expect(existsSync(attack)).toBe(false);
  expect(JSON.parse(readFileSync(capture,'utf8'))).toEqual(['open','--session','session-12345678','--harness','claude-code']);
 } finally {rmSync(root,{recursive:true,force:true});}
});

it('built-in `drishya hook` handles claude-code, codex and antigravity (including !drishya and USER_REQUEST wrapper)', async () => {
  const { processHook } = await import('../src/embed-hook.ts');
  const calls: { args: string[]; cwd: string }[] = [];
  const runOk = async (args: string[], cwd: string) => { calls.push({ args, cwd }); return { status: 0, stdout: JSON.stringify({ opened: 'system-browser' }) }; };
  const root = mkdtempSync(join(tmpdir(), 'drishya-builtin-hook-'));
  try {
    // Non-command prompts pass through immediately without invoking open.
    expect(await processHook('claude-code', JSON.stringify({ prompt: 'explain /drishya', session_id: 'session-12345678', cwd: root }), runOk)).toBe('');
    expect(await processHook('codex', JSON.stringify({ prompt: 'hello', session_id: 'session-12345678', cwd: root }), runOk)).toBe('');
    expect(JSON.parse(await processHook('antigravity', JSON.stringify({ lastUserInput: 'explain /drishya', conversationId: 'session-12345678' }), runOk))).toEqual({});
    expect(calls).toEqual([]);

    // Valid triggers invoke `open` with exact harness & session ID.
    const claudeRes = JSON.parse(await processHook('claude-code', JSON.stringify({ prompt: '/drishya', session_id: 'claude-sess-1234', cwd: root }), runOk));
    expect(claudeRes).toMatchObject({ decision: 'block', reason: expect.stringMatching(/Claude Code/) });

    const codexRes = JSON.parse(await processHook('codex', JSON.stringify({ prompt: ' /drishya ', session_id: 'codex-sess-1234', cwd: root }), runOk));
    expect(codexRes).toMatchObject({ decision: 'block', reason: expect.stringMatching(/Codex/) });
    const codexSkillRes = JSON.parse(await processHook('codex', JSON.stringify({ prompt: '$drishya', session_id: 'codex-sess-1234', cwd: root }), runOk));
    expect(codexSkillRes).toMatchObject({ decision: 'block', reason: expect.stringMatching(/Codex/) });

    const agInput = '<USER_REQUEST>\n!drishya \n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>';
    const agRes = JSON.parse(await processHook('antigravity', JSON.stringify({ lastUserInput: agInput, conversationId: 'fc41972f-39dc-470b-ada3-f4af77c7a955', workspacePaths: [root] }), runOk));
    expect(agRes.terminationBehavior).toBe('terminate');
    expect(agRes.injectSteps[0].systemMessage.metadata.user_markdown).toMatch(/Antigravity/);

    expect(calls).toEqual([
      { args: ['open', '--session', 'claude-sess-1234', '--harness', 'claude-code'], cwd: root },
      { args: ['open', '--session', 'codex-sess-1234', '--harness', 'codex'], cwd: root },
      { args: ['open', '--session', 'codex-sess-1234', '--harness', 'codex'], cwd: root },
      { args: ['open', '--session', 'fc41972f-39dc-470b-ada3-f4af77c7a955', '--harness', 'antigravity'], cwd: root },
    ]);

    // Invalid ID fails closed cleanly.
    const badAg = JSON.parse(await processHook('antigravity', JSON.stringify({ lastUserInput: '/drishya', conversationId: '../bad' }), runOk));
    expect(badAg.terminationBehavior).toBe('terminate');
    expect(badAg.injectSteps[0].systemMessage.metadata.user_markdown).toMatch(/conversation ID/);

    // CLI subprocess passthrough smoke check for all 3 harnesses.
    const cliEntry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
    const cliPass = spawnSync(process.execPath, [cliEntry, 'hook', 'antigravity'], { input: JSON.stringify({ lastUserInput: 'hi' }), encoding: 'utf8' });
    expect(cliPass.status).toBe(0);
    expect(JSON.parse(cliPass.stdout)).toEqual({});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('a failed open tells the person why in the hook\'s own words, never with captured text', async () => {
  const { processHook } = await import('../src/embed-hook.ts');
  const root = mkdtempSync(join(tmpdir(), 'drishya-hook-why-'));
  try {
    const failing = (error: unknown) => async () => ({ status: 1, stdout: JSON.stringify({ error }) + '\n' });
    const ask = async (run: ReturnType<typeof failing>) => JSON.parse(await processHook('claude-code', JSON.stringify({ prompt: '/drishya', session_id: 'claude-sess-1234', cwd: root }), run)).reason as string;
    expect(await ask(failing({ code: 'SESSION_NOT_FOUND', message: 'No session with this ID was found on this computer.' }))).toMatch(/no journal yet/);
    expect(await ask(failing({ code: 'DATABASE_BUSY', message: 'Drishya is busy.' }))).toBe('Drishya: Drishya is busy.');
    expect(await ask(failing({ code: 'X', message: 'x'.repeat(500) }))).toMatch(/Check the installation/); // an oversized message is not trusted
    expect(await ask(async () => ({ status: 1, stdout: 'not json' }))).toMatch(/Check the installation/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('with --link the hook does not start the browser: it carries the one-use loopback link, and nothing else', async () => {
  const { processHook } = await import('../src/embed-hook.ts');
  const root = mkdtempSync(join(tmpdir(), 'drishya-hook-link-'));
  try {
    const code = 'A'.repeat(43);
    const calls: string[][] = [];
    const run = (url: string) => async (args: string[]) => { calls.push(args); return { status: 0, stdout: JSON.stringify({ url, recordingId: 'rec-1234567890' }) + '\n' }; };
    const ask = async (r: ReturnType<typeof run>) => JSON.parse(await processHook('claude-code', JSON.stringify({ prompt: '/drishya', session_id: 'claude-sess-1234', cwd: root }), r, true)).reason as string;
    expect(await ask(run(`http://127.0.0.1:7878/#launch=${code}`))).toBe(`Drishya: open this link within 60 seconds: http://127.0.0.1:7878/#launch=${code}`);
    expect(calls[0]).toContain('--print');
    // A link that is not a loopback launch link is never repeated into the transcript.
    expect(await ask(run(`https://example.com/#launch=${code}`))).toMatch(/could not make a link/);
    expect(await ask(run('http://127.0.0.1:7878/#launch=short'))).toMatch(/could not make a link/);
    // Without --link the hook still opens the system browser.
    const plain = JSON.parse(await processHook('claude-code', JSON.stringify({ prompt: '/drishya', session_id: 'claude-sess-1234', cwd: root }), async (args) => { calls.push(args); return { status: 0, stdout: JSON.stringify({ opened: 'system-browser' }) }; })).reason as string;
    expect(plain).toMatch(/system browser/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('in an app with its own pane the hook starts no browser and steps aside, so the skill opens the pane', async () => {
  const { processHook } = await import('../src/embed-hook.ts');
  const calls: string[][] = [];
  // No pane is open: the switch reaches nobody (switched 0), and any other call answers with a link.
  const run = async (args: string[]) => { calls.push(args); return { status: 0, stdout: args.includes('--switch') ? JSON.stringify({ switched: 0 }) : JSON.stringify({ url: `http://127.0.0.1:7878/#launch=${'A'.repeat(43)}` }) }; };
  const pane = { kind: 'claude-desktop', pane: true } as const;
  const root = mkdtempSync(join(tmpdir(), 'drishya-hook-pane-'));
  try {
    expect(await processHook('claude-code', JSON.stringify({ prompt: '/drishya', session_id: 'claude-sess-1234', cwd: root }), run, false, pane)).toBe('');
    expect(await processHook('codex', JSON.stringify({ prompt: '$drishya', session_id: 'codex-sess-1234', cwd: root }), run, false, { kind: 'codex-app', pane: true })).toBe('');
    expect(JSON.parse(await processHook('antigravity', JSON.stringify({ lastUserInput: '/drishya', conversationId: 'fc41972f-39dc-470b-ada3-f4af77c7a955' }), run, false, pane))).toEqual({});
    // The hook only asked the running Drishya to switch an open pane (none was), and launched nothing.
    expect(calls.map((a) => a.slice(0, 2))).toEqual([['open', '--switch'], ['open', '--switch']]);
    expect(calls.some((a) => a.includes('--print') || !a.includes('--switch'))).toBe(false);
    calls.length = 0;
    // With --link the same host gets the link in the message instead.
    const linked = JSON.parse(await processHook('claude-code', JSON.stringify({ prompt: '/drishya', session_id: 'claude-sess-1234', cwd: root }), run, true, pane)).reason as string;
    expect(linked).toContain('open this link within 60 seconds');
    expect(calls[0]).toContain('--print');
    // A terminal host still opens the system browser, zero model.
    const term = JSON.parse(await processHook('claude-code', JSON.stringify({ prompt: '/drishya', session_id: 'claude-sess-1234', cwd: root }), async () => ({ status: 0, stdout: JSON.stringify({ opened: 'system-browser' }) }), false, { kind: 'claude-cli', pane: false })).reason as string;
    expect(term).toMatch(/system browser/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('the hook says it opened a system browser only when drishya open really did', async () => {
  const { processHook } = await import('../src/embed-hook.ts');
  const root = mkdtempSync(join(tmpdir(), 'drishya-hook-wording-'));
  try {
    const ask = async (stdout: string) => JSON.parse(await processHook('claude-code', JSON.stringify({ prompt: '/drishya', session_id: 'claude-sess-1234', cwd: root }), async () => ({ status: 0, stdout }), false, { kind: 'claude-cli', pane: false })).reason as string;
    expect(await ask(JSON.stringify({ opened: 'system-browser' }))).toMatch(/system browser/);
    // open printed a link (it judged the host to have a pane): the message carries the link and never claims a browser.
    const code = 'A'.repeat(43);
    const printed = await ask(JSON.stringify({ url: `http://127.0.0.1:7878/#launch=${code}`, pane: true }));
    expect(printed).toContain('open this link within 60 seconds');
    expect(printed).not.toMatch(/system browser/);
    // Neither: no claim at all.
    expect(await ask('{}')).not.toMatch(/system browser/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('Codex triggers on /drishya, $drishya, @drishya and a link around one of them, and on nothing with other words', async () => {
  const { processHook } = await import('../src/embed-hook.ts');
  const root = mkdtempSync(join(tmpdir(), 'drishya-hook-codex-'));
  try {
    const run = async () => ({ status: 0, stdout: JSON.stringify({ opened: 'system-browser' }) });
    const term = { kind: 'codex-cli', pane: false } as const;
    const ask = (prompt: string) => processHook('codex', JSON.stringify({ prompt, session_id: 'codex-sess-1234', cwd: root }), run, false, term);
    // The Codex app's own prompt history holds a skill mention as a Markdown link to the skill file, a Windows path included.
    for (const yes of [String.raw`[$drishya](C:\Users\Some One\.agents\skills\drishya\SKILL.md)`, String.raw`[$drishya](<C:\Users\Some One\.codex\skills\drishya\SKILL.md>)`, '/drishya', '$drishya', '@drishya', ' @Drishya ','[$drishya](skill://drishya)', '[@drishya](/Users/x/.agents/skills/drishya/SKILL.md)']) expect(await ask(yes), yes).not.toBe('');
    for (const no of ['drishya', 'please /drishya now', '$drishya open the session', '@drishya-other', '[drishya](https://example.com) and more', '']) expect(await ask(no), no).toBe('');
    // Claude Code keeps to the one exact slash command.
    expect(await processHook('claude-code', JSON.stringify({ prompt: '@drishya', session_id: 'claude-sess-1234', cwd: root }), run, false, { kind: 'claude-cli', pane: false })).toBe('');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('with a Drishya pane already open the hook switches it with no model and no link; otherwise it steps aside', async () => {
  const { processHook } = await import('../src/embed-hook.ts');
  const root = mkdtempSync(join(tmpdir(), 'drishya-hook-switch-'));
  try {
    const pane = { kind: 'claude-desktop', pane: true } as const;
    const ask = (stdout: string, extra: Partial<{ status: number | null; failed: boolean; timedOut: boolean }> = {}, session = 'claude-sess-1234') => processHook('claude-code', JSON.stringify({ prompt: '/drishya', session_id: session, cwd: root }), async () => ({ status: 0, stdout, ...extra }), false, pane);
    const reason = JSON.parse(await ask(JSON.stringify({ switched: 1, recordingId: 'rec_0123456789abcdef' }))).reason as string;
    expect(reason).toBe('Opened in Drishya.');
    expect(reason).not.toMatch(/launch|http|token/); // nothing secret, no link
    expect(await ask(JSON.stringify({ switched: 0 }))).toBe(''); // no pane open: the skill opens one
    expect(await ask('not json')).toBe('');
    expect(await ask(JSON.stringify({ switched: 2 }), { status: 1 })).toBe('');
    expect(await ask(JSON.stringify({ switched: 2 }), { timedOut: true })).toBe('');
    expect(await ask(JSON.stringify({ switched: -1 }))).toBe('');
    expect(await ask(JSON.stringify({ switched: 1 }), {}, '../bad')).toBe(''); // no exact session identity: no call at all
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('a connected pane is switched and the hook says so; with none connected the prompt goes through to the skill, on both pane hosts', async () => {
  const { processHook } = await import('../src/embed-hook.ts');
  const root = mkdtempSync(join(tmpdir(), 'drishya-hook-grant-'));
  try {
    const hosts = [
      { harness: 'claude-code', prompt: '/drishya', host: { kind: 'claude-desktop', pane: true } },
      { harness: 'codex', prompt: '$drishya', host: { kind: 'codex-app', pane: true } },
      { harness: 'codex', prompt: '[$drishya](C:/Users/x/.codex/skills/drishya/SKILL.md)', host: { kind: 'codex-app', pane: true } },
    ] as const;
    for (const { harness, prompt, host } of hosts) {
      const calls: string[][] = [];
      const ask = (stdout: string) => processHook(harness, JSON.stringify({ prompt, session_id: 'sess-0123456789', cwd: root }), async (args) => { calls.push(args); return { status: 0, stdout }; }, false, host);
      const label = host.kind + ' ' + prompt;
      // 1. A pane is connected: it is switched, the whole message is the success line, and no model turn follows.
      const done = JSON.parse(await ask(JSON.stringify({ switched: 1, grants: 1, recordingId: 'rec_0123456789abcdef' })));
      expect(done, label).toEqual({ decision: 'block', reason: 'Opened in Drishya.' });
      expect(done.reason, label).not.toMatch(/http|launch|token|Ctrl|Browser pane/); // no link, no instruction
      // 2. None is connected (closed, never opened, remembered or not, or any trouble): nothing is blocked, the skill runs.
      for (const reply of [{ switched: 0, grants: 1, recordingId: 'rec_0123456789abcdef' }, { switched: 0, grants: 0 }, { switched: 0 }, { switched: -1 }]) expect(await ask(JSON.stringify(reply)), label).toBe('');
      expect(await ask('not json'), label).toBe('');
      // Only the cheap switch call is ever made: the hook starts no browser and asks for no link.
      expect(calls.every(a => a.includes('--switch') && !a.includes('--print')), label).toBe(true);
      // ...and it says which app it speaks for, so it can only move that app's pane (never the other app's).
      expect(calls.every(a => a[a.indexOf('--host') + 1] === host.kind), label).toBe(true);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('with no pane connected the Claude hook hands the model a ready link as context (blocking nothing); a bad link, or another harness, gets none', async () => {
  const { processHook, PANE_LINK_LINE } = await import('../src/embed-hook.ts');
  const root = mkdtempSync(join(tmpdir(), 'drishya-hook-context-'));
  try {
    const link = `http://127.0.0.1:7878/?embed=1&recording=rec_0123456789abcdef#launch=${'A'.repeat(43)}`;
    const calls: string[][] = [];
    const ask = (harness: 'claude-code' | 'codex', stdout: string) => processHook(harness, JSON.stringify({ prompt: harness === 'codex' ? '$drishya' : '/drishya', session_id: 'sess-0123456789', cwd: root }), async (args) => { calls.push(args); return { status: 0, stdout }; }, false, harness === 'codex' ? { kind: 'codex-app', pane: true } : { kind: 'claude-desktop', pane: true });
    const reply = JSON.parse(await ask('claude-code', JSON.stringify({ switched: 0, grants: 0, recordingId: 'rec_0123456789abcdef', url: link, port: 7878, pane: true })));
    expect(reply).toEqual({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: `${PANE_LINK_LINE} ${link}` } });
    expect(reply.decision).toBeUndefined(); // nothing is blocked: the model takes the turn
    expect(calls[0]).toContain('--link-if-none');
    // A connected pane wins, with no link in the answer's reach; a link that is not a loopback launch link is never passed on.
    expect(JSON.parse(await ask('claude-code', JSON.stringify({ switched: 1, url: link }))).reason).toBe('Opened in Drishya.');
    expect(await ask('claude-code', JSON.stringify({ switched: 0, url: 'https://example.com/#launch=' + 'A'.repeat(43) }))).toBe('');
    expect(await ask('claude-code', JSON.stringify({ switched: 0 }))).toBe('');
    expect(await ask('claude-code', 'not json')).toBe('');
    // Codex's context reaches its model (checked), but its model has not been run on it: it keeps the skill route and asks for no link.
    calls.length = 0;
    expect(await ask('codex', JSON.stringify({ switched: 0, url: link }))).toBe('');
    expect(calls[0]).not.toContain('--link-if-none');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('in the Codex app, as its hooks see it, the hook takes the pane route; the Codex CLI keeps the system browser', async () => {
  const { processHook } = await import('../src/embed-hook.ts');
  const { detectHost } = await import('../src/embed-host.ts');
  const root = mkdtempSync(join(tmpdir(), 'drishya-hook-codex-app-'));
  try {
    // The variables a hook process got under the app's own codex.exe: its originator, and no thread id.
    const app = detectHost({ CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'Codex Desktop', LOG_FORMAT: 'json' });
    const calls: string[][] = [];
    const ask = (stdout: string, host: typeof app) => processHook('codex', JSON.stringify({ prompt: '$drishya', session_id: 'codex-sess-1234', cwd: root }), async (args) => { calls.push(args); return { status: 0, stdout }; }, false, host);
    expect(JSON.parse(await ask(JSON.stringify({ switched: 1, recordingId: 'rec_0123456789abcdef' }), app)).reason).toBe('Opened in Drishya.');
    expect(await ask(JSON.stringify({ switched: 0, grants: 1 }), app)).toBe(''); // no pane connected: the skill opens one
    expect(calls.every(a => a.includes('--switch'))).toBe(true);
    calls.length = 0;
    const cli = JSON.parse(await ask(JSON.stringify({ opened: 'system-browser' }), detectHost({ CODEX_HOME: 'x' }))).reason as string;
    expect(cli).toBe('Opened this Codex session in your system browser.');
    expect(calls[0]).not.toContain('--switch');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
