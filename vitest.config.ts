import { defineConfig } from 'vitest/config';
import { availableParallelism } from 'node:os';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/daemon/test/**/*.test.ts', 'apps/ui/test/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['tests/unit-setup.ts'],
    pool: 'forks',
    // Node 24 can abort the whole process (`Check failed: jit_page_->allocations_.erase(addr) == 1`) when a worker thread that loaded
    // .ts files ends: nodejs/node#66366. Our workers load .ts here (the published package has none). Remove once Node 24 has the fix.
    execArgv: ['--no-wasm-code-gc'],
    // A shared CI machine can take several times as long as a desktop; a test that needs a tighter limit sets its own.
    ...(process.env.CI ? { testTimeout: 20_000 } : {}),
    // Windows Git suites start many native processes per file. Keep the local
    // full run within the measured concurrency while retaining CLI overrides.
    ...(process.platform === 'win32' ? { maxWorkers: Math.max(1, Math.min(4, availableParallelism() - 1)) } : {}),
  },
});
