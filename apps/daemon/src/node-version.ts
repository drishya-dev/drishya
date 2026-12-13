// Imported before anything else by the CLI. On a Node older than 24, npm only warns
// (EBADENGINE) and installs Drishya anyway, and the daemon then fails somewhere deep with an
// error that says nothing about the cause. Stop first, with one message that says what to run.
// Keep this file to syntax that Node 14 can parse: it must run before the Node check passes.

export const MINIMUM_NODE_MAJOR = 24;

const RUNNERS: { name: string; present: (env: Record<string, string | undefined>) => boolean; command: (args: string) => string }[] = [
  { name: 'Volta', present: (env) => !!env.VOLTA_HOME, command: (args) => `volta run --node 24 npx drishya ${args}` },
  { name: 'mise', present: (env) => !!(env.MISE_SHELL || env.MISE_DATA_DIR), command: (args) => `mise x node@24 -- npx drishya ${args}` },
  { name: 'fnm', present: (env) => !!(env.FNM_DIR || env.FNM_MULTISHELL_PATH), command: (args) => `fnm install 24 && fnm exec --using=24 npx drishya ${args}` },
  // nvm for Windows has no `exec`; only the POSIX nvm (NVM_DIR) can run one command on another version.
  { name: 'nvm', present: (env) => !!env.NVM_DIR && !env.NVM_HOME, command: (args) => `nvm install 24 && nvm exec 24 npx drishya ${args}` },
];

function quote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `"${arg.replace(/(["\\$`])/g, '\\$1')}"`;
}

/** The message to print when `version` is too old, or null when it is new enough. Pure, for tests. */
export function nodeVersionProblem(version: string, env: Record<string, string | undefined>, args: string[]): string | null {
  const major = Number(/^v?(\d+)\./.exec(version)?.[1]);
  if (!Number.isFinite(major) || major >= MINIMUM_NODE_MAJOR) return null;
  const rest = args.length ? args.map(quote).join(' ') : 'serve';
  const found = RUNNERS.filter((runner) => runner.present(env));
  const lines = [`Drishya needs Node.js ${MINIMUM_NODE_MAJOR} or newer; this is Node.js ${version.replace(/^v/, '')}.`, ''];
  if (found.length) {
    lines.push(`Run it on Node 24 with ${found[0]!.name}, without changing your global Node version:`, `  ${found[0]!.command(rest)}`);
  } else {
    lines.push('Run it on Node 24 without changing your global Node version, with any of:');
    for (const runner of RUNNERS) lines.push(`  ${runner.command(rest)}`);
  }
  lines.push('', 'Or install Node.js 24 or newer from https://nodejs.org');
  return lines.join('\n');
}

const problem = nodeVersionProblem(process.version, process.env, process.argv.slice(2));
if (problem) {
  console.error(problem);
  process.exit(1);
}
