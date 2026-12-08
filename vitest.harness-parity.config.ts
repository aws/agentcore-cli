import { defineConfig } from "vitest/config";

// Deliberately does not load e2eTest/setup.ts: cleanup is ledger-scoped, never a stale-stack sweep.
export default defineConfig({
  test: {
    include: ["e2eTest/harness/parity.live.ts"],
    fileParallelism: false,
    maxConcurrency: 3,
    reporters: ["verbose"],
    // The helper's 30-minute scenario budget expires first, allowing ordinary finally cleanup.
    testTimeout: 2_100_000,
    hookTimeout: 900_000,
  },
});
