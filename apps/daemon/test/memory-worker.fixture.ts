// #632: a worker that answers `ping` and, on `hold`, keeps that many megabytes of small objects alive, so a test can make
// it reach a low heap limit on purpose.
import { parentPort } from 'node:worker_threads';

const held: unknown[] = [];
parentPort!.on('message', (message: { id: number; method: string; args?: { mb?: number } }) => {
  if (message.method === 'hold') {
    for (let i = 0; i < (message.args?.mb ?? 0) * 20_000; i++) held.push({ i, tag: [i, `${i}`] });
  }
  parentPort!.postMessage({ id: message.id, value: message.method === 'ping' ? 'pong' : held.length });
});
