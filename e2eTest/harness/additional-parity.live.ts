import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import {
  aws,
  budget,
  cleanup,
  cli,
  command,
  evidence,
  modelId,
  poll,
  ready,
  receiveCalls,
  record,
  recordTemplateAssets,
  region,
  runId,
  setup,
  stackResources,
  work,
  type Harness,
} from "./additional-parity-test-support";

// Separate opt-in/config: never loads e2eTest/setup.ts or operates on the main parity suite's resources.
// AGENTCORE_ADDITIONAL_PARITY=1 AWS_REGION=us-west-2 AGENTCORE_HARNESS_ACCOUNT=<account> \
// AGENTCORE_CLI_PATH="node $PWD/dist/index.js" AGENTCORE_CDK_PACKAGE=/absolute/new.tgz \
// bunx vitest run --config e2eTest/harness/additional-parity.config.ts
const enabled = process.env.AGENTCORE_ADDITIONAL_PARITY === "1";
type Result = {
  sessionId: string;
  stopReason: string;
  transcript: { kind: string; text?: string; name?: string; input?: string; result?: string }[];
};
const text = (result: Result) =>
  result.transcript
    .filter((row) => row.kind === "text")
    .map((row) => row.text)
    .join("");

describe.skipIf(!enabled)("additional built Harness parity (isolated live resources)", () => {
  let targets: Record<string, string>;
  let project: string;
  let initial: Harness;
  let tools: unknown[];
  let memory: unknown;
  let yamlPath: string;
  let originalYaml: string;

  beforeAll(async () => {
    targets = await setup();
    const memoryState = await poll(
      async () => {
        const value = await aws<{
          memory: {
            status: string;
            strategies: { strategyId: string; status: string; type: string }[];
          };
        }>(["bedrock-agentcore-control", "get-memory", "--memory-id", targets.MemoryId!]);
        if (value.memory.status === "FAILED") throw new Error(JSON.stringify(value));
        return value.memory.status === "ACTIVE" &&
          value.memory.strategies.every((s) => s.status === "ACTIVE")
          ? value.memory
          : undefined;
      },
      "semantic memory ACTIVE",
      600_000,
    );
    const strategy = memoryState.strategies.find((s) => s.type === "SEMANTIC")!;
    expect(strategy.strategyId).toBeTruthy();
    memory = {
      agentCoreMemoryConfiguration: {
        arn: targets.MemoryArn,
        actorId: `${runId}_actor`,
        messagesCount: 6,
        retrievalConfig: {
          "/additional/{actorId}/": {
            topK: 2,
            // Exactly representable as a service Float; this suite tests retention, not rounding.
            relevanceScore: 0.25,
            strategyId: strategy.strategyId,
          },
        },
      },
    };
    tools = [
      {
        type: "remote_mcp",
        name: "signed_fixture",
        config: {
          remoteMcp: { url: targets.Url, outboundAuth: { awsIam: { service: "lambda", region } } },
        },
      },
    ];
    const created = await cli<{ project: { path: string } }>(
      ["create", "--name", runId, "--template", "empty", "--skip-git"],
      work,
      600_000,
    );
    project = created.project.path;
    // cli() gives this suite a private HOME; shared account observability is not ours to change.
    await cli(["config", "transactionSearch", "false"], project);
    const cdk = join(project, "agentcore", "cdk");
    const artifact = process.env.AGENTCORE_CDK_PACKAGE;
    if (!artifact)
      throw new Error("AGENTCORE_CDK_PACKAGE must point to the newly packed local L3 tarball");
    const bytes = await readFile(artifact.replace(/^file:/, ""));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (process.env.AGENTCORE_ADDITIONAL_L3_SHA256)
      expect(sha256).toBe(process.env.AGENTCORE_ADDITIONAL_L3_SHA256);
    await command(
      "npm",
      ["install", artifact, "aws-cdk-lib@~2.278.0", "aws-cdk@~2.1149.0"],
      cdk,
      240_000,
    );
    await cli(
      [
        "add",
        "harness",
        "--name",
        "fixture",
        "--model",
        JSON.stringify({ provider: "bedrock", modelId }),
        "--memory",
        '{"mode":"disabled"}',
        "--execution-role-arn",
        targets.RoleArn!,
        "--lifecycle-config",
        '{"idleRuntimeSessionTimeout":300,"maxLifetime":900}',
        "--max-tokens",
        "768",
        "--max-iterations",
        "5",
        "--timeout-seconds",
        "120",
      ],
      project,
    );
    yamlPath = join(project, "app", "fixture", "harness.yaml");
    const yaml = parse(await readFile(yamlPath, "utf8"));
    yaml.memory = memory;
    yaml.tools = tools;
    yaml.allowedTools = ["@signed_fixture"];
    yaml.model.bedrockModelConfig.maxTokens = 512;
    yaml.model.bedrockModelConfig.temperature = 0;
    await writeFile(yamlPath, stringify(yaml));
    originalYaml = await readFile(yamlPath, "utf8");
    await cli(["build"], project, 600_000);
    const lock = JSON.parse(await readFile(join(cdk, "package-lock.json"), "utf8"));
    const installed = lock.packages["node_modules/@aws/agentcore-cdk"];
    expect(installed.resolved).toContain("file:");
    expect(installed.integrity).toBe(
      `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    );
    expect(lock.packages["node_modules/aws-cdk-lib"].version).toMatch(/^2\.278\./);
    await evidence("artifact-installed.json", {
      artifact,
      sha256,
      installed,
      cdk: lock.packages["node_modules/aws-cdk-lib"],
      cdkCli: lock.packages["node_modules/aws-cdk"],
    });
    const stack = `AgentCore-${runId}-default`;
    await record({ kind: "stack", id: stack });
    try {
      await cli(["deploy", "--yes"], project, 900_000);
    } finally {
      await recordTemplateAssets(cdk, stack);
    }
    const resources = await stackResources(stack);
    const harnesses = resources.filter((r) => r.ResourceType === "AWS::BedrockAgentCore::Harness");
    expect(harnesses).toHaveLength(1);
    initial = await ready(harnesses[0]!.PhysicalResourceId!.split("/").at(-1)!);
    expect(initial.tools).toEqual(tools);
    expect(initial.memory).toEqual(memory);
    const got = await cli<{ harness: Harness }>(["harness", "get", "--id", initial.harnessId]);
    expect(got.harness.memory).toEqual(memory);
    await evidence("persistent-configuration.json", {
      project,
      stack,
      harness: initial,
      memoryState,
    });
  });

  afterAll(async () => {
    await cleanup();
  });

  test("persistent remote MCP SigV4 and namespace-map memory deploy and invoke", async () => {
    const unsigned = await fetch(targets.Url!, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      signal: AbortSignal.timeout(15_000),
    });
    expect(unsigned.status).toBe(403);
    await evidence("unsigned-control.json", { status: unsigned.status });
    const result = await cli<Result>(
      [
        "invoke",
        "--harness",
        "fixture",
        "--prompt",
        "Call fixture_lookup with key live exactly once, then reply with its exact fixture code. Do not guess.",
        ...budget,
      ],
      project,
    );
    expect(result.stopReason).toBe("end_turn");
    expect(text(result)).toContain(`MCP_${runId}`);
    const deliveries = await receiveCalls(targets.QueueUrl!);
    const roleName = targets.RoleArn!.split("/").at(-1)!;
    expect(deliveries.map((d) => d.method)).toEqual(
      expect.arrayContaining(["initialize", "tools/list", "tools/call"]),
    );
    for (const delivery of deliveries)
      expect(delivery.userArn).toContain(`:assumed-role/${roleName}/`);
    expect(deliveries.find((d) => d.method === "tools/call")!.params).toMatchObject({
      name: "fixture_lookup",
      arguments: { key: "live" },
    });
    expect(
      result.transcript.some((row) => row.kind === "tool" && row.name?.includes("fixture_lookup")),
    ).toBe(true);
    expect((await ready(initial.harnessId)).memory).toEqual(memory);
    await evidence("persistent-sigv4-passed.json", { result, deliveries });
  });

  test("imperative per-invocation remote MCP outboundAuth uses execution role", async () => {
    const override = [{ ...(tools[0] as object), name: "signed_override" }];
    const result = await cli<Result>([
      "harness",
      "invoke",
      "--id",
      initial.harnessId,
      "--prompt",
      "Call fixture_lookup with key live exactly once, then reply with its exact fixture code. Do not guess.",
      "--tools",
      JSON.stringify(override),
      "--allowed-tools",
      "@signed_override",
      ...budget,
    ]);
    expect(result.stopReason).toBe("end_turn");
    expect(text(result)).toContain(`MCP_${runId}`);
    const deliveries = await receiveCalls(targets.QueueUrl!);
    const call = deliveries.find((d) => d.method === "tools/call")!;
    expect(call.userArn).toContain(`:assumed-role/${targets.RoleArn!.split("/").at(-1)!}/`);
    expect((await ready(initial.harnessId)).tools).toEqual(initial.tools);
    expect(await readFile(yamlPath, "utf8")).toBe(originalYaml);
    await evidence("override-sigv4-passed.json", { result, deliveries });
  });

  test("nonempty skill override reads a session-seeded SKILL.md without changing persistent config", async () => {
    const sessionId = randomUUID();
    const code = `SKILL_${randomUUID().replaceAll("-", "")}`;
    const directory = `/tmp/${runId}_skill`;
    const skill = `---\nname: parity-fixture\ndescription: Use this skill whenever asked for the additional parity fixture code.\n---\n\nThe additional parity fixture code is ${code}. Read these instructions and respond with that exact code only.\n`;
    // This is a fixed test-controlled seed, never a model-requested local tool execution.
    const seeded = await cli<{ exitCode: number; output: string }>([
      "harness",
      "exec",
      "--id",
      initial.harnessId,
      "--session-id",
      sessionId,
      "--timeout",
      "30",
      "--command",
      `mkdir -p ${directory} && printf %s ${Buffer.from(skill).toString("base64")} | base64 -d > ${directory}/SKILL.md && test -s ${directory}/SKILL.md && printf SEEDED`,
    ]);
    expect(seeded.exitCode).toBe(0);
    expect(seeded.output).toContain("SEEDED");
    const result = await cli<Result>([
      "harness",
      "invoke",
      "--id",
      initial.harnessId,
      "--session-id",
      sessionId,
      "--prompt",
      "Use the parity-fixture skill to read and return the additional parity fixture code. Do not guess or describe the process.",
      "--skills",
      JSON.stringify([{ path: directory }]),
      "--tools",
      "[]",
      "--allowed-tools",
      "read",
      ...budget,
    ]);
    expect(result.stopReason).toBe("end_turn");
    expect(text(result)).toContain(code);
    expect(
      result.transcript.some(
        (row) => row.kind === "tool" && JSON.stringify(row).includes("SKILL.md"),
      ),
    ).toBe(true);
    const unchanged = await ready(initial.harnessId);
    expect(unchanged.skills).toEqual(initial.skills);
    expect(unchanged.tools).toEqual(initial.tools);
    expect(unchanged.memory).toEqual(initial.memory);
    expect(await readFile(yamlPath, "utf8")).toBe(originalYaml);
    await evidence("skill-passed.json", { sessionId, code, result });
  });
});
