// #598: `drishya ps` (also `status`, `top`) and `drishya stop`.

import { createInterface } from 'node:readline/promises';
import { NOTHING, psText, sessionKey, shortHome } from './ps.ts';
import { listInstances, matchInstances, matchSessions, samePath, targetOf, unfollow, type Instance } from './instances.ts';
import { describeStop, endInstance, stopInstance, type StopResult } from './stop.ts';
import { readRegistry } from './registry.ts';
import { isPidAlive } from './serve-lock.ts';
import { stoppedSession, watchInstances } from './top.ts';

export async function psCommand(home: string, options: { json?: boolean; watch?: boolean }) {
  // Without a terminal on both ends there is nothing to redraw and no key to read: print the table once.
  if (options.watch && !options.json && process.stdin.isTTY && process.stdout.isTTY) {
    return watchInstances({
      list: () => listInstances(home),
      stop: async (instance) => describeStop(await endInstance(targetOf(instance))),
      unfollow: async (instance, id) => (await unfollow(instance, id) ? stoppedSession(id) : `Could not stop following ${sessionKey(id)}.`),
    }, { input: process.stdin, output: process.stdout });
  }
  const instances = await listInstances(home);
  console.log(options.json ? JSON.stringify(instances) : psText(instances, { width: process.stdout.columns ?? 100, now: Date.now() }));
}

async function confirmed(question: string): Promise<boolean> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(es)?$/i.test((await terminal.question(`${question} [y/N] `)).trim()); }
  finally { terminal.close(); }
}

function report(results: StopResult[], json?: boolean) {
  console.log(json ? JSON.stringify(results) : results.map(describeStop).join('\n'));
  if (results.some((r) => r.status === 'failed')) process.exitCode = 1;
}

const fail = (message: string) => { console.error(message); process.exitCode = 1; };
const endAll = (instances: Instance[]) => Promise.all(instances.map((i) => endInstance(targetOf(i))));

export interface StopOptions { target?: string; session?: string; all?: boolean; yes?: boolean; json?: boolean }

export async function stopCommand(home: string, options: StopOptions) {
  if ([options.target, options.session, options.all].filter(Boolean).length > 1) return fail('Give one of: an id, port or folder; --session; or --all.');

  if (options.session) {
    const found = matchSessions(await listInstances(home), options.session);
    if (!found.length) return fail(`No running Drishya is following ${options.session}. See \`drishya ps\`.`);
    if (new Set(found.map((f) => f.session.id)).size > 1) return fail(`More than one followed session starts with ${options.session}. Give more of its id.`);
    // The same session may be followed by more than one instance; it stops in each.
    const results = await Promise.all(found.map(async ({ instance, session }) => ({ instance, session, stopped: await unfollow(instance, session.id) })));
    if (results.some((r) => !r.stopped)) process.exitCode = 1;
    console.log(options.json ? JSON.stringify(results.map((r) => ({ session: r.session.id, instance: r.instance.id, stopped: r.stopped })))
      : results.map(({ instance, session, stopped }) => (stopped ? `${stoppedSession(session.id)} (${instance.kind}, PID ${instance.pid}, ${shortHome(instance.home)})`
        : `Could not stop following ${sessionKey(session.id)} on PID ${instance.pid}.`)).join('\n'));
    return;
  }

  if (options.all) {
    const instances = await listInstances(home);
    if (!instances.length) return console.log(options.json ? '[]' : NOTHING);
    if (!options.yes) {
      if (!process.stdin.isTTY) return fail('Add --yes to stop every running Drishya without a prompt.');
      console.log(psText(instances, { width: process.stdout.columns ?? 100, now: Date.now() }));
      if (!(await confirmed(`Stop all ${instances.length} Drishya?`))) return console.log('Nothing was stopped.');
    }
    return report(await endAll(instances), options.json);
  }

  if (options.target) {
    const found = matchInstances(await listInstances(home), options.target);
    if (!found.length) return fail(`No running Drishya matches ${options.target}. See \`drishya ps\`.`);
    return report(await endAll(found), options.json);
  }

  // This data folder: the holder of its record, and any second instance listed for the same folder.
  const listed = readRegistry().filter((e) => samePath(e.home, home));
  const holder = await stopInstance(home);
  const rest = await endAll(listed.filter((e) => e.pid !== holder.pid && isPidAlive(e.pid)).map((e) => ({ ...e, state: 'running' as const, sessions: [] })));
  report(holder.status === 'none' && rest.length ? rest : [holder, ...rest], options.json);
  // Nothing here does not mean nothing anywhere: say so when another data folder has one.
  if (holder.status === 'none' && !rest.length && !options.json) {
    const elsewhere = readRegistry().filter((e) => isPidAlive(e.pid)).length;
    if (elsewhere) console.log(`Running on other data folders: ${elsewhere}. See them with \`drishya ps\`.`);
  }
}
