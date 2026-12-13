// #598: the local commands' side of the control routes. Every request goes to 127.0.0.1 and carries a fresh one-use claim
// written in the data folder of the instance being asked; nothing else identifies the asker. The claim is sent only to a
// listener that has proved it serves that folder (instance-proof.ts).

import { existsSync } from 'node:fs';
import { createControlClaim } from './claim.ts';
import { CONTROL_PROOF_ROUTE, provenConnection, type Connection } from './instance-proof.ts';

export interface Reply { status: number; body: unknown }

export async function askInstance(home: string, port: number, path: string, fields: Record<string, string> = {}, timeoutMs = 5_000): Promise<Reply | undefined> {
  let claim: Awaited<ReturnType<typeof createControlClaim>>;
  if (!existsSync(home)) return undefined; // never re-create a folder someone removed
  try { claim = await createControlClaim(home, port); } catch { return undefined; }
  let connection: Connection | undefined;
  try {
    const body = JSON.stringify({ ...fields, claim: claim.nonce });
    connection = await provenConnection(home, port, timeoutMs, CONTROL_PROOF_ROUTE).catch(() => undefined);
    if (connection?.state !== 'proven') return undefined;
    const proven = connection;
    return await new Promise<Reply | undefined>((done) => {
      const timer = setTimeout(() => { req.destroy(); finish(undefined); }, timeoutMs);
      const finish = (reply: Reply | undefined) => { clearTimeout(timer); done(reply); };
      const req = proven.send(path, body, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => { size += c.length; if (size > 1024 * 1024) req.destroy(); else chunks.push(c); });
        res.on('end', () => {
          let parsed: unknown;
          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not ours */ }
          finish({ status: res.statusCode ?? 0, body: parsed });
        });
        res.on('error', () => finish(undefined));
      });
      req.on('error', () => finish(undefined));
    });
  } finally {
    if (connection?.state === 'proven') connection.close();
    await claim.dispose().catch(() => undefined);
  }
}
