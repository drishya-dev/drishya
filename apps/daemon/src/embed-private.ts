import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomBytes} from 'node:crypto';
import {mkdir, lstat, readFile, readdir, rm, chmod, writeFile, stat} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {EmbedError} from './embed-launch.ts';

const run = promisify(execFile);
const system32 = (exe: string) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe);
/** A short, content-free reason for a failed ACL step: the step and an exit code or error code only. */
function stepFailure(step: string, error: unknown): EmbedError {
  const e = error as {code?: unknown; killed?: unknown; signal?: unknown};
  const why = e?.killed || e?.signal === 'SIGTERM' ? 'timeout' : typeof e?.code === 'number' ? `exit ${e.code}` : typeof e?.code === 'string' ? e.code : 'failed';
  return new EmbedError('DISCOVERY_UNSAFE', `${step}: ${why}`);
}
/** SDDL's two-letter names for well-known accounts, as icacls needs a SID to remove one. */
const SDDL_ALIASES: Record<string, string> = {
  SY: 'S-1-5-18', BA: 'S-1-5-32-544', BU: 'S-1-5-32-545', BG: 'S-1-5-32-546', PU: 'S-1-5-32-547', AU: 'S-1-5-11', WD: 'S-1-1-0',
  CO: 'S-1-3-0', CG: 'S-1-3-1', OW: 'S-1-3-4', AN: 'S-1-5-7', IU: 'S-1-5-4', NU: 'S-1-5-2', SU: 'S-1-5-6', NS: 'S-1-5-20',
  LS: 'S-1-5-19', RC: 'S-1-5-12', AC: 'S-1-15-2-1', PS: 'S-1-5-10', ED: 'S-1-5-9', RD: 'S-1-5-32-555', RU: 'S-1-5-32-554',
  NO: 'S-1-5-32-556', MU: 'S-1-5-32-558', LU: 'S-1-5-32-559', IS: 'S-1-5-32-568', CY: 'S-1-5-32-569', ER: 'S-1-5-32-573',
  HA: 'S-1-5-32-578', AA: 'S-1-5-32-579', RM: 'S-1-5-32-580', SO: 'S-1-5-32-549', PO: 'S-1-5-32-550', BO: 'S-1-5-32-551',
  RE: 'S-1-5-32-552', AO: 'S-1-5-32-548', OI: 'S-1-5-32-575', ME: 'S-1-16-8192', HI: 'S-1-16-12288', SI: 'S-1-16-16384',
  LW: 'S-1-16-4096', WR: 'S-1-5-33', AS: 'S-1-18-1', SS: 'S-1-18-2',
};
/**
 * Aliases relative to an account domain, written instead of the full SID. `LA` is the built-in Administrator (RID 500):
 * when the process runs as that account (a hosted Windows runner does), SDDL names this very user `LA`. They are resolved
 * against the user's own domain; an account in another domain then simply does not match and is removed or refused.
 */
const DOMAIN_ALIASES: Record<string, number> = {
  LA: 500, LG: 501, DA: 512, DU: 513, DG: 514, DC: 515, DD: 516, CA: 517, SA: 518, EA: 519, PA: 520, RS: 553, CN: 522, AP: 525, KA: 526, EK: 527, RO: 498,
};
/** The full SID an SDDL trustee names, or undefined for an alias we do not know (then the caller fails closed). */
function trusteeSid(trustee: string, sid: string): string | undefined {
  if (/^S-1-[0-9-]+$/.test(trustee)) return trustee;
  if (SDDL_ALIASES[trustee]) return SDDL_ALIASES[trustee];
  const rid = DOMAIN_ALIASES[trustee];
  const domain = /^(S-1-5-21-\d+-\d+-\d+)-\d+$/.exec(sid)?.[1];
  return rid !== undefined && domain ? `${domain}-${rid}` : undefined;
}
const sddlAces = (sddl: string) => {
  const dacl = /D:([A-Z]*)((?:\([^)]*\))*)/.exec(sddl);
  return dacl ? {flags: dacl[1]!, aces: [...dacl[2]!.matchAll(/\(([^)]*)\)/g)].map(m => m[1]!.split(';'))} : undefined;
};
/**
 * Whether an SDDL string's DACL is protected (no inheritance) and holds only allow entries for `sid`. Pure, for tests.
 * Returns a printable reason when it is not.
 */
export function privateDacl(sddl: string, sid: string): string | undefined {
  const dacl = sddlAces(sddl);
  if (!dacl) return 'verify: no DACL';
  if (!dacl.flags.includes('P')) return 'verify: inheritance not removed';
  const unknown = dacl.aces.map(ace => ace[5] ?? '').find(trustee => !trusteeSid(trustee, sid));
  if (unknown !== undefined) return `verify: unknown account alias ${/^[A-Z]{2}$/.test(unknown) ? unknown : '(other)'}`;
  if (!dacl.aces.length || dacl.aces.some(ace => ace[0] !== 'A' || trusteeSid(ace[5]!, sid) !== sid)) return `verify: ${dacl.aces.length} entries not only this user`;
  return undefined;
}
/**
 * The full SIDs other than `sid` named in a DACL. An unknown alias is returned as is (two capital letters), so the caller
 * refuses it rather than guess.
 */
