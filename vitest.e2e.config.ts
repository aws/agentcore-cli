import { defineConfig } from "vitest/config";
import { TAGS } from "./e2eTest/constants.ts";

export default defineConfig({
  test: {
    include: ["e2eTest/**/**.test.ts"],
    exclude: ["e2eTest/payment/**/*.test.ts"],
    // Once per run, before the test files: the stale stack and retained VPC sweep.
    globalSetup: ["./e2eTest/setup.ts"],
    tags: Object.values(TAGS).map((name) => ({ name })),
    reporters: ["verbose"],
  },
});
