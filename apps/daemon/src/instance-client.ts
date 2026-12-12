// #598: the local commands' side of the control routes. Every request goes to 127.0.0.1 and carries a fresh one-use claim
// written in the data folder of the instance being asked; nothing else identifies the asker.

import { existsSync } from 'node:fs';
import { request } from 'node:http';
import { createControlClaim } from './claim.ts';

export interface Reply { status: number; body: unknown }

export async function askInstance(home: string, port: number, path: string, fields: Record<string, string> = {}, timeoutMs = 5_000): Promise<Reply | undefined> {
  let claim: Awaited<ReturnType<typeof createControlClaim>>;
  if (!existsSync(home)) return undefined; // never re-create a folder someone removed
  try { claim = await createControlClaim(home, port); } catch { return undefined; }
  try {
    const body = JSON.stringify({ ...fields, claim: claim.nonce });
    return await new Promise<Reply | undefined>((done) => {
      const req = request({ host: '127.0.0.1', port, path, method: 'POST', agent: false, timeout: timeoutMs,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => { size += c.length; if (size > 1024 * 1024) req.destroy(); else chunks.push(c); });
        res.on('end', () => {
          let parsed: unknown;
          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not ours */ }
          done({ status: res.statusCode ?? 0, body: parsed });
        });
        res.on('error', () => done(undefined));
      });
      req.on('timeout', () => { req.destroy(); done(undefined); });
      req.on('error', () => done(undefined));
      req.end(body);
    });
  } finally {
    await claim.dispose().catch(() => undefined);
  }
}
