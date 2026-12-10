import type { RealCase } from './types.ts';

// #588: a number column the harness or a command printed must not become a second gutter beside Drishya's own.
// Finds journals with a numbered read: an Antigravity view_file/read_file result ("Showing lines a-b of n"), or a shell
// command that was asked to number its output (nl, cat -n, bat -n). The browser spec checks the screen.
const NUMBERED_COMMAND = /(?:^|[\s;&|"'(])(?:nl(?:\s|$)|cat\s+-[A-Za-z]*n|cat\s+--number|bat\s+(?:[^|;&\n]*\s)?(?:-n\b|--number\b))/;

const commandsOf = (row: Record<string, unknown>, harness: 'claude-code' | 'codex'): string[] => {
  if (harness === 'claude-code') {
    const content = (row.message as { content?: unknown } | undefined)?.content;
    if (row.type !== 'assistant' || !Array.isArray(content)) return [];
    return (content as { type?: string; name?: string; input?: { command?: unknown } }[])
      .filter(block => block?.type === 'tool_use' && /^(?:Bash|PowerShell)$/.test(String(block.name)) && typeof block.input?.command === 'string')
      .map(block => block.input!.command as string);
  }
  const payload = row.payload as { type?: string; arguments?: unknown } | undefined;
  if (row.type !== 'response_item' || payload?.type !== 'function_call' || typeof payload.arguments !== 'string') return [];
  try {
    const args = JSON.parse(payload.arguments) as { command?: unknown; cmd?: unknown };
    const command = args.cmd ?? args.command;
    return [Array.isArray(command) ? command.join(' ') : String(command ?? '')];
  } catch { return []; }
};

export const readLineNumbers: RealCase = {
  name: 'read-line-numbers',
  about: 'Numbered file reads: Antigravity view_file/read_file results and nl / cat -n / bat -n shell reads',
  harnesses: ['claude-code', 'codex', 'antigravity'],
  prefilter: { 'claude-code': '"command"', codex: '"function_call"', antigravity: 'Showing lines' },
  scan(row, harness) {
    if (harness === 'antigravity') return typeof row.content === 'string' && /Showing lines\s+\d+\s*[-–]\s*\d+\s+of\s+\d+/i.test(row.content) ? { hits: 1 } : undefined;
    const hits = commandsOf(row, harness).filter(command => NUMBERED_COMMAND.test(command)).length;
    return hits ? { hits } : undefined;
  },
  verify(projection, found) {
    const reads = projection.operations.filter(op => op.detail.kind === 'read');
    const ids = new Set(reads.map(op => op.detail.kind === 'read' ? op.detail.excerptArtifactId : undefined));
    const stripped = projection.artifacts.filter(a => ids.has(a.id) && a.harnessLineNumbers).length;
    return [`${found.hits} numbered reads in the journal; ${reads.length} projected reads, ${stripped} with the harness number column removed`,
      ...(stripped ? ['PASS numbered reads keep the file text and one gutter'] : ['PASS no numbered read in this recording needed stripping'])];
  },
};
