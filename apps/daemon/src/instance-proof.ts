// A local command asks the running Drishya for things by sending it a one-use claim. The port it sends to comes from a
// record on disk, and after that Drishya dies another account on this computer can listen there. So the listener first
// proves it is this folder's Drishya, and only the proven connection carries the claim.
//
// The proof is an HMAC over the launcher's fresh nonce and the port, keyed by a secret in the owner-only folder. The port
// is in it so that a listener on a stale port cannot pass the question on to the real Drishya on another port.

import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {link, rm, writeFile} from 'node:fs/promises';
import {Agent, request, type ClientRequest, type IncomingMessage} from 'node:http';
import type {Socket} from 'node:net';
import {join} from 'node:path';
import {EmbedError} from './embed-launch.ts';
import {privateDirectory} from './embed-private.ts';

/** Launchers prove over the first, which counts as a request (the worker stays up for them). `ps` and `stop` use the second. */
export const PROOF_ROUTE = '/v1/proof', CONTROL_PROOF_ROUTE = '/v1/control/proof';

const NONCE = /^[a-f0-9]{64}$/;
const keyPath = (home: string) => join(home, 'embed-discovery', 'instance.key');
const mac = (key: Buffer, port: number, nonce: string) => createHmac('sha256', key).update(`drishya-instance-v1\n${port}\n${nonce}`).digest('hex');

// Read synchronously: a busy process queues asynchronous file reads behind its other work, and a proof should be answered
// as soon as the process can answer anything.
function readKey(home: string): Buffer | undefined {
  try {
    const hex = readFileSync(keyPath(home), 'utf8');
    return NONCE.test(hex) ? Buffer.from(hex, 'hex') : undefined;
  } catch {return undefined;}
}

/** The folder's secret, made on first use. Only a launcher makes it: an unauthenticated request never writes anything. */
export async function instanceKey(home: string): Promise<Buffer> {
  await privateDirectory(home);
  const existing = readKey(home);
  if (existing) return existing;
  const path = keyPath(home), temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, randomBytes(32).toString('hex'), {flag: 'wx', mode: 0o600});
  // Linked into place whole, and the first of two launchers wins.
  try {await link(temporary, path);}
  catch (error) {if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;}
  finally {await rm(temporary, {force: true});}
  const made = readKey(home);
  if (!made) throw new EmbedError('DISCOVERY_UNSAFE', 'instance key unreadable');
  return made;
}

/** The running side: the answer to a launcher's nonce, for the port this server really listens on. */
export async function instanceProof(home: string, port: number, nonce: unknown): Promise<string | undefined> {
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) return undefined;
  const key = readKey(home);
  return key ? mac(key, port, nonce) : undefined;
}

export interface Proven {
  state: 'proven';
  /** A POST on the very connection that proved itself. If that connection is gone, nothing is sent and the request fails. */
  send(path: string, body: string, onResponse: (response: IncomingMessage) => void): ClientRequest;
  close(): void;
}
/** `refused`: nothing listens. `unproven`: something answers but is not shown to be this folder's Drishya. */
export type Connection = Proven | {state: 'refused' | 'unproven' | 'unresponsive'};

export async function provenConnection(home: string, port: number, timeoutMs: number, route: string = PROOF_ROUTE): Promise<Connection> {
  const key = await instanceKey(home);
  const nonce = randomBytes(32).toString('hex');
  const agent = new Agent({keepAlive: true, maxSockets: 1});
  let socket: Socket | undefined;
  const state = await new Promise<Connection['state']>(resolve => {
    const req = request({host: '127.0.0.1', port, path: `${route}?nonce=${nonce}`, method: 'GET', agent}, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {size += chunk.length; if (size > 4096) {done('unproven'); req.destroy();} else chunks.push(chunk);});
      res.on('end', () => {
        let proof: unknown;
        try {proof = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as {proof?: unknown}).proof;} catch { /* not ours */ }
        done(res.statusCode === 200 && typeof proof === 'string' && NONCE.test(proof)
          && timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(mac(key, port, nonce), 'hex')) ? 'proven' : 'unproven');
      });
      res.on('error', () => done('unresponsive'));
    });
    const timer = setTimeout(() => {done('unresponsive'); req.destroy();}, timeoutMs);
    const done = (value: Connection['state']) => {clearTimeout(timer); resolve(value);};
    req.on('socket', used => {socket = used;});
    req.on('error', (error: NodeJS.ErrnoException) => done(error.code === 'ECONNREFUSED' ? 'refused' : 'unresponsive'));
    req.end();
  });
  if (state !== 'proven') {agent.destroy(); return {state};}
  return {
    state,
    send(path, body, onResponse) {
      const req = request({host: '127.0.0.1', port, path, method: 'POST', agent,
        headers: {'content-type': 'application/json', 'content-length': Buffer.byteLength(body)}}, onResponse);
      // Nothing is written until the connection is known to be the one that answered: whoever takes the port afterwards
      // would be a new connection, and gets no byte of the claim.
      req.on('socket', used => {if (used === socket && !used.destroyed) req.end(body); else req.destroy(new Error('the proven connection closed'));});
      return req;
    },
    close: () => agent.destroy(),
  };
}
