// Zero-LLM pre-prompt hook handler for Claude Code, Codex (UserPromptSubmit), and Antigravity (PreInvocation).
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute } from 'node:path';
import { detectHost, paneHostOf, type HostInfo } from './embed-host.ts';

export type HookHarness = 'claude-code' | 'codex' | 'antigravity';
export type HookRunResult = { status: number | null; timedOut?: boolean; failed?: boolean; /** `drishya open --json` output, for its fixed failure message. */ stdout?: string };
export type RunOpenFn = (args: string[], cwd: string, timeoutMs: number) => Promise<HookRunResult>;

/**
 * What the Codex app writes for a skill mention is a Markdown link, `[$drishya](<path to the skill>/SKILL.md)`: the prompt history of
 * the Codex app on a real PC held exactly that form (docs/guides/embed.md). The docs give `$skill` for the CLI and `@` for ChatGPT but
 * do not say what `prompt` holds. So the whole prompt must be just the name behind one of those marks, or a Markdown link whose text is
 * that mention (the path may hold spaces, or be wrapped in angle brackets); anything with other words is a prompt for the model.
 */
const CODEX_TRIGGER = /^(?:[/$@]drishya|\[[$@]?drishya\]\((?:<[^<>\r\n]{1,500}>|[^()\r\n]{1,500})\))$/i;

/** The harnesses whose `UserPromptSubmit` hook is known to pass `additionalContext` on to the model. */
const CONTEXT_HARNESSES: ReadonlySet<HookHarness> = new Set<HookHarness>(['claude-code']);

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

/** Extra context for the prompt (the hook blocks nothing): the one-use link the skill would otherwise have to ask a command for. */
function contextReply(pane: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: `${PANE_LINK_LINE} ${pane}` } }) + '\n';
}
/** The skill looks for exactly this line start; setup writes the same words into the skill text. */
export const PANE_LINK_LINE = 'Drishya pane link (one use, valid 60 seconds):';

function blockReply(reason: string): string {
  return JSON.stringify({ decision: 'block', reason }) + '\n';
}

/** The one-use pane link `drishya open --print --json` printed, when it is a loopback link with a launch code. */
function linkFrom(res: HookRunResult): string | undefined {
  try {
    const url = (JSON.parse(res.stdout ?? '') as { url?: unknown }).url;
    if (typeof url !== 'string' || url.length > 600) return undefined;
    const u = new URL(url);
    return u.protocol === 'http:' && u.hostname === '127.0.0.1' && /^#launch=[A-Za-z0-9_-]{43}$/.test(u.hash) ? u.href : undefined;
  } catch { return undefined; }
}

/** How many open Drishya panes `drishya open --switch` told to show the session (0 on any trouble). */
function switchedPanes(res: HookRunResult): number {
  if (res.failed || res.timedOut || res.status !== 0) return 0;
  try {
    const n = (JSON.parse(res.stdout ?? '') as {switched?: unknown}).switched;
    return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : 0;
  } catch { return 0; }
}

/** True only when `drishya open --json` says it really started a system-browser window. */
function openedSystemBrowser(res: HookRunResult): boolean {
  try { return (JSON.parse(res.stdout ?? '') as { opened?: unknown }).opened === 'system-browser'; } catch { return false; }
}

/**
 * With `link`, the hook does not start the system browser: its message carries the one-use link (valid 60 seconds), for a host
 * app that opens links in its own pane. The link lands in the host's transcript, so this is opt-in (`drishya setup --link`).
 */
