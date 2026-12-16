import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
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

// The canonical copies are in @aws/agentcore-cdk (test/fixtures/target-overrides/), whose
// applyTargetOverrides synth runs; both libraries must give each case the same answer. Copy them
// byte for byte and update FIXTURE_SHA256 in the same change, so a local edit fails here.
const FIXTURES = join(import.meta.dir, "__fixtures__", "target-overrides");

const FIXTURE_SHA256: Record<string, string> = {
  "empty-runtime-block.json": "ec32888e145548cd693b05287611c9415144261d62722d29944999d3b83b63e7",
  "empty-runtimes-block.json": "1f357584d026962e4c54afdc319a30e773c047aedc88ed770604577fa248a0fa",
  "empty-target-block.json": "5c380577c187b15ba3936a9a233f09222e252cb08af8fc0160479c6574648a7b",
  "empty-target-overrides.json": "12d1232d0835f71622e32a053414cca631b140d3daee5ad1f59efc962d35539f",
  "empty-values-keep-base.json": "d39004f12ec705152ff2f73be12bac2b60598ed557048ddcfe82efc5742e2b6d",
  "empty-values-no-op.json": "a10479d02a7cc89b1894efecbbbf5a26d11a325ecd38e0dfcdb968c096b40a80",
  "env-vars-merge-by-name.json": "25ba6a5f699624edb79bad38601f1d87d620d69d62d46591e085d39ff6d4260e",
  "env-vars-no-base.json": "f1a72e40c06674ba4c2222821c5e4d988ddb709e9d80029b8c881a391b7febf7",
  "error-container-vpc-needs-vpc-id.json":
    "09b186e0df32955f4e71bc8580d23cdac2812688bb05593043ff50aca1bfb73a",
  "error-container-vpc-security-group-max.json":
    "f2c1222d0ec7662c733c1cb8f6daca6e6a381b74e31487c1f4471c6430a8323f",
  "error-network-config-needs-vpc.json":
    "2c3ba65c2430be22bc3269f61f774bdb1e21e0a5ac83acd702cd32ca19eeeb0d",
  "error-partial-network-config.json":
    "6199f009b27a8f928e41aaa01b61979e5cd9cc7715e7c181f19db5b7d9374c68",
  "error-unknown-runtime.json": "5649f70c5535b5b0e2ac870881a48d2d4b1be03ed8741004a23a223839a25fb3",
  "error-vpc-needs-network-config.json":
    "4df1501381bbf2889bb23357f6de163408721a99d96d67b3e66e064a2a491207",
  "error-vpc-with-private-vpc.json":
    "ed2e15edb4be5f706a4777e8a5018d9b96bf718aa06bca6d2ac44aee83786dd3",
  "network-config-field-merge.json":
    "12776c7f69edb493709bff871daf292868447e38aadf7ec3852e13a297deb632",
  "network-config-security-groups-replace.json":
    "e0c3af731f7cf3be70b3dbdbab95e7c4cff241376070de10fcf48b098d36af16",
  "network-public-to-vpc.json": "81b04baa976f66a3d105ed56e3214b553194b383ba79f8e2a67a9189bb317e1c",
  "no-target-overrides.json": "e5126aaaa32893a81036d193a3c8868ad2e58d630c3b6ffa881e2d7fcbc5c514",
  "other-target-only.json": "340242b2f2d3c2cbd23fac208878b7a16d401bc767d847024b39c9d387a4d562",
  "project-tags-merge.json": "ecfe16fde5a375335728955387e85f47a78ca82420e4a303a153732fc596a41d",
  "project-tags-no-base.json": "f05bf40addbe6e7f9b77bfe3b82cce748c1fe15930b54df148cb5b8f60d03ebb",
  "runtime-tags-merge.json": "cdc3241e17b81218e90f958df9d37e195c44964a6973ab25a9cfdefa415c9a58",
  "target-named-constructor-without-block.json":
    "04bf32ed4763ce653d13b25eb4ec4f92c6f18974b29c753cc03ef94e9f2e10d0",
  "target-named-tostring.json": "9e09861073c29fe61e9c11b773332180ae8d038b3e0f2839838aa5f20107da3a",
  "two-targets-dev.json": "24b0879518b6f549db31e26be67af076a8299e30e6382377b4a455096a2a74d4",
  "two-targets-prod.json": "2afe42faae4ce976061f4a4776a74bd803b2e7b9ade77fe838af20c22a025c14",
  "two-targets-staging.json": "7d9ba974f0d22d0fa3b3c47e76c71fdc3caa48d7b4ec90139063d2754c037d09",
};

type Fixture = {
  description: string;
  target: string;
  input: unknown;
  expected?: unknown;
  error?: { kind: "unknownRuntime" | "validation"; messageIncludes: string[] };
};

const ERROR_CLASSES = {
  unknownRuntime: TargetOverrideUnknownResourceError,
  validation: TargetOverrideValidationError,
};

const fixtureFiles = readdirSync(FIXTURES)
  .filter((file) => file.endsWith(".json"))
  .sort();
const fixtures = fixtureFiles.map(
  (file) => [file, JSON.parse(readFileSync(join(FIXTURES, file), "utf8")) as Fixture] as const,
);

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe("applyTargetOverrides shared fixtures", () => {
  test("are the @aws/agentcore-cdk copies, unchanged", () => {
    expect(
      Object.fromEntries(
        fixtureFiles.map((file) => [
          file,
          createHash("sha256")
            .update(readFileSync(join(FIXTURES, file)))
            .digest("hex"),
        ]),
      ),
    ).toEqual(FIXTURE_SHA256);
  });

  test.each(fixtures)("%s", (_, fixture) => {
    // Every input is a valid agentcore.json on its own.
    expect(ProjectSpecSchema.safeParse(fixture.input).error).toBeUndefined();
    const input = deepFreeze(structuredClone(fixture.input)) as ProjectSpec;
    if (fixture.error) {
      let thrown: unknown;
      try {
        applyTargetOverrides(input, fixture.target);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ERROR_CLASSES[fixture.error.kind]);
      for (const part of fixture.error.messageIncludes) {
        expect((thrown as Error).message).toContain(part);
      }
    } else {
      const effective = applyTargetOverrides(input, fixture.target);
      expect(effective).not.toHaveProperty("targetOverrides");
      expect(effective).toEqual(fixture.expected as never);
    }
    expect(input).toEqual(fixture.input as never);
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

  test("names the runtime, not its index, in each validation issue", () => {
    expect(() =>
      applyTargetOverrides(spec({ prod: { runtimes: { agent: { networkMode: "VPC" } } } }), "prod"),
    ).toThrow(
      'Target "prod": agentcore.json with targetOverrides.prod merged in is invalid. Fix ' +
        "targetOverrides.prod or the base config it overrides:\n" +
        '  - runtime "agent".networkConfig: networkConfig is required when networkMode is VPC',
    );
  });

  test("refuses an environment variable named twice in one override", () => {
    expect(() =>
      spec({
        prod: {
          runtimes: {
            agent: {
              envVars: [
                { name: "A", value: "1" },
                { name: "A", value: "2" },
              ],
            },
          },
        },
      }),
    ).toThrow("Duplicate environment variable name: A");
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
