import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TargetOverrideUnknownResourceError, TargetOverrideValidationError } from "../../errors";
import { ProjectSpecSchema, type ProjectSpec } from "../../projectSchemas/project";
import {
  applyTargetOverrides,
  hasTargetOverrides,
  mergeTargetOverride,
  overriddenRuntimeNames,
  targetOverrideWarnings,
} from "./targetOverrides";

// The same files, byte for byte, are in @aws/agentcore-cdk under test/fixtures/target-overrides/,
// whose applyTargetOverrides synth runs, so both libraries must give each one the same answer.
// `expected` is matched in part: this CLI's schema adds defaults (memories: [], ...) the CDK
// library's does not.
const FIXTURES = join(import.meta.dir, "__fixtures__", "target-overrides");

type Fixture = {
  description: string;
  target: string;
  input: unknown;
  expected?: Record<string, unknown>;
  error?: { kind: "unknownRuntime" | "validation"; messageIncludes: string[] };
};

const ERROR_CLASSES = {
  unknownRuntime: TargetOverrideUnknownResourceError,
  validation: TargetOverrideValidationError,
};

const fixtures = readdirSync(FIXTURES)
  .filter((file) => file.endsWith(".json"))
  .sort()
  .map(
    (file) => [file, JSON.parse(readFileSync(join(FIXTURES, file), "utf8")) as Fixture] as const,
  );

describe("applyTargetOverrides shared fixtures", () => {
  test("has fixtures to run", () => {
    expect(fixtures.length).toBeGreaterThan(0);
  });

  test.each(fixtures)("%s", (_, fixture) => {
    // Every command reads agentcore.json through this parse before deploy applies the overrides.
    const input = ProjectSpecSchema.parse(fixture.input);
    const before = structuredClone(input);
    if (fixture.error) {
      const thrown = (() => {
        try {
          applyTargetOverrides(input, fixture.target);
        } catch (error) {
          return error;
        }
        return undefined;
      })();
      expect(thrown).toBeInstanceOf(ERROR_CLASSES[fixture.error.kind]);
      for (const part of fixture.error.messageIncludes) {
        expect((thrown as Error).message).toContain(part);
      }
    } else {
      const effective = applyTargetOverrides(input, fixture.target);
      expect(effective).not.toHaveProperty("targetOverrides");
      expect(effective).toMatchObject(fixture.expected!);
    }
    expect(input).toEqual(before);
  });
});

const VPC = {
  subnets: ["subnet-0aaaaaaaaaaaaaaaa"],
  securityGroups: ["sg-0aaaaaaaaaaaaaaaa"],
  vpcId: "vpc-0aaaaaaaaaaaaaaaa",
};

function spec(targetOverrides?: unknown): ProjectSpec {
  return ProjectSpecSchema.parse({
    name: "overrides",
    version: 2,
    runtimes: [
      {
        name: "agent",
        build: "CodeZip",
        entrypoint: "main.py",
        codeLocation: "app/agent",
        runtimeVersion: "PYTHON_3_13",
        envVars: [{ name: "STAGE", value: "base" }],
      },
    ],
    ...(targetOverrides !== undefined && { targetOverrides }),
  });
}

describe("applyTargetOverrides", () => {
  test("never changes its input, and gives the same result each time", () => {
    const input = spec({
      prod: {
        tags: { env: "prod" },
        runtimes: { agent: { networkMode: "VPC", networkConfig: VPC, envVars: [] } },
      },
    });
    const before = structuredClone(input);

    const first = applyTargetOverrides(input, "prod");
    const second = applyTargetOverrides(input, "prod");

    expect(input).toEqual(before);
    expect(second).toEqual(first);
    first.runtimes[0]!.envVars!.push({ name: "LATER", value: "x" });
    expect(input.runtimes[0]!.envVars).toEqual([{ name: "STAGE", value: "base" }]);
  });

  test("throws the typed errors, each naming the target", () => {
    expect(() =>
      applyTargetOverrides(
        spec({ prod: { runtimes: { ghost: { networkMode: "PUBLIC" } } } }),
        "prod",
      ),
    ).toThrow(TargetOverrideUnknownResourceError);
    expect(() =>
      applyTargetOverrides(spec({ prod: { runtimes: { agent: { networkMode: "VPC" } } } }), "prod"),
    ).toThrow(TargetOverrideValidationError);
  });

  test("checks only the target it applies", () => {
    const input = spec({ prod: { runtimes: { ghost: { networkMode: "PUBLIC" } } } });
    expect(applyTargetOverrides(input, "dev").runtimes[0]?.name).toBe("agent");
  });

  test("accepts an override block for a target aws-targets.json does not define", () => {
    expect(() => spec({ "not-a-target-yet": { tags: { env: "x" } } })).not.toThrow();
  });

  test.each([
    [
      "a runtime field outside the allowlist",
      { prod: { runtimes: { agent: { build: "Container" } } } },
    ],
    ["a target key other than tags and runtimes", { prod: { memories: {} } }],
    [
      "an unknown networkConfig key",
      { prod: { runtimes: { agent: { networkConfig: { subnet: [] } } } } },
    ],
  ])("refuses %s in agentcore.json", (_, targetOverrides) => {
    expect(() => spec(targetOverrides)).toThrow("Unrecognized key");
  });

  test("cannot take networkConfig away: PUBLIC over a VPC base is invalid for that target", () => {
    const input = ProjectSpecSchema.parse({
      ...spec(),
      runtimes: [{ ...spec().runtimes[0]!, networkMode: "VPC", networkConfig: VPC }],
      targetOverrides: { dev: { runtimes: { agent: { networkMode: "PUBLIC" } } } },
    });
    expect(() => applyTargetOverrides(input, "dev")).toThrow(
      "networkConfig is only allowed when networkMode is VPC",
    );
  });

  test("refuses a target name that is not a deployment target name", () => {
    expect(() => spec({ "1prod": { tags: { env: "x" } } })).toThrow();
  });
});

