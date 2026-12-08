import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parse, stringify } from "yaml";
import {
  aws,
  cleanup,
  cli,
  evidence,
  model,
  modelId,
  poll,
  ready,
  received,
  record,
  runId,
  region,
  retrieveTrace,
  setup,
  stackResources,
  work,
} from "./parity-test-support";

// Explicit opt-in, built artifact, account assertion, bounded requests, and no global cleanup setup.
// AWS_REGION=us-west-2 AGENTCORE_HARNESS_PARITY=1 AGENTCORE_HARNESS_ACCOUNT=<account> \
// AGENTCORE_CLI_PATH="node $PWD/dist/index.js" AGENTCORE_CDK_PACKAGE=/absolute/new.tgz \
// bunx vitest run --config vitest.harness-parity.config.ts
const enabled = process.env.AGENTCORE_HARNESS_PARITY === "1";
const removalOnly = process.env.AGENTCORE_HARNESS_REMOVAL_CHECK === "1";
const lifecycleTest = removalOnly ? test.skip : test.concurrent;
type Result = {
  sessionId: string;
  stopReason: string;
  transcript: {
    kind: string;
    text?: string;
    name?: string;
    toolUseId?: string;
    input?: string;
    result?: string;
  }[];
  hookEvents?: {
    hookEventId: string;
    name: string;
    type: string;
    decision?: string;
    reason?: string;
  }[];
};
const text = (r: Result) =>
  r.transcript
    .filter((i) => i.kind === "text")
    .map((i) => i.text)
    .join("");
const budget = ["--max-tokens", "384", "--max-iterations", "3", "--timeout-seconds", "90"];
const inline = [
  {
    type: "inline_function",
    name: "parity_lookup",
    config: {
      inlineFunction: {
        description:
          "Return the secret fixture code for the requested key. You must call this tool; do not guess.",
        inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
      },
    },
  },
];

