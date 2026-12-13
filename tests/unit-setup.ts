import {afterAll} from 'vitest';
import {useSyntheticHarnessHomes} from '../scripts/synthetic-harness-homes.ts';

// Before adapter imports: synthetic tests must not scan the developer's native
// sessions. Root afterAll runs after each file's fixture teardown.
const dispose=useSyntheticHarnessHomes();
afterAll(dispose);

// The embed worker prefers port 7878 (the serve default). Tests must never bind it, so they ask for a random port.
process.env.DRISHYA_EMBED_PORT = '0';
process.env.DRISHYA_EMBED_KEEP_ALIVE_MS = '0'; // an idle worker stops on the ordinary timer in tests
