import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Many tests start `openssl` processes (a CA change is several). The default 5 s fits an idle
    // machine; a full `npm test` runs every package at once, and a loaded laptop went past it
    // (cli-edges F3 timed out on 2026-12-06). Under seven times the normal load the slowest test took 9 s. A hang still fails, only later.
    testTimeout: 15_000
  }
});
