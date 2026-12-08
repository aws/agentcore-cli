import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRootHandler } from "../index";
import {
  createSilentLogger,
  TestCoreClient,
  TestGlobalConfigAccessor,
  testIO,
} from "../../testing";

const TOKEN = "a1234567-1234-1234-1234-123456789012";
const targets = [
  { lambda: { arn: "arn:aws:lambda:us-west-2:123456789012:function:guard:live" } },
  { sns: { arn: "arn:aws:sns:us-west-2:123456789012:notifications" } },
  { eventBridge: { arn: "arn:aws:events:us-west-2:123456789012:event-bus/audit" } },
];
const hooks = ["beforeInvocation", "afterInvocation", "beforeToolCall", "afterToolCall"].flatMap(
  (event) => targets.map((target, i) => ({ [event]: { name: `${event}_${i}`, target } })),
);

async function run(args: string[], core = new TestCoreClient()) {
  const root = createRootHandler(core, {
    io: testIO().io,
    logger: createSilentLogger(),
    globalConfigAccessor: new TestGlobalConfigAccessor(),
  });
  await root.route(["node", "agentcore", "harness", ...args, "--region", "us-west-2", "--json"]);
  return core.harness.calls;
}

describe.each([
  ["create", ["--name", "HookHarness"], "createHarness"],
  ["update", ["--id", "HookHarness-1234567890"], "updateHarness"],
] as const)("harness %s hooks", (command, identity, method) => {
  test("omission does not inject hooks, defaults, or an idempotency token", async () => {
    const calls = await run([command, ...identity]);
    const input = calls.find((call) => call.method === method)!.args[0];
    expect(input).not.toHaveProperty("hooks", []);
    expect(JSON.parse(JSON.stringify(input))).not.toHaveProperty("hooks");
    expect(JSON.parse(JSON.stringify(input))).not.toHaveProperty("clientToken");
  });

  test("every event and target survives without eagerly filling Lambda defaults", async () => {
    const calls = await run([
      command,
      ...identity,
      "--hooks",
      JSON.stringify(hooks),
      "--client-token",
      TOKEN,
    ]);
    expect(calls.find((call) => call.method === method)!.args[0]).toMatchObject({
      hooks,
      clientToken: TOKEN,
    });
  });

  test("native LiteLLM configuration is an explicit alternative to gateway routing", async () => {
    const model = {
      liteLlmModelConfig: {
        modelId: "bedrock/example",
        additionalParams: { fallbacks: ["bedrock/other"] },
      },
    };
    const calls = await run([command, ...identity, "--native-model", JSON.stringify(model)]);
    expect(calls.find((call) => call.method === method)!.args[0]).toMatchObject({ model });
    const core = new TestCoreClient();
    await expect(
      run(
        [
          command,
          ...identity,
          "--native-model",
          JSON.stringify(model),
          "--model",
          '{"bedrockModelConfig":{"modelId":"example"}}',
        ],
        core,
      ),
    ).rejects.toThrow("mutually exclusive");
    expect(core.harness.calls).toEqual([]);
  });

  test("empty array is an explicit replacement, never an optionalValue wrapper", async () => {
    const calls = await run([command, ...identity, "--hooks", "[]"]);
    expect(calls.find((call) => call.method === method)!.args[0]).toMatchObject({ hooks: [] });
  });

  test("reads file:// JSON with optional Lambda settings intact", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentcore-hooks-"));
    try {
      const configured = [
        {
          beforeInvocation: {
            name: "guard",
            target: {
              lambda: { ...targets[0]!.lambda!, timeoutSeconds: 900, failureMode: "allow" },
            },
          },
        },
      ];
      const path = join(dir, "hooks.json");
      await writeFile(path, JSON.stringify(configured));
      const calls = await run([command, ...identity, "--hooks", `file://${path}`]);
      expect(calls.find((call) => call.method === method)!.args[0]).toMatchObject({
        hooks: configured,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each([
    "{invalid",
    "{}",
    '[{"beforeInvocation":{"name":"bad name","target":{"lambda":{"arn":"arn:aws:lambda:us-west-2:123456789012:function:guard"}}}}]',
    JSON.stringify([hooks[0], hooks[0]]),
    JSON.stringify(
      Array.from({ length: 21 }, (_, i) => ({
        beforeInvocation: { name: `guard${i}`, target: targets[0] },
      })),
    ),
    JSON.stringify([{ ...hooks[0], ...hooks[3] }]),
    JSON.stringify([
      { beforeInvocation: { name: "guard", target: { ...targets[0], ...targets[1] } } },
    ]),
    ...[0, 901, 1.5].map((timeoutSeconds) =>
      JSON.stringify([
        {
          beforeInvocation: {
            name: "guard",
            target: { lambda: { ...targets[0]!.lambda!, timeoutSeconds } },
          },
        },
      ]),
    ),
    JSON.stringify([
      {
        beforeInvocation: {
          name: "guard",
          target: { lambda: { ...targets[0]!.lambda!, failureMode: "DENY" } },
        },
      },
    ]),
  ])("rejects invalid hooks before any Core request: %s", async (value) => {
    const core = new TestCoreClient();
    await expect(run([command, ...identity, "--hooks", value], core)).rejects.toThrow();
    expect(core.harness.calls).toEqual([]);
  });

  test("reports a missing input file with the flag and path", async () => {
    await expect(
      run([command, ...identity, "--hooks", "file:///nonexistent-agentcore-hooks.json"]),
    ).rejects.toThrow("could not read '--hooks' from file");
  });

  test("does not consume stdin reserved for secrets or other inputs", async () => {
    await expect(run([command, ...identity, "--hooks", "-"])).rejects.toThrow(
      "'--hooks' cannot be read from stdin here",
    );
  });
});

test.each([
  ["delete", ["--id", "HookHarness-1234567890"], "deleteHarness"],
  [
    "endpoint",
    ["create", "--id", "HookHarness-1234567890", "--name", "stable"],
    "createHarnessEndpoint",
  ],
  [
    "endpoint",
    ["update", "--id", "HookHarness-1234567890", "--qualifier", "stable"],
    "updateHarnessEndpoint",
  ],
  [
    "endpoint",
    ["delete", "--id", "HookHarness-1234567890", "--qualifier", "stable"],
    "deleteHarnessEndpoint",
  ],
] as const)("%s supports idempotency on %s", async (command, args, method) => {
  for (const token of [undefined, TOKEN]) {
    const calls = await run([command, ...args, ...(token ? ["--client-token", token] : [])]);
    const input = calls.find((call) => call.method === method)!.args[0];
    if (token) expect(input).toMatchObject({ clientToken: token });
    else expect(JSON.parse(JSON.stringify(input))).not.toHaveProperty("clientToken");
  }
});