export async function processHook(harness: HookHarness, rawInput: string, runOpen: RunOpenFn, link = false, host: HostInfo = detectHost()): Promise<string> {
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
    if (host.pane && !link) return '{}\n'; // the host has its own pane: the skill opens it there, no system browser
    const sessionId = input.conversationId;
    if (typeof sessionId !== 'string' || !NATIVE_ID.test(sessionId)) {
      return antigravityReply('Drishya needs a valid Antigravity conversation ID; no view was opened.');
    }
    const workspace = Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : (input.cwd ?? input.workspacePath);
    const cwd = validCwd(workspace) ? workspace : tmpdir();
    const res = await runOpen(['open', '--session', sessionId, '--harness', 'antigravity', ...(link ? ['--print'] : [])], cwd, 60_000);
    if (res.timedOut) return antigravityReply('Drishya took too long to open. Run `drishya open` with this session ID in a terminal to retry.');
    if (res.failed || res.status !== 0) return antigravityReply(whyFailed(res, 'Drishya could not open this Antigravity session. Check the installation and retry in a terminal.'));
    const pane = link ? linkFrom(res) : undefined;
    if (link) return antigravityReply(pane ? `Drishya: open this link within 60 seconds: ${pane}` : whyFailed(res, 'Drishya could not make a link for this session.'));
    if (openedSystemBrowser(res)) return antigravityReply('Opened this Antigravity session in your system browser.');
    const shown = linkFrom(res);
    return antigravityReply(shown ? `Drishya: open this link within 60 seconds: ${shown}` : whyFailed(res, 'Drishya could not open this Antigravity session.'));
  }

  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  const triggered = harness === 'codex' ? CODEX_TRIGGER.test(prompt) : prompt === '/drishya';
  if (!triggered) return '';
  // In an app with its own pane the hook starts no browser and steps aside: the `drishya` skill, which is what `/drishya` names
  // when nothing intercepts it, hands the link to the app's own browser pane. `--link` instead puts the link in this message.
  if (host.pane && !link) {
    // Model-free when a Drishya pane is connected: ask the running Drishya to switch its open panes to this session, and say it was
    // done. The reply carries nothing secret. With no pane connected (closed, never opened, or any trouble) the prompt goes through:
    // the skill has the model open a one-use link in the app's own Browser, the only case that costs a model turn. A tip to open the
    // pane by hand was tried and read as a failure (Yash, 11 Dec).
    const sid = input.session_id;
    if (typeof sid !== 'string' || !NATIVE_ID.test(sid) || !validCwd(input.cwd)) return '';
    // Only a pane of this hook's own app is switched (a Claude desktop prompt never moves a tab in the ChatGPT app): say which app.
    const app = paneHostOf(host);
    // With none connected, `--link-if-none` makes the one-use link in the same call, and the hook hands it to the model as context: the
    // model then needs only the one browser call (no command to run first). Without a link (any trouble) the skill runs the command.
    const res = await runOpen(['open', '--switch', ...(CONTEXT_HARNESSES.has(harness) ? ['--link-if-none'] : []), '--session', sid, '--harness', harness, ...(app ? ['--host', app] : [])], input.cwd, 60_000);
    if (switchedPanes(res) > 0) return blockReply('Opened in Drishya.');
    const pane = CONTEXT_HARNESSES.has(harness) ? linkFrom(res) : undefined;
    return pane ? contextReply(pane) : '';
  }
  const sessionId = input.session_id;
  const label = harness === 'codex' ? 'Codex' : 'Claude Code';
  if (typeof sessionId !== 'string' || !NATIVE_ID.test(sessionId)) {
    return blockReply(`Drishya needs the current ${label} session ID; no view was opened.`);
  }
  if (!validCwd(input.cwd)) {
    return blockReply('Drishya needs the current checkout directory; no view was opened.');
  }
  const app = paneHostOf(host);
  const res = await runOpen(['open', '--session', sessionId, '--harness', harness, ...(link ? ['--print'] : []), ...(link && app ? ['--host', app] : [])], input.cwd, 60_000);
  if (res.timedOut) return blockReply('Drishya took too long to open. Run drishya open with this session ID in a terminal to retry.');
  if (res.failed || res.status !== 0) return blockReply(whyFailed(res, 'Drishya could not open this session. Check the installation and retry in a terminal.'));
  if (link) {
    const pane = linkFrom(res);
    return blockReply(pane ? `Drishya: open this link within 60 seconds: ${pane}` : whyFailed(res, 'Drishya could not make a link for this session.'));
  }
  if (openedSystemBrowser(res)) return blockReply(`Opened this ${label} session in your system browser.`);
  // `drishya open` printed a link instead of opening a window (it judged this host to have a pane): say so, never claim a browser.
  const shown = linkFrom(res);
  return blockReply(shown ? `Drishya: open this link within 60 seconds: ${shown}` : whyFailed(res, 'Drishya could not open this session. Check the installation and retry in a terminal.'));
}

export function isHookHarness(value: unknown): value is HookHarness {
  return value === 'claude-code' || value === 'codex' || value === 'antigravity';
}

export async function runHookStdin(harness: HookHarness, runOpen: RunOpenFn, link = false): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  const out = await processHook(harness, Buffer.concat(chunks).toString('utf8'), runOpen, link);
  if (out) process.stdout.write(out);
}
