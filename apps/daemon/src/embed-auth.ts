// Launch credentials never leave this in-memory owner except via the private launcher channel.
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import type {PaneHost} from './embed-host.ts';

const digest = (value: string) => createHash('sha256').update(value).digest();
export class EmbedCodes {
  private readonly codes = new Map<string, {recordingId: string; expires: number; host?: PaneHost}>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) {this.now = now;}
  /** `host` is the app the launcher that asked for this link runs in; it is kept here, never in the link, so a page cannot choose it. */
  mint(recordingId: string, host?: PaneHost): string {
    const code = randomBytes(32).toString('base64url');
    for (const [key, entry] of this.codes) if (entry.expires <= this.now()) this.codes.delete(key);
    while (this.codes.size >= 32) this.codes.delete(this.codes.keys().next().value!);
    this.codes.set(digest(code).toString('hex'), {recordingId, expires: this.now() + 60_000, ...(host ? {host} : {})});
    return code;
  }
  /** The code's pane host (if its launcher named one) when it is good, once; undefined when it is not. */
  consume(code: string, recordingId: string): {host?: PaneHost} | undefined {
    if (!/^[A-Za-z0-9_-]{43}$/.test(code)) return undefined;
    const supplied = digest(code);
    // Compare fixed-length digests; never compare raw credentials or log failed input.
    for (const [key, entry] of this.codes) {
      if (!timingSafeEqual(supplied, Buffer.from(key, 'hex'))) continue;
      if (entry.expires <= this.now()) {this.codes.delete(key); return undefined;}
      if (entry.recordingId !== recordingId) return undefined;
      this.codes.delete(key); // synchronous: two exchanges cannot both consume it
      return entry.host ? {host: entry.host} : {};
    }
    return undefined;
  }
  clear(): void {this.codes.clear();}
}
