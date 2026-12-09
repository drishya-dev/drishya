// Zero-LLM pre-prompt hook handler for Claude Code, Codex (UserPromptSubmit), and Antigravity (PreInvocation).
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute } from 'node:path';

export type HookHarness = 'claude-code' | 'codex' | 'antigravity';
export type HookRunResult = { status: number | null; timedOut?: boolean; failed?: boolean; /** `drishya open --json` output, for its fixed failure message. */ stdout?: string };
export type RunOpenFn = (args: string[], cwd: string, timeoutMs: number) => Promise<HookRunResult>;

const NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

function validCwd(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value) && value.length <= 4096 && !value.includes('\0') && existsSync(value);
}

function parseAntigravityPrompt(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const wrapped = /^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw);
  return (wrapped ? wrapped[1]! : raw).trim();
}

function antigravityReply(message: string): string {
  return JSON.stringify({
    injectSteps: [{ systemMessage: { systemMessage: '', metadata: { user_markdown: message } } }],
    terminationBehavior: 'terminate',
  }) + '\n';
}

/** The failure sentence `drishya open --json` printed (a fixed message, never a path or content), else the generic one. */
function whyFailed(res: HookRunResult, generic: string): string {
  try {
    const error = (JSON.parse(res.stdout ?? '') as { error?: { code?: unknown; message?: unknown } }).error;
    // A harness writes its journal after the first message: a brand-new session has none to show yet.
    if (error?.code === 'SESSION_NOT_FOUND') return 'Drishya: this session has no journal yet. Send one message, then run /drishya again.';
    const message = error?.message;
    if (typeof message === 'string' && message.length > 0 && message.length <= 200) return `Drishya: ${message}`;
  } catch { /* not JSON: use the generic text */ }
  return generic;
}

function blockReply(reason: string): string {
  return JSON.stringify({ decision: 'block', reason }) + '\n';
}

export async function processHook(harness: HookHarness, rawInput: string, runOpen: RunOpenFn): Promise<string> {
  let input: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawInput);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return harness === 'antigravity' ? '{}\n' : '';
    input = parsed as Record<string, unknown>;
  } catch {
    return harness === 'antigravity' ? '{}\n' : '';
  }

  if (harness === 'antigravity') {
    const cmd = parseAntigravityPrompt(input.lastUserInput);
    if (cmd !== '/drishya' && cmd !== '!drishya') return '{}\n';
    const sessionId = input.conversationId;
    if (typeof sessionId !== 'string' || !NATIVE_ID.test(sessionId)) {
      return antigravityReply('Drishya needs a valid Antigravity conversation ID; no view was opened.');
    }
    const workspace = Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : (input.cwd ?? input.workspacePath);
    const cwd = validCwd(workspace) ? workspace : tmpdir();
    const res = await runOpen(['open', '--session', sessionId, '--harness', 'antigravity'], cwd, 60_000);
    if (res.timedOut) return antigravityReply('Drishya took too long to open. Run `drishya open` with this session ID in a terminal to retry.');
    if (res.failed || res.status !== 0) return antigravityReply(whyFailed(res, 'Drishya could not open this Antigravity session. Check the installation and retry in a terminal.'));
    return antigravityReply('Opened this Antigravity session in your system browser.');
  }

  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  const triggered = prompt === '/drishya' || (harness === 'codex' && prompt === '$drishya');
  if (!triggered) return '';
  const sessionId = input.session_id;
  const label = harness === 'codex' ? 'Codex' : 'Claude Code';
  if (typeof sessionId !== 'string' || !NATIVE_ID.test(sessionId)) {
    return blockReply(`Drishya needs the current ${label} session ID; no view was opened.`);
  }
  if (!validCwd(input.cwd)) {
    return blockReply('Drishya needs the current checkout directory; no view was opened.');
  }
  const res = await runOpen(['open', '--session', sessionId, '--harness', harness], input.cwd, 60_000);
  if (res.timedOut) return blockReply('Drishya took too long to open. Run drishya open with this session ID in a terminal to retry.');
  if (res.failed || res.status !== 0) return blockReply(whyFailed(res, 'Drishya could not open this session. Check the installation and retry in a terminal.'));
  return blockReply(`Opened this ${label} session in your system browser.`);
}

export function isHookHarness(value: unknown): value is HookHarness {
  return value === 'claude-code' || value === 'codex' || value === 'antigravity';
}

export async function runHookStdin(harness: HookHarness, runOpen: RunOpenFn): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  const out = await processHook(harness, Buffer.concat(chunks).toString('utf8'), runOpen);
  if (out) process.stdout.write(out);
}
