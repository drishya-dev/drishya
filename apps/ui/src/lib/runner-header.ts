/**
 * Antigravity's runner puts "Created At: …" and "Completed At: …" lines at the top of a tool result, and
 * a preview can repeat the pair. They describe the call, not what the tool returned, so readings hide them;
 * the recorded text (the Original view) keeps every line. Pure and deterministic: nothing is parsed into a time here.
 */
const HEADER = /^(Created At|Completed At):[^\S\r\n]*(\S.*?)[^\S\r\n]*$/;

export interface RunnerHeader {
  /** The first recorded values; later repeats are dropped from the reading, not from Original. */
  created?: string;
  completed?: string;
  /** Every leading header line, as recorded, in order. */
  lines: string[];
  /** The text after the header, without the blank lines that separated it. */
  body: string;
}

/** Split leading runner header lines (any number, repeated or not) from the text. Undefined when there are none. */
export function splitRunnerHeader(text: string): RunnerHeader | undefined {
  const rows = text.split(/\r?\n/);
  const lines: string[] = [];
  let created: string | undefined, completed: string | undefined;
  let i = 0;
  for (; i < rows.length; i++) {
    const row = rows[i]!;
    const match = HEADER.exec(row);
    if (match) {
      lines.push(row);
      if (match[1] === 'Created At') created ??= match[2]; else completed ??= match[2];
      continue;
    }
    // A blank line only counts as part of the header when another header line follows it.
    if (!row.trim() && lines.length) {
      let next = i + 1;
      while (next < rows.length && !rows[next]!.trim()) next++;
      if (next < rows.length && HEADER.test(rows[next]!)) { i = next - 1; continue; }
    }
    break;
  }
  if (!lines.length) return undefined;
  while (i < rows.length && !rows[i]!.trim()) i++;
  return { ...(created !== undefined ? { created } : {}), ...(completed !== undefined ? { completed } : {}), lines, body: rows.slice(i).join('\n') };
}
