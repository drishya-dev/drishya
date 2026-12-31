import { defineConfig } from 'vitest/config';

// SEC-3: the security suite. Kept out of the default `pnpm test` run (which would otherwise start
// a daemon per file); `pnpm test:security` and `package:verify` run it. Files run one at a time so the
// scratch daemons, timing tests and process-wide environment never overlap.
export default defineConfig({
  test: {
    include: ['tests/security/**/*.test.ts'],
    environment: 'node',
    pool: 'forks',
    execArgv: ['--no-wasm-code-gc'], // nodejs/node#66366, see vitest.config.ts
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // The embed worker prefers port 7878; tests must never bind it.
    env: { DRISHYA_EMBED_PORT: '0', DRISHYA_EMBED_KEEP_ALIVE_MS: '0' },
  },
});
