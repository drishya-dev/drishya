// Classifying shell commands into read / search / test. A deterministic rule over the captured
// command text — always labelled derived, never presented as the harness's own statement.

import { firstShellSegment, isTestCommand } from './tests.ts';

export type ShellClass =
  | { kind: 'test' }
  | { kind: 'read'; path: string; start?: number; end?: number; /** The command itself asks for a printed line-number column (nl, cat -n, bat -n). */ numbered?: true }
  | { kind: 'search'; query: string; path?: string }
  | { kind: 'shell' };

export const SHELL_RULE = 'shell-classify-v1';

/** Split on whitespace, honouring simple quotes and keeping each argument's original spelling. */
function words(cmd: string): string[] | undefined {
  const out: string[] = [];
  let i = 0;
  while (i < cmd.length) {
    const char = cmd[i]!;
    if (/\s/.test(char)) { i++; continue; }
    if (char === '"' || char === "'") {
      const start = ++i;
      while (i < cmd.length && cmd[i] !== char) {
        if (cmd[i] === '\\' && char === '"') i++;
        i++;
      }
      // The boundary scan treats doubled quotes as one argument, but the spelling varies by shell.
      if (i >= cmd.length || cmd[i + 1] === char) return undefined;
      out.push(cmd.slice(start, i++));
    } else {
      const start = i++;
      while (i < cmd.length && !/\s/.test(cmd[i]!)) i++;
      out.push(cmd.slice(start, i));
    }
  }
  return out;
}

function head(cmd: string): ReturnType<typeof firstShellSegment> {
  const trimmed = cmd.trim();
  // `cd dir && cmd` is common in agent shells; the interesting part follows.
  const cd = /^cd\s+("[^"]+"|'[^']+'|\S+)\s*(&&|;)\s*/.exec(trimmed);
  return firstShellSegment(trimmed.slice(cd?.[0].length ?? 0));
}

/** Only commands that were asked to number their output may have a number column stripped from it. */
function printsLineNumbers(bin: string, args: string[]): boolean {
  if (bin === 'nl') return true;
  if (bin === 'cat' || bin === 'type') return args.some((a) => a === '--number' || a === '--number-nonblank' || /^-[a-zA-Z]*[nb][a-zA-Z]*$/.test(a));
  if (bin === 'bat') return args.some((a) => a === '-n' || a === '--number' || /^--style=.*(?:numbers|full)/.test(a));
  return false;
}

const HARNESS_CWD_NOTE = /^Shell cwd was reset to /;

const NUMBER_COLUMNS = [
  /^\s*(\d+)\t(.*)$/, // cat -n, nl
  /^\s*(\d+) │ ?(.*)$/, // bat
  /^\s*(\d+): ?(.*)$/, // "12: text"
];

/**
 * Remove a printed line-number column from a command's output, only when it is unambiguous: every line
 * matches one and the same column shape and the numbers count up by one. Anything else is returned as
 * undefined and left exactly as captured. The numbers give the first source line.
 */
export function stripPrintedLineNumbers(text: string): { content: string; start: number } | undefined {
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
  // Claude Code's Bash tool appends this note after a command that moved the cwd; it is not file text.
  if (HARNESS_CWD_NOTE.test(lines.at(-1) ?? '')) lines.pop();
  for (const column of NUMBER_COLUMNS) {
    const first = column.exec(lines[0] ?? '');
    if (!first) continue;
    const start = Number(first[1]);
    const out: string[] = [];
    let ok = true;
    for (let i = 0; i < lines.length; i++) {
      const m = column.exec(lines[i]!);
      if (!m || Number(m[1]) !== start + i) { ok = false; break; }
      out.push(m[2]!);
    }
    if (ok) return { content: out.join('\n'), start };
  }
  return undefined;
}

export function classifyShell(command: string): ShellClass {
  if (isTestCommand(command)) return { kind: 'test' };
  const { text: h, allowRead, multiline } = head(command);
  if (multiline) return { kind: 'shell' };
  const w = words(h);
  if (!w) return { kind: 'shell' };
  const bin = (w[0] ?? '').split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, '');
  const args = w.slice(1);
  const positional = args.filter((a) => !a.startsWith('-'));

  if (allowRead && (bin === 'cat' || bin === 'type' || bin === 'get-content' || bin === 'gc' || bin === 'nl' || bin === 'bat') && positional.length === 1) {
    return { kind: 'read', path: positional[0]!, ...(printsLineNumbers(bin, args) ? { numbered: true as const } : {}) };
  }
  if (allowRead && bin === 'sed' && args[0] === '-n') {
    const range = /^'?(\d+),(\d+)p'?$/.exec(args[1] ?? '');
    const file = args[2];
    if (range && file && args.length === 3) return { kind: 'read', path: file, start: Number(range[1]), end: Number(range[2]) };
  }
  if (allowRead && (bin === 'head' || bin === 'tail') && positional.length >= 1) {
    const file = positional.at(-1)!;
    if (!/^\d+$/.test(file)) {
      const n = Number(/-n\s*(\d+)|-(\d+)/.exec(h)?.slice(1).find(Boolean) ?? 10);
      return bin === 'head' ? { kind: 'read', path: file, start: 1, end: n } : { kind: 'read', path: file };
    }
  }
  if (bin === 'rg' || bin === 'grep' || bin === 'ag' || bin === 'ack' || bin === 'findstr' || bin === 'select-string' || (bin === 'git' && args[0] === 'grep')) {
    const a = bin === 'git' ? positional.slice(1) : positional;
    // `rg --files` lists files; there is no query.
    if (args.includes('--files')) return { kind: 'search', query: '--files', path: a[0] };
    const patFlag = args.findIndex((x) => x === '-e' || x === '--regexp' || x === '-Pattern');
    const query = patFlag >= 0 ? args[patFlag + 1] : a[0];
    if (query) return { kind: 'search', query, path: patFlag >= 0 ? a[0] : a[1] };
  }
  if ((bin === 'fd' || bin === 'find') && positional.length) return { kind: 'search', query: positional.join(' ') };
  return { kind: 'shell' };
}

/** Parse "path:line:text" or "path:text" hit lines from search output. */
/**
 * A text-parsed search hit is registered as a file only if it could be one (BUG-8). Everything before `:NN:` used to
 * count as a path, so a grep over test output (`ok 146 tests/a.spec.ts:12:1 › title`, `[270/408] tests/a.spec.ts:…`,
 * `1) tests/a.spec.ts:…`) invented files and folders. A relative path has no whitespace; an absolute path may.
 */
export function plausibleHitPath(path: string): boolean {
  const p = path.trim();
  if (!p || p !== path) return false;
  if (/^(?:[a-zA-Z]:[\\/]|[\\/]|~[\\/])/.test(p)) return !/[\r\n\t]/.test(p);
  return !/\s/.test(p);
}

export function parseHitLines(output: string, max = 200): { path: string; line?: number; text?: string }[] {
  const hits: { path: string; line?: number; text?: string }[] = [];
  for (const raw of output.split('\n')) {
    if (hits.length >= max) break;
    const l = raw.replace(/\r$/, '');
    if (!l.trim()) continue;
    // Windows drive letters contain a colon; match it as part of the path.
    const m = /^((?:[a-zA-Z]:)?[^:\n]+?):(\d+):(?:\d+:)?(.*)$/.exec(l);
    if (m) hits.push({ path: m[1]!, line: Number(m[2]), text: m[3]!.slice(0, 400) });
    else if (/^[\w./\\-]+\.\w+$/.test(l.trim())) hits.push({ path: l.trim() });
  }
  return hits;
}
