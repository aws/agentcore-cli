import { expect, test } from "bun:test";
import { TestBedrockModelClient } from "../../testing";
import { bedrockModelAccessWarnings } from "./modelAccess";
import type { ProjectRuntime } from "../../projectSchemas/runtime";
import type { CoreBedrockModelClient } from "./types";

const codeIn = (folder: string) => folder as ProjectRuntime["codeLocation"];

test("a Bedrock that never answers holds the command up no longer than the timeout", async () => {
  const signals: (AbortSignal | undefined)[] = [];
  const models: CoreBedrockModelClient = {
    hasModelAccess: (_modelId, _options, signal) => {
      signals.push(signal);
      return new Promise<boolean>(() => {});
    },
  };

  const warnings = await bedrockModelAccessWarnings(
    models,
    [
      {
        name: "agent",
        codeLocation: codeIn("app/agent"),
        modelProvider: "Bedrock",
        modelId: "m.one",
      },
    ],
    "us-west-2",
    20,
  );

  expect(warnings).toEqual([]);
  expect(signals[0]?.aborted).toBe(true);
});

test("a LiteLLM runtime on the Bedrock route is checked under the Bedrock model id", async () => {
  const models = new TestBedrockModelClient();
  models.withoutAccess.add("global.anthropic.claude-sonnet-5-5");

  const warnings = await bedrockModelAccessWarnings(
    models,
    [
      {
        name: "routed",
        codeLocation: codeIn("app/routed"),
        modelProvider: "LiteLLM",
        modelId: "bedrock/global.anthropic.claude-sonnet-5-5",
      },
      {
        name: "elsewhere",
        codeLocation: codeIn("app/elsewhere"),
        modelProvider: "LiteLLM",
        modelId: "openai/gpt-6.1-sol",
      },
    ],
    "us-west-2",
  );

  expect(models.calls.map(({ modelId }) => modelId)).toEqual([
    "global.anthropic.claude-sonnet-5-5",
  ]);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("runtime 'routed'");
});
