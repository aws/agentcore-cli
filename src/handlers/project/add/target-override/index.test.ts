import { afterEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRootHandler } from "../../../index";
import {
  createSilentLogger,
  expectError,
  initProject,
  TestCoreClient,
  TestGlobalConfigAccessor,
  testIO,
} from "../../../../testing";
import {
  InputValidationError,
  TargetOverrideUnknownResourceError,
  TargetOverrideValidationError,
} from "../../../../errors";

const cleanups: Array<() => Promise<void>> = [];
afterEach(() => Promise.all(cleanups.splice(0).map((cleanup) => cleanup())));

const SUBNET = "subnet-0aaaaaaaaaaaaaaaa";
const OTHER_SUBNET = "subnet-0bbbbbbbbbbbbbbbb";
const SG = "sg-0aaaaaaaaaaaaaaaa";

async function run(args: string[]) {
  const io = testIO();
  const root = createRootHandler(new TestCoreClient(), {
    io: io.io,
    globalConfigAccessor: new TestGlobalConfigAccessor(),
    logger: createSilentLogger(),
  });
  await root.route(["node", "agentcore", ...args]);
  return { io };
}

function specPath(projectRoot: string): string {
  return join(projectRoot, "agentcore", "agentcore.json");
}

async function readSpec(projectRoot: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(specPath(projectRoot), "utf-8"));
}

// A hand-written runtime is enough to override; scaffolding a real one would install
// dependencies the override path never touches.
async function projectWithRuntime(targets: string[] = ["prod"]): Promise<string> {
  const { projectRoot, cleanup } = await initProject();
  cleanups.push(cleanup);
  const spec = await readSpec(projectRoot);
  spec.runtimes = [
    {
      name: "agent",
      build: "CodeZip",
      entrypoint: "main.py",
      codeLocation: "app/agent",
      runtimeVersion: "PYTHON_3_13",
      envVars: [{ name: "STAGE", value: "base" }],
    },
  ];
  await writeFile(specPath(projectRoot), JSON.stringify(spec, null, 2));
  await writeFile(
    join(projectRoot, "agentcore", "aws-targets.json"),
    JSON.stringify(targets.map((name) => ({ name, account: "111122223333", region: "us-east-1" }))),
  );
  return projectRoot;
}

