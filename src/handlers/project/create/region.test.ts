import { describe, expect, test } from "bun:test";
import { MEMORY_STRIPPED_CN_MESSAGE, memoryStrippedMessage } from "../../../core/project/manager";
import { resolveRuntimeTemplateShortcut } from "../shortcuts";
import type { CreateProjectInput } from "../types";
import { stripCreateRegionUnavailableDefaults } from "./region";

function createInput(template: "agent-python-strands-box" | "agent-python-minimal-box") {
  return {
    name: "proj",
    skipInstall: true,
    skipGit: true,
    scaffoldRuntimeInput: resolveRuntimeTemplateShortcut(template),
  } satisfies CreateProjectInput;
}

describe("stripCreateRegionUnavailableDefaults", () => {
  test.each(["eu-south-1", "ap-southeast-5", "ap-southeast-7"])(
    "drops the default memory in %s",
    (region) => {
      const input = createInput("agent-python-strands-box");
      expect(input.scaffoldRuntimeInput.memory).toBeDefined();

      expect(stripCreateRegionUnavailableDefaults(input, region)).toBe(
        memoryStrippedMessage(region),
      );
      expect(input.scaffoldRuntimeInput.memory).toBeUndefined();
    },
  );

  test("drops the default memory in a China region with the China message", () => {
    const input = createInput("agent-python-strands-box");

    expect(stripCreateRegionUnavailableDefaults(input, "cn-north-1")).toBe(
      MEMORY_STRIPPED_CN_MESSAGE,
    );
    expect(input.scaffoldRuntimeInput.memory).toBeUndefined();
  });

  test("keeps the default memory in a region with Memory", () => {
    const input = createInput("agent-python-strands-box");

    expect(stripCreateRegionUnavailableDefaults(input, "us-east-1")).toBeUndefined();
    expect(input.scaffoldRuntimeInput.memory).toBeDefined();
  });

  test("gives no notice for a template with no memory", () => {
    const input = createInput("agent-python-minimal-box");

    expect(stripCreateRegionUnavailableDefaults(input, "eu-south-1")).toBeUndefined();
  });
});
