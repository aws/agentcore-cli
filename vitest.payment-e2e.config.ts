import { defineConfig } from "vitest/config";

// Payment reads use pre-existing sandbox intents and must not run stack cleanup.
export default defineConfig({
  test: {
    include: ["e2eTest/payment/**/*.test.ts"],
    tags: [{ name: "payment" }],
    reporters: ["verbose"],
  },
});