describe("overriddenRuntimeNames", () => {
  test("lists the runtimes with at least one overridden field", () => {
    const input = spec({
      prod: { tags: { env: "prod" }, runtimes: { agent: { tags: { a: "b" } } } },
    });
    expect(overriddenRuntimeNames(input, "prod")).toEqual(["agent"]);
    expect(overriddenRuntimeNames(input, "dev")).toEqual([]);
    expect(overriddenRuntimeNames(spec({ prod: { runtimes: { agent: {} } } }), "prod")).toEqual([]);
  });
});

describe("hasTargetOverrides", () => {
  test("is false for empty blocks, which change nothing", () => {
    expect(hasTargetOverrides(spec())).toBe(false);
    expect(hasTargetOverrides(spec({ prod: {}, dev: { runtimes: { agent: {} } } }))).toBe(false);
    expect(hasTargetOverrides(spec({ prod: { tags: {} } }))).toBe(false);
    expect(hasTargetOverrides(spec({ prod: { tags: { env: "prod" } } }))).toBe(true);
  });
});

describe("mergeTargetOverride", () => {
  test("merges a patch into an existing block by the deploy merge rules", () => {
    expect(
      mergeTargetOverride(
        {
          tags: { env: "prod", team: "core" },
          runtimes: {
            agent: {
              networkMode: "VPC",
              networkConfig: VPC,
              envVars: [
                { name: "A", value: "1" },
                { name: "B", value: "2" },
              ],
            },
          },
        },
        {
          tags: { env: "production" },
          runtimes: {
            agent: {
              networkConfig: { subnets: ["subnet-0bbbbbbbbbbbbbbbb"] },
              envVars: [{ name: "B", value: "20" }],
            },
            other: { tags: { x: "y" } },
          },
        },
      ),
    ).toEqual({
      tags: { env: "production", team: "core" },
      runtimes: {
        agent: {
          networkMode: "VPC",
          networkConfig: { ...VPC, subnets: ["subnet-0bbbbbbbbbbbbbbbb"] },
          envVars: [
            { name: "A", value: "1" },
            { name: "B", value: "20" },
          ],
        },
        other: { tags: { x: "y" } },
      },
    });
  });

  test("starts a block for a target with none", () => {
    expect(mergeTargetOverride(undefined, { tags: { env: "prod" } })).toEqual({
      tags: { env: "prod" },
    });
  });
});

describe("targetOverrideWarnings", () => {
  const warnings = (
    input: ProjectSpec,
    options: { targetName?: string; targetNames?: string[]; deployed?: [string, string[]][] } = {},
  ) =>
    targetOverrideWarnings({
      spec: input,
      targetName: options.targetName ?? "prod",
      targetNames: options.targetNames ?? ["prod"],
      deployed: new Map(options.deployed ?? []),
    });

  test("warns about overrides for a target aws-targets.json does not define", () => {
    expect(warnings(spec({ prdo: { tags: { env: "prod" } } }))).toEqual([
      'agentcore.json has targetOverrides for target "prdo", which aws-targets.json does not ' +
        "define, so they apply to no deploy. Check the target name.",
    ]);
  });

  test("says the stack of a removed target that still has overrides is still deployed", () => {
    expect(warnings(spec({ old: { tags: { env: "old" } } }), { deployed: [["old", []]] })).toEqual([
      'agentcore.json has targetOverrides for target "old", which is no longer in ' +
        "aws-targets.json, but its stack is still deployed. The overrides apply to no deploy; " +
        "remove them with 'agentcore remove target-override --target old'.",
    ]);
  });

  test("warns when a target last deployed with runtime overrides now has none", () => {
    expect(warnings(spec(), { deployed: [["prod", ["agent"]]] })).toEqual([
      'Target "prod" was last deployed with overrides for runtime "agent", and now has none: ' +
        "this deploy gives it the configuration in agentcore.json.",
    ]);
  });

  test("gives no warning while the target keeps a runtime override, or never had one", () => {
    const overridden = spec({ prod: { runtimes: { agent: { tags: { env: "prod" } } } } });
    expect(warnings(overridden, { deployed: [["prod", ["agent"]]] })).toEqual([]);
    expect(warnings(spec(), { deployed: [["prod", []]] })).toEqual([]);
    expect(warnings(spec())).toEqual([]);
  });
});
