// #632: a worker that answers `ping` and, on `hold`, keeps that many megabytes of small objects alive, so a test can make
// it reach a low heap limit on purpose. `parse` does the same in steps of one large JSON.parse, which cannot be interrupted. `churn` keeps `mb` megabytes in use and makes garbage for a while.
import { parentPort } from 'node:worker_threads';
import { getHeapStatistics } from 'node:v8';

const held: unknown[] = [];
parentPort!.on('message', (message: { id: number; method: string; args?: { mb?: number } }) => {
  if (message.method === 'hold') {
    for (let i = 0; i < (message.args?.mb ?? 0) * 20_000; i++) held.push({ i, tag: [i, `${i}`] });
  }
  if (message.method === 'parse') {
    const text = JSON.stringify(Array.from({ length: 60_000 }, (_, i) => ({ i, tag: [i, `${i}`], more: { a: i, b: [i] } })));
    for (let i = 0; i < 400; i++) held.push(JSON.parse(text));
  }
  if (message.method === 'churn') {
    const text = JSON.stringify(Array.from({ length: 20_000 }, (_, i) => ({ i, tag: [i, `${i}`] })));
    while (getHeapStatistics().used_heap_size < (message.args?.mb ?? 0) * 1024 * 1024) held.push(JSON.parse(text));
    let garbage: unknown[] = [];
    for (const until = Date.now() + 2000; Date.now() < until;) { garbage.push(JSON.parse(text)); if (garbage.length > 8) garbage = []; }
  }
  parentPort!.postMessage({ id: message.id, value: message.method === 'ping' ? 'pong' : held.length });
});
