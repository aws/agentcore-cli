import { defineConfig } from "vitest/config";

// No e2eTest/setup.ts: this runner owns only its ledgered hf resources.
export default defineConfig({
  test: {
    include: ["e2eTest/harness/provider-parity.live.ts"],
    reporters: ["verbose"],
    fileParallelism: false,
    testTimeout: 1_800_000,
  },
});
