// #598: how a local command proves to a running Drishya that it may ask it something. It creates a one-use file in that
// instance's data folder and sends the matching secret. The file is named by a hash of the secret and the port asked, so
// listing the folder is not enough, and a secret that reached the wrong listener is good for nothing else. A web page can
// neither write the folder nor read it.

import { createHash, randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ownedByUser } from './registry.ts';

const CLAIM_MS = 30_000;
const claimDir = (home: string) => join(home, 'control');
export const controlClaimPath = (home: string, port: number, nonce: string) => join(claimDir(home), `claim-${createHash('sha256').update(`${port}:${nonce}`).digest('hex')}`);

export async function createControlClaim(home: string, port: number): Promise<{ nonce: string; dispose: () => Promise<void> }> {
  await mkdir(claimDir(home), { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(claimDir(home), 0o700);
  const nonce = randomBytes(32).toString('hex');
  const path = controlClaimPath(home, port, nonce);
  await writeFile(path, '', { flag: 'wx', mode: 0o600 });
  return { nonce, dispose: () => rm(path, { force: true }) };
}

/** True once, for a claim made for this port under `home` in the last 30 seconds, in a folder only this user can write. */
export async function consumeControlClaim(home: string, port: number, nonce: unknown, now: () => number = Date.now): Promise<boolean> {
  if (typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce)) return false;
  try {
    if (!ownedByUser(await lstat(claimDir(home)))) return false;
    const info = await lstat(controlClaimPath(home, port, nonce));
    if (!info.isFile()) return false;
    await rm(controlClaimPath(home, port, nonce)); // without `force`: of two askers with one claim, only one removes it
    return now() - info.mtimeMs < CLAIM_MS;
  } catch {
    return false;
  }
}