describe("project add target-override", () => {
  test("writes a runtime override, and merges a later one into it by the deploy rules", async () => {
    const projectRoot = await projectWithRuntime();
    const vpc = JSON.stringify({ subnets: [SUBNET], securityGroups: [SG] });

    await run([
      "add",
      "target-override",
      "--target",
      "prod",
      "--runtime",
      "agent",
      "--network-mode",
      "VPC",
      "--network-config",
      vpc,
      "--environment-variables",
      '{"STAGE":"prod","LOG_LEVEL":"info"}',
    ]);
    await run([
      "add",
      "target-override",
      "--target",
      "prod",
      "--runtime",
      "agent",
      "--network-config",
      JSON.stringify({ subnets: [OTHER_SUBNET] }),
      "--environment-variables",
      '{"LOG_LEVEL":"warn"}',
      "--tags",
      "env=prod",
    ]);

    const spec = await readSpec(projectRoot);
    expect(spec.targetOverrides).toEqual({
      prod: {
        runtimes: {
          agent: {
            networkMode: "VPC",
            networkConfig: { subnets: [OTHER_SUBNET], securityGroups: [SG] },
            envVars: [
              { name: "STAGE", value: "prod" },
              { name: "LOG_LEVEL", value: "warn" },
            ],
            tags: { env: "prod" },
          },
        },
      },
    });
    // The base runtime is untouched: only deploy merges the override in.
    expect((spec.runtimes as Record<string, unknown>[])[0]).not.toHaveProperty("networkMode");
  });

  test("--tags without --runtime overrides the project tags", async () => {
    const projectRoot = await projectWithRuntime();

    const { io } = await run(["add", "target-override", "--target", "prod", "--tags", "env=prod"]);

    expect((await readSpec(projectRoot)).targetOverrides).toEqual({
      prod: { tags: { env: "prod" } },
    });
    expect(io.stderr()).toBe("overrode project tags for target 'prod' in project 'TestProject'");
  });

  test("--json returns the target's block as written", async () => {
    const projectRoot = await projectWithRuntime();

    const { io } = await run([
      "add",
      "target-override",
      "--target",
      "prod",
      "--runtime",
      "agent",
      "--tags",
      '{"env":"prod"}',
      "--json",
    ]);

    expect(JSON.parse(io.stdout())).toEqual({
      operation: "add",
      project: { name: "TestProject", path: projectRoot },
      targetOverride: { target: "prod", runtime: "agent" },
      override: { runtimes: { agent: { tags: { env: "prod" } } } },
    });
  });

  test("notes a target that aws-targets.json does not define yet, and writes the override", async () => {
    const projectRoot = await projectWithRuntime([]);

    const { io } = await run(["add", "target-override", "--target", "gamma", "--tags", "env=x"]);

    expect(io.stderr()).toContain(
      "Target 'gamma' is not in aws-targets.json yet; the override applies once it is.",
    );
    expect((await readSpec(projectRoot)).targetOverrides).toEqual({
      gamma: { tags: { env: "x" } },
    });
  });

  test("refuses an override that leaves the target invalid, and writes nothing", async () => {
    const projectRoot = await projectWithRuntime();
    const before = await readFile(specPath(projectRoot), "utf-8");

    await expectError(
      run([
        "add",
        "target-override",
        "--target",
        "prod",
        "--runtime",
        "agent",
        "--network-mode",
        "VPC",
      ]),
      'Target "prod": agentcore.json with targetOverrides.prod merged in is invalid',
      TargetOverrideValidationError,
    );
    expect(await readFile(specPath(projectRoot), "utf-8")).toBe(before);
  });

  test("says when the target was invalid before this change, and writes nothing", async () => {
    const projectRoot = await projectWithRuntime();
    const spec = await readSpec(projectRoot);
    spec.targetOverrides = { prod: { runtimes: { agent: { networkMode: "VPC" } } } };
    await writeFile(specPath(projectRoot), JSON.stringify(spec, null, 2));
    const before = await readFile(specPath(projectRoot), "utf-8");

    await expectError(
      run(["add", "target-override", "--target", "prod", "--tags", "env=prod"]),
      "the project is already invalid for target 'prod' independent of this change: " +
        'Target "prod"',
      TargetOverrideValidationError,
    );
    expect(await readFile(specPath(projectRoot), "utf-8")).toBe(before);
  });

  test("gives no PUBLIC hint for a networkConfig that only lacks VPC mode", async () => {
    await projectWithRuntime();

    const error = await run([
      "add",
      "target-override",
      "--target",
      "prod",
      "--runtime",
      "agent",
      "--network-config",
      JSON.stringify({ subnets: [SUBNET], securityGroups: [SG] }),
    ]).catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(TargetOverrideValidationError);
    expect((error as Error).message).not.toContain("remove it first");
    expect((error as Error).message).not.toContain("cannot unset");
  });

  test("hints how to switch to PUBLIC when the base runtime sets networkConfig", async () => {
    const projectRoot = await projectWithRuntime();
    const spec = await readSpec(projectRoot);
    Object.assign((spec.runtimes as Record<string, unknown>[])[0]!, {
      networkMode: "VPC",
      networkConfig: { subnets: [SUBNET], securityGroups: [SG] },
    });
    await writeFile(specPath(projectRoot), JSON.stringify(spec, null, 2));

    await expectError(
      run([
        "add",
        "target-override",
        "--target",
        "prod",
        "--runtime",
        "agent",
        "--network-mode",
        "PUBLIC",
      ]),
      "networkConfig is only allowed when networkMode is VPC\n" +
        "An override cannot unset networkConfig. Make runtime 'agent' PUBLIC in agentcore.json " +
        "and set the VPC in the overrides of the targets that use one.",
      TargetOverrideValidationError,
    );
  });

  test("hints removing the target's networkConfig when its own override sets it", async () => {
    await projectWithRuntime();
    await run([
      "add",
      "target-override",
      "--target",
      "prod",
      "--runtime",
      "agent",
      "--network-mode",
      "VPC",
      "--network-config",
      JSON.stringify({ subnets: [SUBNET], securityGroups: [SG] }),
    ]);

    await expectError(
      run([
        "add",
        "target-override",
        "--target",
        "prod",
        "--runtime",
        "agent",
        "--network-mode",
        "PUBLIC",
      ]),
      "targetOverrides.prod sets networkConfig for runtime 'agent'; remove it first: " +
        "agentcore remove target-override --target prod --runtime agent --field networkConfig",
      TargetOverrideValidationError,
    );
  });

  test("hints --network-mode VPC when only the added override sets networkConfig on a PUBLIC target", async () => {
    const projectRoot = await projectWithRuntime();
    await run([
      "add",
      "target-override",
      "--target",
      "prod",
      "--runtime",
      "agent",
      "--network-mode",
      "PUBLIC",
    ]);
    const before = await readFile(specPath(projectRoot), "utf-8");

    const error = await run([
      "add",
      "target-override",
      "--target",
      "prod",
      "--runtime",
      "agent",
      "--network-config",
      JSON.stringify({ subnets: [SUBNET], securityGroups: [SG] }),
    ]).catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(TargetOverrideValidationError);
    expect((error as Error).message).toContain(
      "--network-config needs networkMode VPC, and runtime 'agent' is PUBLIC for target 'prod': " +
        "pass --network-mode VPC with it, or drop --network-config.",
    );
    // The stored override has no networkConfig, so pointing at `remove target-override` would fail.
    expect((error as Error).message).not.toContain("remove it first");
    expect((error as Error).message).not.toContain("cannot unset");
    expect(await readFile(specPath(projectRoot), "utf-8")).toBe(before);
  });

  test("hints only --network-mode VPC when the patch adds a networkConfig the base also sets", async () => {
    const projectRoot = await projectWithRuntime();
    const spec = await readSpec(projectRoot);
    Object.assign((spec.runtimes as Record<string, unknown>[])[0]!, {
      networkMode: "VPC",
      networkConfig: { subnets: [SUBNET], securityGroups: [SG] },
    });
    await writeFile(specPath(projectRoot), JSON.stringify(spec, null, 2));
    const before = await readFile(specPath(projectRoot), "utf-8");

    const error = await run([
      "add",
      "target-override",
      "--target",
      "prod",
      "--runtime",
      "agent",
      "--network-mode",
      "PUBLIC",
      "--network-config",
      JSON.stringify({ subnets: [OTHER_SUBNET] }),
    ]).catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(TargetOverrideValidationError);
    expect((error as Error).message).toContain(
      "--network-config needs networkMode VPC, and runtime 'agent' is PUBLIC for target 'prod': " +
        "pass --network-mode VPC with it.",
    );
    expect((error as Error).message).not.toContain("drop --network-config");
    expect((error as Error).message).not.toContain("cannot unset");
    expect(await readFile(specPath(projectRoot), "utf-8")).toBe(before);
  });

  test.each<
    [label: string, extra: string[], message: string, errorType?: Parameters<typeof expectError>[2]]
  >([
    ["a missing target", ["--tags", "env=prod"], "required option '--target"],
    ["an invalid target name", ["--target", "1prod", "--tags", "env=prod"], "--target"],
    ["no override", ["--target", "prod"], "nothing to override"],
    [
      "a runtime field without --runtime",
      ["--target", "prod", "--network-mode", "PUBLIC"],
      "--network-mode needs --runtime",
    ],
    [
      "an unknown runtime",
      ["--target", "prod", "--runtime", "ghost", "--tags", "env=prod"],
      "no runtime named 'ghost'",
      TargetOverrideUnknownResourceError,
    ],
    [
      "empty environment variables",
      ["--target", "prod", "--runtime", "agent", "--environment-variables", "{}"],
      "--environment-variables is empty: nothing to override",
    ],
    [
      "an empty network config",
      ["--target", "prod", "--runtime", "agent", "--network-config", "{}"],
      "--network-config is empty: nothing to override",
    ],
    ["empty tags", ["--target", "prod", "--tags", "{}"], "nothing to override"],
    [
      "a networkConfig key outside the schema",
      ["--target", "prod", "--runtime", "agent", "--network-config", '{"subnet":["x"]}'],
      "subnet",
    ],
  ])("rejects %s", async (_label, extra, message, errorType = InputValidationError) => {
    const projectRoot = await projectWithRuntime();
    const before = await readFile(specPath(projectRoot), "utf-8");

    await expectError(run(["add", "target-override", ...extra]), message, errorType);
    expect(await readFile(specPath(projectRoot), "utf-8")).toBe(before);
  });
});
