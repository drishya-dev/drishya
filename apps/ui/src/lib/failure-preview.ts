/** A line that opens on the error or the failing test. It wins over one that only mentions a failure, such as the
 *  runtime's own `triggerUncaughtException(` source line, which Node prints before the error. */
const opens = /^\s*(?:(?:Uncaught )?[\w.]*(?:Error|Exception)(?: \[\w+\])?:|Traceback \(|not ok \d|[✖✕×✗]\s|FAIL\s|--- FAIL|fatal:|error(?:\[\w+\])?:)|\berror TS\d/;
const mentions = /(?:\b(?:[a-z]*error|failed|failure|[a-z]*exception|traceback|panic|fatal)\b|✕|✖|FAIL\s)/i;
/** The harness's own line for a failed command. It repeats the status and says nothing about the cause. */
const exitLine = /^\s*(?:Error:\s*)?(?:Process )?exit(?:ed)?(?: with)? code:? -?\d+\s*$/i;
/** A passed test may have "error" in its name, and a zero total is not a failure. */
const passed = /^\s*(?:ok \d|[✓✔√]\s|PASS\s)/;
const zero = /\b(?:0|no) (?:errors?|failed|failures?)\b/gi;

/** Select actual captured error lines; never manufacture a diagnosis. */
export function failurePreview(text: string) {
  const lines = text.replace(/\n$/, '').split('\n');
  const plain = lines.map(line => line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''));
  const find = (kind: RegExp) => plain.findIndex(line => !exitLine.test(line) && !passed.test(line) && kind.test(line.replace(zero, '')));
  const opening = find(opens), at = opening < 0 ? find(mentions) : opening;
  if (at < 0) return undefined;
  // The line before can name the file. A card shows only a few lines, so one that says nothing is left out.
  const before = plain[at - 1];
  let start = before?.trim() && !exitLine.test(before) && !passed.test(before) ? at - 1 : at, end = Math.min(lines.length, at + 5);
  if (/^\s*Traceback \(/.test(plain[at]!)) {
    // Python prints the error itself last, after the frames, which are indented further than the heading.
    const heading = plain.findLastIndex(line => /^\s*Traceback \(/.test(line)), indent = plain[heading]!.search(/\S/);
    const last = plain.findIndex((line, n) => n > heading && line.trim() !== '' && line.search(/\S/) <= indent);
    if (last > 0) { start = Math.max(heading, last - 3); end = Math.min(lines.length, last + 2); }
  }
  return { text: lines.slice(start, end).join('\n'), start: start + 1, end, total: lines.length };
}
