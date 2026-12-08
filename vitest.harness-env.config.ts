import { defineConfig } from "vitest/config";

// Deliberately excludes the deployment suite's global stale-stack sweep.
export default defineConfig({
  test: {
    include: ["e2eTest/harness/environment-values.live.ts"],
    reporters: ["verbose"],
    testTimeout: 1_500_000,
  },
});
