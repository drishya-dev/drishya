import { describe, expect, it } from 'vitest';
import { redactText, redactThenCut, sanitize } from '../src/index.ts';

// A passphrase is ordinary words with spaces. Every value here is invented.
const PHRASE = 'correct horse battery staple';
const MARK = '[REDACTED:secret-assignment]';

describe('a quoted secret with spaces in it', () => {
  it.each([
    ['a double-quoted assignment', `password="${PHRASE}"`, `password="${MARK}"`],
    ['single quotes', `DB_PASSWORD='${PHRASE}'`, `DB_PASSWORD='${MARK}'`],
    ['backticks', `const secret = \`${PHRASE}\`;`, `const secret = \`${MARK}\`;`],
    ['YAML', `db:\n  password: "${PHRASE}"\n  port: 5432`, `db:\n  password: "${MARK}"\n  port: 5432`],
    ['a quoted name', `{ "apiKey": "${PHRASE}", "n": 1 }x`, `{ "apiKey": "${MARK}", "n": 1 }x`],
    ['a comparison', `if (password === "${PHRASE}") {`, `if (password === "${MARK}") {`],
    ['Go', `token := "${PHRASE}"`, `token := "${MARK}"`],
    ['escaped quotes, as in a command inside JSON text', `bash -c "API_KEY=\\"${PHRASE}\\" run"`, `bash -c "API_KEY=\\"${MARK}\\" run"`],
    ['an escaped quote inside the value', `password="my \\"big\\" horse 42" next`, `password="${MARK}" next`],
    ['an apostrophe inside double quotes', `passphrase="don't tell the horse"`, `passphrase="${MARK}"`],
    ['Basic sign-in', `'Authorization': 'Basic aW52ZW50ZWQ6aW52ZW50ZWQ='`, `'Authorization': '${MARK}'`],
    ['several on one line', `password="${PHRASE}" secret="${PHRASE}"`, `password="${MARK}" secret="${MARK}"`],
    ['one word beside a reference', `password="\${USER} aB3dE5fG7hJ9kL2mN4pQ6rS8"`, `password="${MARK}"`],
    ['words beside a reference', `password="\${PREFIX} ${PHRASE}"`, `password="${MARK}"`],
  ])('is hidden in %s', (_, input, output) => {
    expect(redactText(input).text).toBe(output);
    expect(redactText(output).text, 'redacting twice changes nothing').toBe(output);
  });

  it('is counted under the rule that hides a secret after a name', () => {
    expect(redactText(`password="${PHRASE}"`).hits).toEqual([{ rule: 'secret-assignment', count: 1 }]);
    expect(redactText(`password="${PHRASE}" token=aB3dE5fG7hJ9kL2mN4pQ6rS8`).hits).toEqual([{ rule: 'secret-assignment', count: 2 }]);
  });

  it('is hidden in a captured command, and before text is shortened', () => {
    const command = `PGPASSWORD="${PHRASE}" psql -h db`;
    expect(JSON.stringify(sanitize({ tool: { input: { command } } }).value)).not.toContain('horse');
    for (let limit = 8; limit < command.length; limit++) expect(redactThenCut(command, limit)).not.toContain('correct');
  });
});

describe('text that only looks like a quoted secret is kept', () => {
  it.each([
    ['a name that merely contains the word', 'author: "Jane van der Berg", authors="two people", token_label="two words here"'],
    ['a form label', 'password: "Enter your password", confirmPassword: "Confirm new password"'],
    ['an error message', `password: 'Password must be at least 12 characters', token: "Invalid or missing token"`],
    ['a variable', 'token="Bearer ${TOKEN}" authorization: `Bearer ${await token()}` password="$DB_USER $DB_PASS"'],
    ['a command that reads it', 'PASSWORD="$(cat /run/secrets/db password)"'],
    ['a value already hidden', 'authorization: "Bearer [REDACTED:bearer]"'],
    ['a folder', 'PWD="/home/me/My Files" pwd="C:\\Users\\me\\My Files"'],
    ['text between two strings', `'password=' + first + '&token=' + second + ''`],
    ['a call between two strings', `text.includes('token='), kind: rule.test('x')`],
    ['a template that is mostly code', 'token = `${Math.round(count) / 10}k` secret=`${(await load() as { v?: string }).v ?? "none"} x`'],
    ['code in a sentence', 'Use the stop-parsing token: `git log --% --format=%H`'],
    ['a value on several lines', 'password="\nfirst line of text\nsecond line of text\n"'],
    ['prose', 'The password: it is asked for once, and "the rest is remembered".'],
  ])('%s', (_, input) => expect(redactText(input)).toEqual({ text: input, hits: [] }));
});

it('stays fast on text full of names and quotes that never close', () => {
  const inputs = ['password="'.repeat(40_000), 'token: "a b '.repeat(40_000), `secret${' '.repeat(400_000)}`, `password="${'\\'.repeat(400_000)}`, 'password\\"'.repeat(40_000)];
  for (const input of inputs) { const began = performance.now(); redactText(input); expect(performance.now() - began).toBeLessThan(3_000); }
});
