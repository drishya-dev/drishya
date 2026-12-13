// #603: the compute worker (see compute.ts). The repository map of an approved folder is built here: scanning, reading and
// parsing every file of a large repository held the request thread for seconds. File and directory names get the capture
// policy before they leave this thread, exactly as they did on the main thread.
import { parentPort } from 'node:worker_threads';
import { buildGraph } from '@drishya/indexer';
import { sanitize } from '@drishya/privacy';

parentPort!.on('message', async (message: { id: number; method: string; args: { root?: unknown } }) => {
  try {
    if (message.method === 'graph' && typeof message.args.root === 'string') {
      const graph = sanitize(await buildGraph(message.args.root)).value;
      parentPort!.postMessage({ id: message.id, value: JSON.stringify(graph) });
      return;
    }
    throw new Error('Unknown compute request');
  } catch (error) {
    parentPort!.postMessage({ id: message.id, error: sanitize(error instanceof Error ? error.message : 'Compute request failed').value });
  }
});