describe.skipIf(!enabled)("built Harness parity (isolated live resources)", () => {
  let targets: Record<string, string>;
  const lambda = (event: string, name: string) => ({
    [event]: {
      name,
      target: { lambda: { arn: targets.HookArn!, timeoutSeconds: 10, failureMode: "deny" } },
    },
  });
  const notifications = () => [
    { beforeInvocation: { name: "sns_before", target: { sns: { arn: targets.TopicArn! } } } },
    { afterInvocation: { name: "eb_after", target: { eventBridge: { arn: targets.BusArn! } } } },
  ];
  const hooks = () => [
    lambda("beforeInvocation", "allow_before"),
    lambda("afterInvocation", "allow_after"),
    lambda("beforeToolCall", "allow_tool_before"),
    lambda("afterToolCall", "allow_tool_after"),
    ...notifications(),
  ];

  beforeAll(async () => {
    targets = await setup();
  });
  afterAll(async () => {
    await cleanup();
  });

  lifecycleTest(
    "imperative hook lifecycle, actual decisions/delivery, overrides and inline continuation",
    async () => {
      const hooksPath = join(work, "hooks.json");
      await writeFile(hooksPath, JSON.stringify(hooks()));
      const created = await cli<{ harness: { harnessId: string } }>([
        "harness",
        "create",
        "--name",
        `${runId}_imp`,
        "--execution-role-arn",
        targets.RoleArn!,
        "--hooks",
        `file://${hooksPath}`,
        "--model",
        JSON.stringify(model),
        "--memory",
        JSON.stringify({
          agentCoreMemoryConfiguration: {
            arn: targets.MemoryArn,
            actorId: `${runId}_default`,
            messagesCount: 10,
          },
        }),
        "--system-prompt",
        "Reply briefly.",
        "--environment",
        '{"agentCoreRuntimeEnvironment":{"lifecycleConfiguration":{"idleRuntimeSessionTimeout":60,"maxLifetime":600}}}',
        "--max-tokens",
        "512",
        "--max-iterations",
        "4",
        "--timeout-seconds",
        "120",
        "--client-token",
        randomUUID(),
        "--tags",
        `TestRun=${runId}`,
      ]);
      const id = created.harness.harnessId;
      await record({ kind: "harness", id });
      const initial = await ready(id);
      expect(initial.hooks).toEqual(hooks());
      const get = await cli<{ harness: { hooks: unknown[] } }>(["harness", "get", "--id", id]);
      expect(get.harness.hooks).toEqual(hooks());

      const firstSession = randomUUID();
      const trace = `${Math.floor(Date.now() / 1000).toString(16)}${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const xrayTraceId = `1-${trace.slice(0, 8)}-${trace.slice(8)}`;
      const first = await cli<Result>([
        "harness",
        "invoke",
        "--id",
        id,
        "--session-id",
        firstSession,
        "--prompt",
        "Respond now.",
        "--system-prompt",
        "Reply with exactly PARITY_OVERRIDE and nothing else.",
        "--model",
        JSON.stringify(model),
        "--tools",
        "[]",
        "--skills",
        "[]",
        "--allowed-tools-json",
        "[]",
        "--actor-id",
        `${runId}_actor`,
        "--user-id",
        `${runId}_user`,
        "--trace-parent",
        `00-${trace}-0123456789abcdef-01`,
        "--trace-id",
        `Root=${xrayTraceId};Parent=0123456789abcdef;Sampled=1`,
        "--trace-state",
        "parity=live",
        "--baggage",
        `parity.run=${runId}`,
        ...budget,
      ]);
      expect(first.stopReason).toBe("end_turn");
      expect(text(first)).toContain("PARITY_OVERRIDE");
      expect(first.hookEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "allow_before",
            type: "before_invocation",
            decision: "allow",
            reason: "parity-allowed",
          }),
          expect.objectContaining({
            name: "allow_after",
            type: "after_invocation",
            decision: "allow",
          }),
          expect.objectContaining({ name: "sns_before", type: "before_invocation" }),
          expect.objectContaining({ name: "eb_after", type: "after_invocation" }),
        ]),
      );
      for (const event of first.hookEvents ?? []) {
        expect(event.hookEventId).toBeTruthy();
        if (["sns_before", "eb_after"].includes(event.name)) {
          expect(event.decision).toBeUndefined();
          expect(event.reason).toBeUndefined();
        }
      }
      const delivered = await received(targets.QueueUrl!, firstSession, [
        "allow_before",
        "allow_after",
        "sns_before",
        "eb_after",
      ]);
      expect(delivered.find((d) => d.payload.name === "sns_before")?.source).toBe("sns");
      expect(delivered.find((d) => d.payload.name === "eb_after")?.source).toBe("eventBridge");
      expect(delivered.find((d) => d.payload.name === "eb_after")?.payload.context.stopReason).toBe(
        "end_turn",
      );
      for (const d of delivered) {
        expect(first.hookEvents!.some((e) => e.hookEventId === d.payload.hookEventId)).toBe(true);
      }

      const memoryEvents = await poll(
        async () => {
          const events = await aws<{ events: unknown[] }>([
            "bedrock-agentcore",
            "list-events",
            "--memory-id",
            targets.MemoryId!,
            "--actor-id",
            `${runId}_actor`,
            "--session-id",
            firstSession,
            "--include-payloads",
          ]);
          return events.events.length ? events : undefined;
        },
        "memory event attributed to invocation actor (not runtime user)",
        90_000,
      );
      await evidence("actor-memory-events.json", memoryEvents);
      expect(JSON.stringify(memoryEvents)).toContain("PARITY_OVERRIDE");
      const wrongActor = await aws<{ events: unknown[] }>([
        "bedrock-agentcore",
        "list-events",
        "--memory-id",
        targets.MemoryId!,
        "--actor-id",
        `${runId}_user`,
        "--session-id",
        firstSession,
      ]);
      expect(wrongActor.events).toEqual([]);
      try {
        const traces = await poll(
          async () => {
            const value = await retrieveTrace(xrayTraceId);
            return value.traces.length ? value : undefined;
          },
          "trace export",
          90_000,
        );
        await evidence("trace-observation.json", { xrayTraceId, traces, observed: true });
      } catch (error) {
        // Keep the lifecycle checks running, but make missing telemetry evidence explicit in the report.
        await evidence("trace-observation.json", {
          xrayTraceId,
          observed: false,
          error: String(error),
        });
      }

      const callbackSession = randomUUID();
      const toolFlags = [
        "--tools",
        JSON.stringify(inline),
        "--allowed-tools",
        "@parity_lookup",
        "--skills",
        "[]",
        "--model",
        JSON.stringify(model),
        ...budget,
      ];
      const handoff = await cli<Result>([
        "invoke",
        "--harness",
        id,
        "--session-id",
        callbackSession,
        "--prompt",
        "Call parity_lookup with key live exactly once. After its result, reply with the fixture code.",
        "--system-prompt",
        "Always use parity_lookup when asked to look up a key. Never guess. After the tool result, repeat its code and do not call it again.",
        ...toolFlags,
      ]);
      // A streamed tool request is NOT permission to execute it until the final stop reason is tool_use.
      expect(handoff.stopReason).toBe("tool_use");
      const tool = handoff.transcript.find((i) => i.kind === "tool" && i.name === "parity_lookup");
      expect(tool?.toolUseId).toBeTruthy();
      expect(JSON.parse(tool!.input!)).toEqual({ key: "live" });
      expect(handoff.hookEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "allow_tool_before",
            type: "before_tool_call",
            decision: "allow",
          }),
          expect.objectContaining({ name: "allow_after", type: "after_invocation" }),
        ]),
      );
      const code = `FIXTURE_${randomUUID().slice(0, 8)}`;
      const messagesPath = join(work, "tool-result.json");
      await writeFile(
        messagesPath,
        JSON.stringify([
          {
            role: "user",
            content: [
              {
                toolResult: {
                  toolUseId: tool!.toolUseId,
                  status: "success",
                  // Set AGENTCORE_HARNESS_JSON_CALLBACK=1 to exercise the native JSON variant.
                  content:
                    process.env.AGENTCORE_HARNESS_JSON_CALLBACK === "1"
                      ? [{ json: { code } }]
                      : [{ text: JSON.stringify({ code }) }],
                },
              },
            ],
          },
        ]),
      );
      const continued = await cli<Result>([
        "harness",
        "invoke",
        "--id",
        id,
        "--session-id",
        callbackSession,
        "--messages",
        `file://${messagesPath}`,
        ...toolFlags,
      ]);
      expect(continued.stopReason).toBe("end_turn");
      expect(text(continued)).toContain(code);
      expect(continued.hookEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "allow_tool_after",
            type: "after_tool_call",
            decision: "allow",
          }),
          expect.objectContaining({ name: "allow_after", type: "after_invocation" }),
        ]),
      );
      expect(continued.hookEvents?.some((e) => e.name === "allow_tool_before")).toBe(false);
      const callbackDelivery = await received(targets.QueueUrl!, callbackSession, [
        "allow_tool_before",
        "allow_tool_after",
      ]);
      const completion = callbackDelivery.find((d) => d.payload.name === "allow_tool_after")!;
      expect(completion.payload.context.toolUseId).toBe(tool!.toolUseId);
      expect(JSON.stringify(completion.payload.context.toolResult)).toContain(code);

      // A real SDK iterator throws on modeled stream exceptions. Verify the CLI retains
      // already-received hooks and a nonzero exit while documenting, not hiding, a service bug.
      const jsonSession = randomUUID();
      const jsonHandoff = await cli<Result>([
        "harness",
        "invoke",
        "--id",
        id,
        "--session-id",
        jsonSession,
        "--prompt",
        "Call parity_lookup with key live exactly once, then repeat the returned code.",
        ...toolFlags,
      ]);
      expect(jsonHandoff.stopReason).toBe("tool_use");
      const jsonTool = jsonHandoff.transcript.find(
        (i) => i.kind === "tool" && i.name === "parity_lookup",
      );
      expect(jsonTool?.toolUseId).toBeTruthy();
      let jsonResult: Result | undefined;
      let jsonFailure: (Error & { stdout?: string; code?: number }) | undefined;
      try {
        jsonResult = await cli<Result>([
          "harness",
          "invoke",
          "--id",
          id,
          "--session-id",
          jsonSession,
          "--messages",
          JSON.stringify([
            {
              role: "user",
              content: [
                {
                  toolResult: {
                    toolUseId: jsonTool!.toolUseId,
                    status: "success",
                    content: [{ json: { code } }],
                  },
                },
              ],
            },
          ]),
          ...toolFlags,
        ]);
      } catch (error) {
        jsonFailure = error as Error & { stdout?: string; code?: number };
      }
      if (jsonResult) {
        expect(jsonResult.stopReason).toBe("end_turn");
        expect(text(jsonResult)).toContain(code);
        await evidence("json-callback-status.json", { status: "passed", jsonSession });
      } else {
        if (!jsonFailure?.stdout) throw jsonFailure;
        const partial = JSON.parse(jsonFailure.stdout) as Result & {
          error: { name: string; message: string };
        };
        expect(jsonFailure.code).toBe(1);
        expect(partial.error).toMatchObject({
          name: "RuntimeClientError",
          message: "content_type=<json_> | unsupported type",
        });
        expect(partial.hookEvents).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "allow_tool_after", type: "after_tool_call" }),
            expect.objectContaining({ name: "allow_after", type: "after_invocation" }),
          ]),
        );
        await evidence("json-callback-status.json", {
          status: "blocked-by-service",
          jsonSession,
          partial,
        });
      }

      const unchanged = await ready(id);
      for (const key of [
        "model",
        "tools",
        "allowedTools",
        "systemPrompt",
        "maxTokens",
        "maxIterations",
        "timeoutSeconds",
      ] as const) {
        expect(unchanged[key]).toEqual(initial[key]);
      }
      const replacement = [
        lambda("beforeInvocation", "deny_before"),
        lambda("afterInvocation", "allow_after"),
        ...notifications(),
      ];
      await cli([
        "harness",
        "update",
        "--id",
        id,
        "--hooks",
        JSON.stringify(replacement),
        "--client-token",
        randomUUID(),
      ]);
      expect((await ready(id)).hooks).toEqual(replacement);
      await cli(["harness", "update", "--id", id, "--max-tokens", "513"]);
      expect((await ready(id)).hooks).toEqual(replacement);
      const denied = await cli<Result>([
        "harness",
        "invoke",
        "--id",
        id,
        "--prompt",
        "Respond now.",
        ...budget,
      ]);
      expect(denied.stopReason).toBe("hook_stopped");
      expect(denied.hookEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "deny_before",
            decision: "deny",
            reason: "parity-denied",
          }),
          expect.objectContaining({ name: "allow_after", type: "after_invocation" }),
        ]),
      );
      expect(text(denied)).toBe("");
      const deniedDelivery = await received(targets.QueueUrl!, denied.sessionId, [
        "deny_before",
        "allow_after",
        "eb_after",
      ]);
      expect(
        deniedDelivery.find((d) => d.payload.name === "eb_after")?.payload.context.stopReason,
      ).toBe("hook_stopped");

      // Tool denial must prevent client handoff, not merely hide the request in the transcript.
      await cli([
        "harness",
        "update",
        "--id",
        id,
        "--hooks",
        JSON.stringify([
          lambda("beforeToolCall", "deny_tool"),
          lambda("afterInvocation", "allow_after"),
        ]),
      ]);
      await ready(id);
      const deniedTool = await cli<Result>([
        "invoke",
        "--harness",
        id,
        "--prompt",
        "Call parity_lookup with key live exactly once. If it is denied, stop and say DENIED; do not retry.",
        ...toolFlags,
      ]);
      expect(deniedTool.stopReason).not.toBe("tool_use");
      expect(deniedTool.hookEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "deny_tool",
            type: "before_tool_call",
            decision: "deny",
            reason: "parity-denied",
          }),
        ]),
      );
      await cli(["harness", "update", "--id", id, "--hooks", "[]"]);
      expect((await ready(id)).hooks ?? []).toEqual([]);
      const cleared = await cli<Result>([
        "harness",
        "invoke",
        "--id",
        id,
        "--prompt",
        "Say OK",
        "--allowed-tools-json",
        "[]",
        ...budget,
      ]);
      expect(cleared.hookEvents).toBeUndefined();
      expect(cleared.stopReason).toBe("end_turn");
      const native = await cli<Result>([
        "harness",
        "invoke",
        "--id",
        id,
        "--prompt",
        "Say NATIVE_OK",
        "--native-model",
        JSON.stringify({
          liteLlmModelConfig: { modelId: `bedrock/${modelId}`, maxTokens: 64, temperature: 0 },
        }),
        "--tools",
        "[]",
        "--allowed-tools-json",
        "[]",
        ...budget,
      ]);
      expect(native.stopReason).toBe("end_turn");
      expect(text(native)).toContain("NATIVE_OK");
      await evidence("imperative-passed.json", { id, firstSession, callbackSession, code });
    },
  );

  lifecycleTest("CUSTOM_JWT with structured messages and per-request overrides", async () => {
    const username = `${runId}_user`;
    const password = `Parity!9${randomUUID()}`;
    await aws([
      "cognito-idp",
      "admin-create-user",
      "--user-pool-id",
      targets.UserPoolId!,
      "--username",
      username,
      "--message-action",
      "SUPPRESS",
    ]);
    await aws([
      "cognito-idp",
      "admin-set-user-password",
      "--user-pool-id",
      targets.UserPoolId!,
      "--username",
      username,
      "--password",
      password,
      "--permanent",
    ]);
    const auth = await aws<{ AuthenticationResult: { AccessToken: string; IdToken: string } }>([
      "cognito-idp",
      "initiate-auth",
      "--client-id",
      targets.UserPoolClientId!,
      "--auth-flow",
      "USER_PASSWORD_AUTH",
      "--auth-parameters",
      JSON.stringify({ USERNAME: username, PASSWORD: password }),
    ]);
    const tokenFile = join(work, "bearer-token.txt");
    // An earlier cleanup may have created an empty file; writeFile's mode does not chmod it.
    await writeFile(tokenFile, "", { mode: 0o600 });
    await chmod(tokenFile, 0o600);
    await writeFile(tokenFile, auth.AuthenticationResult.AccessToken);
    const created = await cli<{ harness: { harnessId: string } }>([
      "harness",
      "create",
      "--name",
      `${runId}_jwt`,
      "--execution-role-arn",
      targets.RoleArn!,
      "--model",
      JSON.stringify(model),
      "--memory",
      '{"disabled":{}}',
      "--hooks",
      JSON.stringify([
        lambda("beforeInvocation", "allow_jwt"),
        lambda("afterInvocation", "allow_after"),
      ]),
      "--authorizer-configuration",
      JSON.stringify({
        customJWTAuthorizer: {
          discoveryUrl: `https://cognito-idp.${region}.amazonaws.com/${targets.UserPoolId}/.well-known/openid-configuration`,
          allowedClients: [targets.UserPoolClientId],
        },
      }),
      ...budget,
    ]);
    const id = created.harness.harnessId;
    await record({ kind: "harness", id });
    await ready(id);
    try {
      const result = await cli<Result>([
        "invoke",
        "--harness",
        id,
        "--bearer-token",
        `file://${tokenFile}`,
        "--messages",
        JSON.stringify([{ role: "user", content: [{ text: "Respond now." }] }]),
        "--system-prompt",
        "Reply with exactly JWT_PARITY and nothing else.",
        "--model",
        JSON.stringify(model),
        "--tools",
        "[]",
        "--skills",
        "[]",
        "--allowed-tools-json",
        "[]",
        ...budget,
      ]);
      expect(result.stopReason).toBe("end_turn");
      expect(text(result)).toContain("JWT_PARITY");
      expect(result.hookEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "allow_jwt", decision: "allow" }),
          expect.objectContaining({ name: "allow_after", type: "after_invocation" }),
        ]),
      );
      await received(targets.QueueUrl!, result.sessionId, ["allow_jwt", "allow_after"]);
      await evidence("jwt-passed.json", { id, sessionId: result.sessionId });
    } finally {
      await writeFile(tokenFile, "");
    }
  });

  lifecycleTest(
    "packed L3 + upgraded CDK deploy, old-pin sync, in-place replace/remove and no-hooks project",
    async () => {
      const artifact = process.env.AGENTCORE_CDK_PACKAGE;
      if (!artifact)
        throw new Error("AGENTCORE_CDK_PACKAGE must name the newly packed local L3 artifact");
      const name = `${runId}decl`;
      const created = await cli<{ project: { path: string } }>(
        ["create", "--name", name, "--template", "empty", "--skip-git"],
        work,
        600_000,
      );
      const project = created.project.path;
      const cdk = join(project, "agentcore", "cdk");
      const stack = `AgentCore-${name}-default`;
      await promisify(execFile)(
        "npm",
        ["install", "@aws/agentcore-cdk@1.6.0", "aws-cdk-lib@~2.269.0", "--legacy-peer-deps"],
        { cwd: cdk, timeout: 240_000 },
      );
      await cli(
        [
          "add",
          "harness",
          "--name",
          "hooked",
          "--memory",
          '{"mode":"disabled"}',
          "--model",
          JSON.stringify({ provider: "bedrock", modelId }),
        ],
        project,
      );
      await cli(
        [
          "add",
          "harness",
          "--name",
          "plain",
          "--memory",
          '{"mode":"disabled"}',
          "--model",
          JSON.stringify({ provider: "bedrock", modelId }),
        ],
        project,
      );
      const live = async () => {
        const result = await aws<{
          StackResourceSummaries: { ResourceType: string; PhysicalResourceId: string }[];
        }>(["cloudformation", "list-stack-resources", "--stack-name", stack]);
        const harnesses = result.StackResourceSummaries.filter(
          (r) => r.ResourceType === "AWS::BedrockAgentCore::Harness",
        );
        expect(harnesses).toHaveLength(2);
        return Promise.all(
          harnesses.map(async (r) => ready(r.PhysicalResourceId.split("/").at(-1)!)),
        );
      };
      // cli() isolates HOME; this changes only the test's private CLI config, never the developer's.
      await cli(["config", "disableDependencyManagement", "true"], project);
      await cli(["build"], project, 600_000);
      await record({ kind: "stack", id: stack });
      await cli(["deploy", "--yes"], project, 900_000);
      await stackResources(stack);
      const baseline = await live();
      const baselineTemplateResponse = await aws<{ TemplateBody: string }>([
        "cloudformation",
        "get-template",
        "--stack-name",
        stack,
      ]);
      const baselineTemplate =
        typeof baselineTemplateResponse.TemplateBody === "string"
          ? JSON.parse(baselineTemplateResponse.TemplateBody)
          : baselineTemplateResponse.TemplateBody;
      await evidence("old-pin-template.json", baselineTemplate);
      expect(baseline.every((h) => !h.hooks?.length)).toBe(true);
      await evidence("old-pin-deployment.json", {
        harnessIds: baseline.map((h) => h.harnessId),
        lock: JSON.parse(await readFile(join(cdk, "package-lock.json"), "utf8")).packages[
          "node_modules/aws-cdk-lib"
        ],
      });
      const yamlPath = join(project, "app", "hooked", "harness.yaml");
      const baselineYaml = await readFile(yamlPath, "utf8");
      await writeFile(yamlPath, stringify({ ...parse(baselineYaml), hooks: hooks() }));
      await expect(cli(["deploy", "--yes"], project, 600_000)).rejects.toThrow(/hooks/i);
      expect((await live()).map((h) => h.harnessId).sort()).toEqual(
        baseline.map((h) => h.harnessId).sort(),
      );
      await writeFile(yamlPath, baselineYaml);
      await promisify(execFile)(
        "npm",
        ["install", artifact, "aws-cdk-lib@~2.269.0", "--legacy-peer-deps"],
        { cwd: cdk, timeout: 240_000 },
      );
      await cli(["config", "disableDependencyManagement", "false"], project);
      const yaml = parse(await readFile(yamlPath, "utf8"));
      yaml.hooks = hooks();
      // No external service is called: every invocation replaces tools with []. This verifies
      // the newly mapped SigV4 configuration survives deploy without provisioning another target.
      yaml.tools = [
        {
          type: "remote_mcp",
          name: "sigv4_fixture",
          config: {
            remoteMcp: {
              url: "https://parity.invalid/mcp",
              outboundAuth: { awsIam: { service: "lambda", region } },
            },
          },
        },
      ];
      yaml.maxTokens = 512;
      yaml.maxIterations = 3;
      yaml.timeoutSeconds = 90;
      yaml.model.bedrockModelConfig.maxTokens = 256;
      // Opt in to reproducing the live CFN numeric-document coercion defect; the default
      // lifecycle uses a valid string-valued provider document and reports that defect separately.
      const additionalParams =
        process.env.AGENTCORE_HARNESS_NUMERIC_CFN === "1"
          ? {
              inferenceConfig: {
                stopSequences: ["PARITY_NEVER_EMITTED"],
                maxTokens: 256,
                temperature: 0,
              },
            }
          : { requestMetadata: { parity: runId } };
      yaml.model.bedrockModelConfig.additionalParams = additionalParams;
      yaml.environment = {
        agentCoreRuntimeEnvironment: {
          lifecycleConfiguration: { idleRuntimeSessionTimeout: 60, maxLifetime: 600 },
        },
      };
      await writeFile(yamlPath, stringify(yaml));
      await cli(["build"], project, 600_000);
      const lock = JSON.parse(await readFile(join(cdk, "package-lock.json"), "utf8"));
      const installed = lock.packages["node_modules/@aws/agentcore-cdk"];
      expect(installed.resolved).toContain("file:");
      expect(lock.packages["node_modules/aws-cdk-lib"].version).not.toMatch(/^2\.269\./);
      const integrity = `sha512-${createHash("sha512")
        .update(await readFile(artifact.replace(/^file:/, "")))
        .digest("base64")}`;
      expect(installed.integrity).toBe(integrity);
      await evidence("artifact-installed.json", {
        artifact,
        integrity,
        installed,
        cdk: lock.packages["node_modules/aws-cdk-lib"],
      });
      await evidence(
        "vended-cdk-reads-assembly.json",
        await promisify(execFile)(
          "node",
          [join(cdk, "node_modules", "aws-cdk", "bin", "cdk"), "ls", "--app", "cdk.out"],
          { cwd: cdk, timeout: 90_000 },
        ),
      );
      // Record intent before deployment too, so partial failures cannot leave an untracked stack.
      await record({ kind: "stack", id: stack });
      await cli(["deploy", "--yes"], project, 900_000);
      await stackResources(stack);
      const deployed = await live();
      expect(deployed.map((h) => h.harnessId).sort()).toEqual(
        baseline.map((h) => h.harnessId).sort(),
      );
      expect(
        deployed.map((h) => h.environment?.agentCoreRuntimeEnvironment?.agentRuntimeId).sort(),
      ).toEqual(
        baseline.map((h) => h.environment?.agentCoreRuntimeEnvironment?.agentRuntimeId).sort(),
      );
      const templateResponse = await aws<{ TemplateBody: string }>([
        "cloudformation",
        "get-template",
        "--stack-name",
        stack,
      ]);
      const template =
        typeof templateResponse.TemplateBody === "string"
          ? JSON.parse(templateResponse.TemplateBody)
          : templateResponse.TemplateBody;
      await evidence("deployed-template.json", template);
      expect(Object.keys(template.Resources).sort()).toEqual(
        Object.keys(baselineTemplate.Resources).sort(),
      );
      const harnessProperties = Object.values(
        template.Resources as Record<string, { Type: string; Properties: { Hooks?: unknown[] } }>,
      )
        .filter((r) => r.Type === "AWS::BedrockAgentCore::Harness")
        .map((r) => r.Properties);
      expect(harnessProperties.some((p) => p.Hooks?.length === hooks().length)).toBe(true);
      const hooked = deployed.find((h) => h.hooks?.length)!;
      expect(hooked.hooks).toEqual(hooks());
      expect(hooked.tools).toEqual(yaml.tools);
      expect(hooked.model).toMatchObject({
        bedrockModelConfig: { additionalParams },
      });
      const plain = deployed.find((h) => !h.hooks?.length)!;
      expect(plain).toBeTruthy();
      const original = await readFile(yamlPath, "utf8");
      const invoked = await cli<Result>(
        [
          "invoke",
          "--harness",
          "hooked",
          "--prompt",
          "Say PROJECT_OVERRIDE",
          "--system-prompt",
          "Repeat the user's requested words exactly.",
          "--tools",
          "[]",
          "--skills",
          "[]",
          "--allowed-tools-json",
          "[]",
          "--model",
          JSON.stringify(model),
          ...budget,
        ],
        project,
      );
      expect(text(invoked)).toContain("PROJECT_OVERRIDE");
      expect(invoked.hookEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "allow_after", type: "after_invocation" }),
        ]),
      );
      await received(targets.QueueUrl!, invoked.sessionId, ["sns_before", "eb_after"]);
      expect(await readFile(yamlPath, "utf8")).toBe(original);
      const persistentInvoked = await cli<Result>(
        [
          "invoke",
          "--harness",
          "hooked",
          "--prompt",
          "Reply with exactly PERSISTENT_OK.",
          "--tools",
          "[]",
          "--allowed-tools-json",
          "[]",
          ...budget,
        ],
        project,
      );
      expect(persistentInvoked.stopReason).toBe("end_turn");
      expect(text(persistentInvoked)).toContain("PERSISTENT_OK");
      const plainInvoked = await cli<Result>(
        ["invoke", "--harness", "plain", "--prompt", "Say OK", ...budget],
        project,
      );
      expect(plainInvoked.stopReason).toBe("end_turn");
      expect(plainInvoked.hookEvents).toBeUndefined();

      yaml.hooks = [lambda("beforeInvocation", "deny_replacement")];
      await writeFile(yamlPath, stringify(yaml));
      await cli(["deploy", "--yes"], project, 900_000);
      expect((await ready(hooked.harnessId)).hooks).toEqual(yaml.hooks);
      expect((await live()).map((h) => h.harnessId).sort()).toEqual(
        deployed.map((h) => h.harnessId).sort(),
      );
      const denied = await cli<Result>(
        [
          "invoke",
          "--harness",
          "hooked",
          "--prompt",
          "Say OK",
          "--tools",
          "[]",
          "--allowed-tools-json",
          "[]",
          ...budget,
        ],
        project,
      );
      expect(denied.stopReason).toBe("hook_stopped");
      delete yaml.hooks;
      await writeFile(yamlPath, stringify(yaml));
      await expect(cli(["deploy", "--yes"], project, 900_000)).rejects.toThrow("Set hooks: []");
      yaml.hooks = [];
      await writeFile(yamlPath, stringify(yaml));
      await cli(["deploy", "--yes"], project, 900_000);
      expect((await ready(hooked.harnessId)).hooks ?? []).toEqual([]);
      expect((await live()).map((h) => h.harnessId).sort()).toEqual(
        deployed.map((h) => h.harnessId).sort(),
      );
      await evidence("declarative-passed.json", {
        project,
        stack,
        artifact,
        harnessIds: deployed.map((h) => h.harnessId),
      });
    },
  );

  // A narrower rerun for the real omission-vs-PATCH regression found by the full lifecycle.
  test.skipIf(!removalOnly)(
    "declarative explicit hook removal and omission guard regression",
    async () => {
      const artifact = process.env.AGENTCORE_CDK_PACKAGE;
      if (!artifact) throw new Error("AGENTCORE_CDK_PACKAGE must name the locally packed L3");
      const name = `${runId}clear`;
      const created = await cli<{ project: { path: string } }>(
        ["create", "--name", name, "--template", "empty", "--skip-git"],
        work,
        600_000,
      );
      const project = created.project.path;
      await cli(["config", "transactionSearch", "false"], project);
      const cdk = join(project, "agentcore", "cdk");
      await promisify(execFile)("npm", ["install", artifact], { cwd: cdk, timeout: 240_000 });
      const lock = JSON.parse(await readFile(join(cdk, "package-lock.json"), "utf8"));
      const installed = lock.packages["node_modules/@aws/agentcore-cdk"];
      const integrity = `sha512-${createHash("sha512")
        .update(await readFile(artifact.replace(/^file:/, "")))
        .digest("base64")}`;
      expect(installed.integrity).toBe(integrity);
      expect(lock.packages["node_modules/aws-cdk-lib"].version).toMatch(/^2\.278\./);
      await evidence("removal-artifact.json", {
        artifact,
        integrity,
        installed,
        cdk: lock.packages["node_modules/aws-cdk-lib"],
      });
      await cli(
        [
          "add",
          "harness",
          "--name",
          "agent",
          "--memory",
          '{"mode":"disabled"}',
          "--model",
          JSON.stringify({ provider: "bedrock", modelId }),
        ],
        project,
      );
      const yamlPath = join(project, "app", "agent", "harness.yaml");
      const yaml = parse(await readFile(yamlPath, "utf8"));
      yaml.hooks = [lambda("beforeInvocation", "deny_removal")];
      yaml.environmentVariables = { PARITY_LONG: "x".repeat(3000) };
      yaml.environment = {
        agentCoreRuntimeEnvironment: {
          lifecycleConfiguration: { idleRuntimeSessionTimeout: 60, maxLifetime: 600 },
        },
      };
      yaml.model.bedrockModelConfig.maxTokens = 128;
      yaml.model.bedrockModelConfig.temperature = 0;
      yaml.model.bedrockModelConfig.additionalParams = { requestMetadata: { parity: runId } };
      await writeFile(yamlPath, stringify(yaml));
      const stack = `AgentCore-${name}-default`;
      await record({ kind: "stack", id: stack });
      await cli(["deploy", "--yes", "--skip-bootstrap"], project, 900_000);
      await stackResources(stack);
      const resources = await aws<{
        StackResourceSummaries: { ResourceType: string; PhysicalResourceId: string }[];
      }>(["cloudformation", "list-stack-resources", "--stack-name", stack]);
      const resource = resources.StackResourceSummaries.find(
        (r) => r.ResourceType === "AWS::BedrockAgentCore::Harness",
      )!;
      const id = resource.PhysicalResourceId.split("/").at(-1)!;
      const before = await ready(id);
      expect(before.hooks).toEqual(yaml.hooks);
      expect(before.environmentVariables?.PARITY_LONG).toBe("x".repeat(3000));
      const denied = await cli<Result>(
        [
          "invoke",
          "--harness",
          "agent",
          "--prompt",
          "Say OK",
          "--allowed-tools-json",
          "[]",
          ...budget,
        ],
        project,
      );
      expect(denied.stopReason).toBe("hook_stopped");
      expect(denied.hookEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "deny_removal", decision: "deny" }),
        ]),
      );
      delete yaml.hooks;
      await writeFile(yamlPath, stringify(yaml));
      await expect(cli(["deploy", "--yes", "--skip-bootstrap"], project, 900_000)).rejects.toThrow(
        "Set hooks: []",
      );
      expect((await ready(id)).hooks).toEqual(before.hooks);
      await evidence("omission-guard-passed.json", { id, retainedHooks: before.hooks });
      yaml.hooks = [];
      await writeFile(yamlPath, stringify(yaml));
      await cli(["deploy", "--yes", "--skip-bootstrap"], project, 900_000);
      const after = await ready(id);
      await evidence("omission-removal-state.json", { before, after });
      expect(after.hooks ?? []).toEqual([]);
      expect(after.model).toMatchObject({
        bedrockModelConfig: { additionalParams: { requestMetadata: { parity: runId } } },
      });
      expect(after.environment?.agentCoreRuntimeEnvironment?.agentRuntimeId).toBe(
        before.environment?.agentCoreRuntimeEnvironment?.agentRuntimeId,
      );
      const invoked = await cli<Result>(
        [
          "invoke",
          "--harness",
          "agent",
          "--prompt",
          "Reply exactly EXPLICIT_HOOKS_REMOVED",
          "--allowed-tools-json",
          "[]",
          ...budget,
        ],
        project,
      );
      expect(invoked.stopReason).toBe("end_turn");
      expect(text(invoked)).toContain("EXPLICIT_HOOKS_REMOVED");
      expect(invoked.hookEvents).toBeUndefined();
      const templateResponse = await aws<{ TemplateBody: string }>([
        "cloudformation",
        "get-template",
        "--stack-name",
        stack,
      ]);
      const template =
        typeof templateResponse.TemplateBody === "string"
          ? JSON.parse(templateResponse.TemplateBody)
          : templateResponse.TemplateBody;
      await evidence("omission-removal-template.json", template);
      const properties = Object.values(
        template.Resources as Record<string, { Type: string; Properties: { Hooks?: unknown[] } }>,
      ).find((r) => r.Type === "AWS::BedrockAgentCore::Harness")!.Properties;
      expect(properties.Hooks).toEqual([]);
      const policies = Object.values(template.Resources as Record<string, { Type: string }>).filter(
        (r) => r.Type === "AWS::IAM::Policy",
      );
      expect(JSON.stringify(policies)).not.toContain(targets.HookArn);
      await evidence("omission-removal-passed.json", {
        omissionRejected: true,
        removal: "hooks: []",
        project,
        stack,
        id,
        integrity,
        sessionId: invoked.sessionId,
      });
    },
  );
});
