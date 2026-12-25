// Made-up secrets for the tests that shorten text. `from` is where the secret itself starts, after its label.
const body = 'Zq7Rk2Lm9Xw4Tn6Vb1Yc8Hd3Jf5Gp0Sa7Ue2Io';
export const CUT_SECRETS: { name: string; text: string; from: number }[] = [
  { name: 'bearer', text: `Bearer ${body}`, from: 7 },
  { name: 'KEY = value', text: `API_KEY = ${body}`, from: 10 },
  { name: 'KEY="value"', text: `API_KEY="${body}"`, from: 9 },
  { name: 'ghp_', text: `ghp_${body.slice(0, 36)}`, from: 4 },
  { name: 'JWT', text: `eyJ${body.slice(0, 20)}.eyJ${body.slice(3, 25)}.${body.slice(5, 35)}`, from: 3 },
  { name: 'password in a URL', text: `https://builder:${body}@example.invalid/x`, from: 16 },
];

/** Text whose character `limit` falls after `keep` characters of the secret, with more text behind it. */
export function cutAt(secret: { text: string; from: number }, keep: number, limit: number): string {
  const lead = 'word '.repeat(Math.ceil(limit / 5)).slice(0, limit - secret.from - keep - 1) + ' ';
  return `${lead}${secret.text} and then more words follow.`;
}

/** Every secret, cut after 6, 12, 21 and 34 of its characters: too short for most rules, and nearly whole. */
export const SECRET_CUTS = CUT_SECRETS.flatMap((secret) => [6, 12, 21, 34].map((keep) => ({ name: `${secret.name}, ${keep} characters in`, secret, keep, head: secret.text.slice(secret.from, secret.from + 6) })));
