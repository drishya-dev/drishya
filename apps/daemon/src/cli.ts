#!/usr/bin/env node
// drishya — local replay and live view for coding agents, with opt-in native continuation.
// The Node version check runs first, so an older Node gets one clear message instead of a deep
// failure. The warning filter must be installed before node:sqlite loads, so everything else is
// imported dynamically after both.
import './node-version.ts';
import './quiet.ts';

const [{ main }, { dataDir }, { formatCliError }] = await Promise.all([
  import('./commands.ts'),
  import('./app.ts'),
  import('./serve-lock.ts'),
]);
main().catch((e) => {
  console.error(`drishya: ${formatCliError(e, dataDir())}`);
  process.exit(1);
});
