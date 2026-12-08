import { defineConfig } from "vitest/config";

// No general e2e setup: only the additional parity suite's ledger-scoped cleanup may run.
export default defineConfig({
  test: {
    include: ["e2eTest/harness/additional-parity.live.ts"],
    fileParallelism: false,
    maxConcurrency: 1,
    reporters: ["verbose"],
    testTimeout: 360_000,
    hookTimeout: 1_800_000,
  },
});