export function otherSids(sddl: string, sid: string): string[] {
  return [...new Set((sddlAces(sddl)?.aces ?? []).map(ace => ace[5] ?? '').map(trustee => trusteeSid(trustee, sid) ?? trustee).filter(who => who !== sid))];
}
/**
 * Windows: the discovery folder is readable by the current user only. Built-in `whoami` and `icacls`, by absolute System32
 * path, plus a fixed encoded PowerShell script calling .NET Directory.SetAccessControl. Paths
 * travel only as argv/environment values, with no shell or script interpolation.
 *
 * Inheritance is removed and the DACL is replaced with one allow rule for the current user. Removing inheritance alone is not enough: a
 * folder made under a parent with no inheritable entries (a hosted CI runner's temp folder) gets the process token's
 * default DACL, SYSTEM and Administrators, as explicit entries. (`icacls /restore` would replace the DACL in one step but
 * needs the restore privilege.) The result is read back as SDDL, which is not localized, and anything but one protected
 * allow entry for this user fails closed. PowerShell startup is bounded to 30 seconds and failures
 * report the fixed step name and error code only.
 */
async function restrictWindowsDirectory(directory: string): Promise<void> {
  const options = {windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024};
  const who = await run(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options).catch(e => {throw stepFailure('whoami', e);});
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(who.stdout.trim())?.[1];
  if (!sid) throw new EmbedError('DISCOVERY_UNSAFE', 'whoami: no user SID');
  const icacls = system32('icacls.exe');
  const read = async (step: string) => {
    // icacls' /save writes the folder's SDDL in UTF-16LE. The file sits beside the folder, never inside it.
    const saved = join(dirname(directory), `.drishya-acl-${randomBytes(6).toString('hex')}.tmp`);
    try {
      await run(icacls, [directory, '/save', saved, '/q'], options).catch(e => {throw stepFailure(step, e);});
      return (await readFile(saved)).toString('utf16le');
    } finally {await rm(saved, {force: true});}
  };
  // No `/reset` first: a change propagates to existing entry files, and a reset would briefly widen them.
  await run(icacls, [directory, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '/q'], options).catch(e => {throw stepFailure('icacls grant', e);});
  // icacls /remove resolves even numeric SIDs and fails with 1332 for deleted accounts.
  // Replace the DACL in one OS operation instead; no account-name lookup or widened intermediate ACL.
  const script = `$ErrorActionPreference = 'Stop'
$directory = $env:DRISHYA_ACL_DIRECTORY
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object System.Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$acl.AddAccessRule($rule)
[System.IO.Directory]::SetAccessControl($directory, $acl)`;
  await run(system32('WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    {...options, env: {...process.env, DRISHYA_ACL_DIRECTORY: directory}}).catch(e => {throw stepFailure('set DACL', e);});
  const reason = privateDacl(await read('icacls verify'), sid);
  if (reason) throw new EmbedError('DISCOVERY_UNSAFE', reason);
}

/**
 * The folder that holds one-use claim files, readable by the current user only. It holds no credential at rest: a claim
 * file exists for the seconds between a launcher creating it and the running Drishya consuming it.
 * Windows restricts the DACL once and leaves a marker, so a warm launch does not pay for PowerShell again.
 */
export async function privateDirectory(home: string): Promise<string> {
  const directory = join(home, 'embed-discovery');
  await mkdir(directory, {recursive: true, mode: 0o700});
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new EmbedError('DISCOVERY_UNSAFE');
  if (process.platform === 'win32') {
    const marker = join(directory, '.private-v1');
    if (!(await stat(marker).then(i => i.isFile(), () => false))) {
      await restrictWindowsDirectory(directory);
      await writeFile(marker, '', {mode: 0o600});
    }
  } else {
    if (info.uid !== process.getuid?.()) throw new EmbedError('DISCOVERY_UNSAFE');
    await chmod(directory, 0o700);
  }
  return directory;
}

const CLAIM = /^[a-f0-9]{32}$/;
const CLAIM_MS = 30_000;
/**
 * A launcher proves it may use the running Drishya by creating a file in the private folder, which only this user can
 * do, and quoting its random name. The name is useless once used or after 30 seconds. Nothing a web page can reach
 * holds it, and nothing at rest names it.
 */
export async function createClaim(home: string): Promise<{nonce: string; release(): Promise<void>}> {
  const directory = await privateDirectory(home);
  await sweep(directory);
  const nonce = randomBytes(16).toString('hex');
  const path = join(directory, `claim-${nonce}`);
  await writeFile(path, '', {flag: 'wx', mode: 0o600});
  return {nonce, release: () => rm(path, {force: true})};
}
/** True exactly once per claim: deleting the file is the single, atomic consumption. */
export async function consumeClaim(home: string, nonce: unknown): Promise<boolean> {
  if (typeof nonce !== 'string' || !CLAIM.test(nonce)) return false;
  const path = join(home, 'embed-discovery', `claim-${nonce}`);
  try {
    const info = await lstat(path);
    if (!info.isFile() || Date.now() - info.mtimeMs > CLAIM_MS) {await rm(path, {force: true}); return false;}
    await rm(path); // a second concurrent consumer's removal fails: only one gets true
    return true;
  } catch {return false;}
}

/**
 * Leftovers: a claim whose launcher died before it could remove it, and the per-worker discovery files an earlier version
 * wrote here (the one instance record, serve.pid, replaced them). Only names this module and that version made are touched.
 */
async function sweep(directory: string): Promise<void> {
  for (const name of await readdir(directory).catch(() => [] as string[])) {
    const legacy = /^[a-f0-9]{32}\.json(?:\.tmp)?$/.test(name), claim = /^claim-[a-f0-9]{32}$/.test(name);
    if (!legacy && !claim) continue;
    const path = join(directory, name);
    const old = await lstat(path).then(i => Date.now() - i.mtimeMs > (claim ? 2 * CLAIM_MS : 60_000), () => false);
    if (old) await rm(path, {force: true});
  }
}
