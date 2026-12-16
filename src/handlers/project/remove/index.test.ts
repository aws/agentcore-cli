import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createRootHandler } from "../../index";
import {
  createSilentLogger,
  expectError,
  initProject,
  TestCoreClient,
  TestGlobalConfigAccessor,
  testIO,
  type TestIOOptions,
} from "../../../testing";
import {
  InputValidationError,
  ResourceNotFoundError,
  UserCancellationError,
} from "../../../errors";
import { projectSpec, writeProjectSpec } from "../add/gateway-test-support";
import { credentialEnvVarName } from "../../../projectSchemas/credential";
import { ENV_LOCAL_RELATIVE_PATH } from "../../../core/project/envLocal";
import { readEnvFile } from "../../../io/envFile";
import { APP_CODE_RETAINED_NOTICE } from "./notice";
import { boxGatewaySpec } from "../../../projectSchemas/project";

const cleanups: Array<() => Promise<void>> = [];
afterEach(() => Promise.all(cleanups.splice(0).map((cleanup) => cleanup())));

async function run(args: string[], ioOptions?: TestIOOptions) {
  const io = testIO(ioOptions);
  const core = new TestCoreClient();
  const root = createRootHandler(core, {
    io: io.io,
    globalConfigAccessor: new TestGlobalConfigAccessor(),
    logger: createSilentLogger(),
  });
  await root.route(["node", "agentcore", ...args]);
  return { io, core };
}

type RemoveCase = {
  label: string;
  commands: string[][];
  specKey: string;
  expectedRemaining: string[];
  showsAppCodeNotice?: boolean;
};

describe("project remove", () => {
  // Verifies that resources are removed from agentcore.json and the correct
  // remaining resources are left.
  test.each<RemoveCase>([
    {
      label: "runtime",
      commands: [["remove", "runtime", "--name", "agent"]],
      specKey: "runtimes",
      expectedRemaining: [],
      showsAppCodeNotice: true,
    },
    {
      label: "evaluator",
      commands: [
        ["add", "evaluator", "code-based", "--name", "custom_eval", "--level", "TOOL_CALL"],
        ["remove", "evaluator", "--name", "custom_eval"],
      ],
      specKey: "evaluators",
      expectedRemaining: [],
      showsAppCodeNotice: true,
    },
    {
      label: "harness",
      commands: [
        ["add", "harness", "--name", "keep_me"],
        ["add", "harness", "--name", "remove_me"],
        ["remove", "harness", "--name", "remove_me"],
      ],
      specKey: "harnesses",
      expectedRemaining: ["keep_me"],
      showsAppCodeNotice: true,
    },
    {
      label: "gateway",
      commands: [
        ["add", "gateway", "--name", "keep"],
        ["add", "gateway", "--name", "remove"],
        ["remove", "gateway", "--name", "remove"],
      ],
      specKey: "agentCoreGateways",
      // The template's runtime keeps its Box gateway.
      expectedRemaining: ["agent-box-egress", "keep"],
    },
    {
      label: "config-bundle",
      commands: [
        [
          "add",
          "config-bundle",
          "--name",
          "OrdersConfig",
          "--components",
          '{"arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/orders-agent":{"configuration":{"temperature":0.2}}}',
        ],
        ["remove", "config-bundle", "--name", "OrdersConfig"],
      ],
      specKey: "configBundles",
      expectedRemaining: [],
    },
    {
      label: "online-eval",
      commands: [
        [
          "add",
          "online-eval",
          "--name",
          "quality",
          "--agent",
          "agent",
          "--evaluators",
          "Builtin.Correctness",
          "--sampling-rate",
          "5",
        ],
        ["remove", "online-eval", "--name", "quality"],
      ],
      specKey: "onlineEvalConfigs",
      expectedRemaining: [],
    },
    {
      label: "memory",
      commands: [
        ["add", "memory", "--name", "recall"],
        ["remove", "memory", "--name", "recall"],
      ],
      specKey: "memories",
      // The box template's own default memory stays.
      expectedRemaining: ["agentMemory"],
    },
  ])("$label", async ({ commands, specKey, expectedRemaining, showsAppCodeNotice }) => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);

    let stderr = "";
    for (const cmd of commands) {
      const { io } = await run(cmd);
      stderr = io.stderr();
    }

    const agentcoreJson = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    const remaining = (agentcoreJson[specKey] ?? []) as { name: string }[];
    // Compared as sets: these tests are about what remove leaves, not the order create writes.
    expect(remaining.map((r) => r.name).sort()).toEqual([...expectedRemaining].sort());
    expect(stderr.includes(APP_CODE_RETAINED_NOTICE)).toBe(showsAppCodeNotice ?? false);
  });

  test("removing a non-existent resource fails with a not-found error", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);
    const before = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).text();

    const removal = run(["remove", "harness", "--name", "ghost"]);
    await expect(removal).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(removal).rejects.toThrow(`no harness named 'ghost' exists in this project`);

    // The spec file is untouched, unlike the old warn-and-rewrite behavior.
    expect(await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).text()).toBe(before);
  });

  test("removing a target of a non-existent gateway names the missing gateway", async () => {
    const { cleanup } = await initProject({ flags: ["--template", "agent-python-strands-box"] });
    cleanups.push(cleanup);
    await expect(
      run(["remove", "gateway-target", "--gateway", "ghost", "--name", "t"]),
    ).rejects.toThrow(`no gateway named 'ghost' exists in this project`);
  });

  test("removing a credential deletes its .env.local entry and reports it", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);
    await run(["add", "credentials", "api-key", "--name", "svc-key", "--api-key", "-"], {
      stdin: "sekret",
    });
    const envPath = join(projectRoot, ENV_LOCAL_RELATIVE_PATH);
    const envKey = credentialEnvVarName("svc-key");
    expect(await Bun.file(envPath).text()).not.toContain("sekret");
    expect((await readEnvFile(envPath))[envKey]).toBe("sekret");

    const { io } = await run(["remove", "credential", "--name", "svc-key"]);

    expect((await projectSpec(projectRoot)).credentials).toEqual([]);
    expect(await Bun.file(envPath).text()).not.toContain(envKey);
    expect(io.stderr()).toContain(`removed '${envKey}' from ${ENV_LOCAL_RELATIVE_PATH}`);
    expect(io.stderr()).toContain("removed credential with name 'svc-key' from project");
  }, 15000);

  test("--json reports a removal and its cleaned environment keys", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);
    await run(["add", "credentials", "api-key", "--name", "svc-key", "--api-key", "-"], {
      stdin: "sekret",
    });
    const envKey = credentialEnvVarName("svc-key");

    const { io } = await run(["remove", "credential", "--name", "svc-key", "--json"]);

    expect(JSON.parse(io.stdout())).toEqual({
      operation: "remove",
      project: { name: "TestProject", path: projectRoot },
      resource: { type: "credential", name: "svc-key" },
      removedEnvironmentKeys: [envKey],
    });
    expect(io.stdout()).not.toContain("removed credential with name");
    expect(io.stderr()).toContain(`removed '${envKey}' from ${ENV_LOCAL_RELATIVE_PATH}`);
  }, 15000);

  test("removing a secret-reference credential leaves .env.local alone", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);
    await run([
      "add",
      "credentials",
      "api-key",
      "--name",
      "ext-key",
      "--api-key-secret-reference",
      '{"secretId":"arn:aws:secretsmanager:us-east-1:123456789012:secret:x","jsonKey":"k"}',
    ]);
    const envPath = join(projectRoot, ENV_LOCAL_RELATIVE_PATH);
    await Bun.write(envPath, "USER_MANAGED=1\n");

    const { io } = await run(["remove", "credential", "--name", "ext-key"]);

    expect((await projectSpec(projectRoot)).credentials).toEqual([]);
    expect(await Bun.file(envPath).text()).toBe("USER_MANAGED=1\n");
    expect(io.stderr()).not.toContain("removed '");
  });

  test("add gateway-target gives no Box notice for an HTTP target in a project without Box", async () => {
    const { cleanup } = await initProject({ flags: ["--template", "agent-python-strands"] });
    cleanups.push(cleanup);
    await run(["add", "gateway", "--name", "tools", "--authorizer-type", "AWS_IAM"]);
    const api = {
      name: "api",
      targetType: "passthrough",
      passthrough: { endpoint: "https://api.example.com", protocolType: "CUSTOM" },
    };

    const { io } = await run([
      "add",
      "gateway-target",
      "--gateway",
      "tools",
      "--target-configuration",
      JSON.stringify(api),
    ]);

    expect(io.stderr()).not.toContain("HTTP target");
  });

  test("remove gateway-target warns when the gateway is left with only HTTP targets", async () => {
    const { cleanup } = await initProject({ flags: ["--template", "agent-python-strands-box"] });
    cleanups.push(cleanup);
    await run(["add", "gateway", "--name", "tools", "--authorizer-type", "AWS_IAM"]);
    await run([
      "add",
      "gateway-target",
      "--gateway",
      "tools",
      "--name",
      "search",
      "--endpoint",
      "https://search.example.com",
    ]);
    const api = {
      name: "api",
      targetType: "passthrough",
      passthrough: { endpoint: "https://api.example.com", protocolType: "CUSTOM" },
    };
    await run([
      "add",
      "gateway-target",
      "--gateway",
      "tools",
      "--target-configuration",
      JSON.stringify(api),
    ]);

    const { io } = await run([
      "remove",
      "gateway-target",
      "--gateway",
      "tools",
      "--name",
      "search",
    ]);

    expect(io.stderr()).toContain(
      "Warning: the gateway 'tools' has only the HTTP target 'api', so build adds no route to it",
    );
  });

  test.each([
    {
      resource: "gateway-target",
      add: [
        "add",
        "gateway-target",
        "--gateway",
        "tools",
        "--name",
        "remove",
        "--endpoint",
        "https://remove.example.com",
      ],
    },
    {
      resource: "gateway-connector",
      add: [
        "add",
        "gateway-connector",
        "--gateway",
        "tools",
        "--name",
        "remove",
        "--connector",
        "web-search",
      ],
    },
  ])("removes a nested $resource while preserving sibling Targets", async ({ resource, add }) => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);
    await run(["add", "gateway", "--name", "tools"]);
    await run([
      "add",
      "gateway-target",
      "--gateway",
      "tools",
      "--name",
      "keep",
      "--endpoint",
      "https://keep.example.com",
    ]);
    await run([...add]);

    const { io } = await run([
      "remove",
      resource,
      "--gateway",
      "tools",
      "--name",
      "remove",
      "--json",
    ]);

    const agentcoreJson = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    const tools = agentcoreJson.agentCoreGateways.find(
      (gateway: { name: string }) => gateway.name === "tools",
    );
    expect(tools.targets.map((target: { name: string }) => target.name)).toEqual(["keep"]);
    expect(JSON.parse(io.stdout())).toEqual({
      operation: "remove",
      project: { name: "TestProject", path: projectRoot },
      resource: {
        type: resource,
        name: "remove",
        parent: { type: "gateway", name: "tools" },
      },
      removedEnvironmentKeys: [],
    });
  });

  test("removes a payment manager with its connectors while preserving reusable credentials", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);
    await run(["add", "credentials", "payment", "--name", "shared", "--provider", "CoinbaseCDP"]);
    await run(["add", "payment-manager", "--name", "keep"]);
    await run(["add", "payment-manager", "--name", "remove"]);
    await run([
      "add",
      "payment-connector",
      "--manager",
      "remove",
      "--name",
      "connector",
      "--credential",
      "shared",
    ]);

    await run(["remove", "payment-manager", "--name", "remove"]);

    const agentcoreJson = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(agentcoreJson.payments.map((manager: { name: string }) => manager.name)).toEqual([
      "keep",
    ]);
    expect(agentcoreJson.credentials).toEqual([
      {
        authorizerType: "PaymentCredentialProvider",
        name: "shared",
        provider: "CoinbaseCDP",
      },
    ]);
  });

  test("removes a nested payment connector while preserving siblings and credentials", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);
    await run(["add", "credentials", "payment", "--name", "shared", "--provider", "CoinbaseCDP"]);
    await run(["add", "payment-manager", "--name", "payments"]);
    await run([
      "add",
      "payment-connector",
      "--manager",
      "payments",
      "--name",
      "keep",
      "--credential",
      "shared",
    ]);
    await run([
      "add",
      "payment-connector",
      "--manager",
      "payments",
      "--name",
      "remove",
      "--credential",
      "shared",
    ]);

    const { io } = await run([
      "remove",
      "payment-connector",
      "--manager",
      "payments",
      "--name",
      "remove",
      "--json",
    ]);

    const agentcoreJson = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(
      agentcoreJson.payments[0].connectors.map((connector: { name: string }) => connector.name),
    ).toEqual(["keep"]);
    expect(agentcoreJson.credentials).toEqual([
      {
        authorizerType: "PaymentCredentialProvider",
        name: "shared",
        provider: "CoinbaseCDP",
      },
    ]);
    expect(JSON.parse(io.stdout())).toEqual({
      operation: "remove",
      project: { name: "TestProject", path: projectRoot },
      resource: {
        type: "payment-connector",
        name: "remove",
        parent: { type: "payment-manager", name: "payments" },
      },
      removedEnvironmentKeys: [],
    });
  });

  // Verifies that missing required inputs are rejected before calling the manager.
  test.each<[string, string[]]>([
    ["missing resource argument", ["remove", "--name", "x"]],
    ["missing --name flag", ["remove", "harness"]],
    ["missing --gateway for a Target", ["remove", "gateway-target", "--name", "target"]],
    [
      "missing --manager for a payment connector",
      ["remove", "payment-connector", "--name", "connector"],
    ],
    [
      "--gateway on a non-Target resource",
      ["remove", "gateway", "--gateway", "tools", "--name", "tools"],
    ],
    [
      "--engine on a non-policy resource",
      ["remove", "gateway", "--engine", "Guardrails", "--name", "tools"],
    ],
    [
      "--manager on a non-payment-connector resource",
      ["remove", "payment-manager", "--manager", "payments", "--name", "payments"],
    ],
  ])("%s", async (_label, args) => {
    const { cleanup } = await initProject({ flags: ["--template", "agent-python-strands-box"] });
    cleanups.push(cleanup);
    await expect(run(args)).rejects.toBeInstanceOf(InputValidationError);
  });

  async function addPolicy(engine: string, name: string): Promise<void> {
    await run([
      "add",
      "policy",
      "--engine",
      engine,
      "--name",
      name,
      "--statement",
      "forbid (principal, action, resource);",
    ]);
  }

  test.each([
    ["with --engine", ["--engine", "Guardrails"]],
    ["resolving the engine from an unambiguous name", []],
  ])("removes a policy from its engine %s", async (_label, engineArgs) => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);
    await run(["add", "policy-engine", "--name", "Guardrails"]);
    await addPolicy("Guardrails", "DenyAll");

    const { io } = await run(["remove", "policy", "--name", "DenyAll", ...engineArgs, "--json"]);

    expect((await projectSpec(projectRoot)).policyEngines[0].policies).toEqual([]);
    expect(JSON.parse(io.stdout())).toEqual({
      operation: "remove",
      project: { name: "TestProject", path: projectRoot },
      resource: {
        type: "policy",
        name: "DenyAll",
        parent: { type: "policy-engine", name: "Guardrails" },
      },
      removedEnvironmentKeys: [],
    });
  });

  test("rejects an ambiguous policy name without --engine", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);
    await run(["add", "policy-engine", "--name", "First"]);
    await run(["add", "policy-engine", "--name", "Second"]);
    await addPolicy("First", "DenyAll");
    // Duplicate policy names cannot be added through the CLI, so seed the
    // second one by editing the spec the way a user would.
    const spec = await projectSpec(projectRoot);
    spec.policyEngines[1].policies = spec.policyEngines[0].policies;
    await writeProjectSpec(projectRoot, spec);

    await expect(run(["remove", "policy", "--name", "DenyAll"])).rejects.toThrow(
      "exists in multiple engines: First, Second",
    );
  });

  test("removing an engine strips gateway references", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);
    await run(["add", "gateway", "--name", "tools"]);
    await run(["add", "policy-engine", "--name", "Guardrails", "--attach-to-gateways", "tools"]);

    await run(["remove", "policy-engine", "--name", "Guardrails"]);

    const spec = await projectSpec(projectRoot);
    expect(spec.policyEngines).toEqual([]);
    expect(spec.agentCoreGateways[0].policyEngineConfiguration).toBeUndefined();
  });
});

describe("project remove all", () => {
  async function populatedProject(): Promise<string> {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);
    await run(["add", "harness", "--name", "my_harness"]);
    await run(["add", "gateway", "--name", "tools"]);
    await run([
      "add",
      "gateway-target",
      "--gateway",
      "tools",
      "--name",
      "search",
      "--endpoint",
      "https://search.example.com",
    ]);
    await run(["add", "credentials", "api-key", "--name", "svc-key", "--api-key", "-"], {
      stdin: "sekret",
    });
    await run(["add", "memory", "--name", "recall"]);
    await run(["add", "policy-engine", "--name", "Guardrails"]);
    await run([
      "add",
      "policy",
      "--engine",
      "Guardrails",
      "--name",
      "DenyAll",
      "--statement",
      "forbid (principal, action, resource);",
    ]);
    await run(["add", "payment-manager", "--name", "payments"]);
    await run([
      "add",
      "config-bundle",
      "--name",
      "OrdersConfig",
      "--components",
      '{"arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/orders-agent":{"configuration":{"temperature":0.2}}}',
    ]);
    const spec = await projectSpec(projectRoot);
    spec.knowledgeBases = [
      { name: "catalog", dataSources: [{ type: "S3", uri: "s3://example-documents/catalog" }] },
    ];
    spec.toolRuntimes = [
      {
        name: "lookup",
        toolDefinition: {
          name: "lookup",
          description: "Look up a product",
          inputSchema: { type: "object" },
        },
        compute: {
          host: "AgentCoreRuntime",
          implementation: { language: "Python", path: "tools", handler: "handler.main" },
        },
      },
    ];
    await writeProjectSpec(projectRoot, spec);
    return projectRoot;
  }

  test("--yes empties every resource collection while keeping non-resource fields", async () => {
    const projectRoot = await populatedProject();
    const before = await projectSpec(projectRoot);
    const envPath = join(projectRoot, ENV_LOCAL_RELATIVE_PATH);
    const envKey = credentialEnvVarName("svc-key");

    const { io } = await run(["remove", "all", "--yes"]);

    const spec = await projectSpec(projectRoot);
    for (const collection of [
      "runtimes",
      "memories",
      "knowledgeBases",
      "credentials",
      "evaluators",
      "onlineEvalConfigs",
      "agentCoreGateways",
      "policyEngines",
      "configBundles",
      "harnesses",
    ]) {
      expect(spec[collection]).toEqual([]);
    }
    for (const collection of ["toolRuntimes", "payments"]) {
      expect(spec[collection]).toBeUndefined();
    }
    for (const field of [
      "datasets",
      "abTests",
      "unassignedTargets",
      "httpGateways",
      "capacityProviders",
    ]) {
      expect(spec).not.toHaveProperty(field);
    }
    expect(spec.name).toBe(before.name);
    expect(spec.version).toBe(before.version);
    expect(spec.managedBy).toBe(before.managedBy);

    // Removal stays spec-level: scaffolded code and the credential's env entry.
    expect(existsSync(join(projectRoot, "app", "agent"))).toBe(true);
    expect(await Bun.file(envPath).text()).not.toContain(envKey);
    expect(io.stderr()).toContain(`removed '${envKey}' from ${ENV_LOCAL_RELATIVE_PATH}`);
    expect(io.stderr()).toContain("removed all resources from project");
    expect(io.stderr()).toContain(APP_CODE_RETAINED_NOTICE);
    expect(io.stdout()).toBe("");
  });

  test("reports the removal as JSON under --json", async () => {
    const projectRoot = await populatedProject();
    const envKey = credentialEnvVarName("svc-key");

    const { io } = await run(["remove", "all", "--yes", "--json"]);

    expect(JSON.parse(io.stdout())).toEqual({
      operation: "remove",
      project: { name: "TestProject", path: projectRoot },
      resource: { type: "all" },
      removedEnvironmentKeys: [envKey],
      removedTargetOverrides: [],
    });
  });

  test("prompts on a TTY and proceeds on 'y'", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);

    const { io } = await run(["remove", "all"], { isTTY: true, stdin: "y\n" });

    expect(io.stderr()).toContain("Remove every resource from project 'TestProject'?");
    expect((await projectSpec(projectRoot)).runtimes).toEqual([]);
  });

  test("declining the prompt cancels without touching the spec", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);
    const before = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).text();

    await expect(run(["remove", "all"], { isTTY: true, stdin: "n\n" })).rejects.toBeInstanceOf(
      UserCancellationError,
    );

    expect(await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).text()).toBe(before);
  });

  test("without --yes and without a TTY it fails rather than proceeding", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);
    const before = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).text();

    const removal = run(["remove", "all"]);
    await expect(removal).rejects.toBeInstanceOf(InputValidationError);
    await expect(removal).rejects.toThrow(/--yes/);

    expect(await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).text()).toBe(before);
  });

  test("rejects --name alongside all", async () => {
    const { cleanup } = await initProject({ flags: ["--template", "agent-python-strands-box"] });
    cleanups.push(cleanup);
    await expect(run(["remove", "all", "--name", "x", "--yes"])).rejects.toThrow(
      "--name is not valid when removing all resources",
    );
  });

  test("is idempotent on an already-empty project", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);
    await run(["remove", "all", "--yes"]);
    await run(["remove", "all", "--yes"]);

    expect((await projectSpec(projectRoot)).runtimes).toEqual([]);
  });
});

describe("project remove in a Box project", () => {
  /**
   * A Box project as `agentcore create` writes it from a template with a box profile:
   * `projectType: "box"` and a Box gateway for its runtime `agent`.
   */
  async function boxProjectWithoutTargets(): Promise<string> {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-strands-box"],
    });
    cleanups.push(cleanup);
    const spec = await projectSpec(projectRoot);
    expect(spec.projectType).toBe("box");
    expect(spec.agentCoreGateways).toEqual([boxGatewaySpec("agent", "agent-python-strands-box")]);
    return projectRoot;
  }

  async function boxProject(): Promise<string> {
    const projectRoot = await boxProjectWithoutTargets();
    await run([
      "add",
      "gateway-target",
      "--gateway",
      "agent-box-egress",
      "--target-configuration",
      JSON.stringify({
        name: "weather",
        targetType: "passthrough",
        passthrough: { endpoint: "https://weather.example.com" },
        outboundAuth: { type: "GATEWAY_IAM_ROLE", service: "execute-api" },
      }),
    ]);
    return projectRoot;
  }

  test("create from a template that is not a Box template writes no projectType and no Box gateway", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-typescript-vercel"],
    });
    cleanups.push(cleanup);

    const spec = await projectSpec(projectRoot);
    expect(spec).not.toHaveProperty("projectType");
    expect(spec.agentCoreGateways ?? []).toEqual([]);
  });

  test("add gateway-target --gateway agent-box-egress adds the target to its entry", async () => {
    const projectRoot = await boxProject();

    const spec = await projectSpec(projectRoot);
    expect(spec.agentCoreGateways).toMatchObject([
      { name: "agent-box-egress", targets: [{ name: "weather", targetType: "passthrough" }] },
    ]);
  });

  test("remove gateway-target of the last target keeps the entry", async () => {
    const projectRoot = await boxProject();

    await run(["remove", "gateway-target", "--gateway", "agent-box-egress", "--name", "weather"]);

    const spec = await projectSpec(projectRoot);
    expect(spec.agentCoreGateways).toMatchObject([{ name: "agent-box-egress", targets: [] }]);
    expect(spec.projectType).toBe("box");
  });

  test.each([[[]], [["--json"]]])(
    "remove gateway --name agent-box-egress %j is refused",
    async (extra) => {
      const projectRoot = await boxProject();

      await expect(
        run(["remove", "gateway", "--name", "agent-box-egress", ...extra]),
      ).rejects.toThrow(/is bound to runtime 'agent' and cannot be removed/);
      const spec = await projectSpec(projectRoot);
      expect(spec.agentCoreGateways).toMatchObject([{ name: "agent-box-egress" }]);
      expect(spec.projectType).toBe("box");
    },
  );

  test("remove gateway of a gateway named like a Box gateway works in a project without projectType", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-typescript-vercel"],
    });
    cleanups.push(cleanup);
    await run(["add", "gateway", "--name", "agent-box-egress"]);

    await run(["remove", "gateway", "--name", "agent-box-egress"]);

    const after = await projectSpec(projectRoot);
    expect(after).not.toHaveProperty("projectType");
    expect(after.agentCoreGateways).toEqual([]);
  });

  test("remove runtime says that the Box gateway and its targets went with it", async () => {
    const projectRoot = await boxProject();

    const { io } = await run(["remove", "runtime", "--name", "agent"]);

    expect(io.stderr()).toContain(
      "removed gateway 'agent-box-egress' and its 1 target: it is bound to runtime 'agent'",
    );
    expect((await projectSpec(projectRoot)).agentCoreGateways).toEqual([]);
  });

  test("remove runtime --json lists the removed Box gateway", async () => {
    const projectRoot = await boxProject();

    const { io } = await run(["remove", "runtime", "--name", "agent", "--json"]);

    expect(JSON.parse(io.stdout())).toEqual({
      operation: "remove",
      project: { name: expect.any(String), path: projectRoot },
      resource: { type: "runtime", name: "agent" },
      removedEnvironmentKeys: [],
      removedGateways: [{ name: "agent-box-egress", targetCount: 1 }],
      removedTargetOverrides: [],
    });
  });

  test("remove runtime leaves out the target clause for a Box gateway with no targets", async () => {
    await boxProjectWithoutTargets();

    const { io } = await run(["remove", "runtime", "--name", "agent"]);

    expect(io.stderr()).toContain(
      "removed gateway 'agent-box-egress': it is bound to runtime 'agent'",
    );
  });

  test("remove all removes the gateway entries and keeps projectType", async () => {
    const projectRoot = await boxProject();

    await run(["remove", "all", "--yes"]);

    const spec = await projectSpec(projectRoot);
    expect(spec.projectType).toBe("box");
    expect(spec.agentCoreGateways).toEqual([]);
  });
});

describe("project remove target-override", () => {
  const VPC = {
    subnets: ["subnet-0aaaaaaaaaaaaaaaa"],
    securityGroups: ["sg-0aaaaaaaaaaaaaaaa"],
  };

  async function projectWithOverrides(): Promise<string> {
    const { projectRoot, cleanup } = await initProject();
    cleanups.push(cleanup);
    const spec = await projectSpec(projectRoot);
    const runtime = (name: string) => ({
      name,
      build: "CodeZip",
      entrypoint: "main.py",
      codeLocation: `app/${name}`,
      runtimeVersion: "PYTHON_3_13",
    });
    spec.runtimes = [runtime("agent"), runtime("other")];
    spec.targetOverrides = {
      prod: {
        tags: { env: "prod" },
        runtimes: {
          agent: { networkMode: "VPC", networkConfig: VPC, tags: { env: "prod" } },
          other: { envVars: [{ name: "STAGE", value: "prod" }] },
        },
      },
      dev: { runtimes: { agent: { envVars: [{ name: "STAGE", value: "dev" }] } } },
    };
    await writeProjectSpec(projectRoot, spec);
    return projectRoot;
  }

  test("removes one field of a runtime's override and keeps the rest", async () => {
    const projectRoot = await projectWithOverrides();

    const { io } = await run([
      "remove",
      "target-override",
      "--target",
      "prod",
      "--runtime",
      "agent",
      "--field",
      "tags",
    ]);

    expect((await projectSpec(projectRoot)).targetOverrides.prod.runtimes.agent).toEqual({
      networkMode: "VPC",
      networkConfig: VPC,
    });
    expect(io.stderr()).toBe(
      "removed tags of runtime 'agent' for target 'prod' in project 'TestProject'",
    );
  });

  test("removes the objects a removal leaves empty", async () => {
    const projectRoot = await projectWithOverrides();

    await run(["remove", "target-override", "--target", "dev", "--runtime", "agent"]);
    expect((await projectSpec(projectRoot)).targetOverrides).not.toHaveProperty("dev");

    await run(["remove", "target-override", "--target", "prod"]);
    expect(await projectSpec(projectRoot)).not.toHaveProperty("targetOverrides");
  });

  test("--field tags without --runtime removes the project tags override", async () => {
    const projectRoot = await projectWithOverrides();

    const { io } = await run(["remove", "target-override", "--target", "prod", "--field", "tags"]);

    expect(io.stderr()).toBe("removed project tags for target 'prod' in project 'TestProject'");
    expect((await projectSpec(projectRoot)).targetOverrides.prod).not.toHaveProperty("tags");
  });

  test("warns, and still removes, when what is left is invalid for the target", async () => {
    const projectRoot = await projectWithOverrides();

    const { io } = await run([
      "remove",
      "target-override",
      "--target",
      "prod",
      "--runtime",
      "agent",
      "--field",
      "networkConfig",
      "--json",
    ]);

    const result = JSON.parse(io.stdout());
    expect(result.override.runtimes.agent).toEqual({ networkMode: "VPC", tags: { env: "prod" } });
    expect(result.notes).toEqual([
      "Warning: target 'prod' no longer deploys:\n" +
        '  - runtime "agent".networkConfig: networkConfig is required when networkMode is VPC',
    ]);
    expect((await projectSpec(projectRoot)).targetOverrides.prod.runtimes.agent).toEqual({
      networkMode: "VPC",
      tags: { env: "prod" },
    });
  });

  test("remove runtime removes the runtime's overrides from every target, and says so", async () => {
    const projectRoot = await projectWithOverrides();

    const { io } = await run(["remove", "runtime", "--name", "agent"]);

    expect(io.stderr()).toContain(
      "removed target override of runtime 'agent' for target 'prod'\n" +
        "removed target override of runtime 'agent' for target 'dev'",
    );
    expect((await projectSpec(projectRoot)).targetOverrides).toEqual({
      prod: {
        tags: { env: "prod" },
        runtimes: { other: { envVars: [{ name: "STAGE", value: "prod" }] } },
      },
    });
  });

  test("remove runtime --json lists the removed overrides by name, without their values", async () => {
    await projectWithOverrides();

    const { io } = await run(["remove", "runtime", "--name", "other", "--json"]);

    const result = JSON.parse(io.stdout());
    expect(result.removedTargetOverrides).toEqual([{ target: "prod", runtime: "other" }]);
    expect(io.stdout()).not.toContain("STAGE");
  });

  test("remove all keeps the project tags overrides and drops every runtime override", async () => {
    const projectRoot = await projectWithOverrides();

    const { io } = await run(["remove", "all", "--yes", "--json"]);

    expect(JSON.parse(io.stdout()).removedTargetOverrides).toEqual([
      { target: "prod", runtime: "agent" },
      { target: "prod", runtime: "other" },
      { target: "dev", runtime: "agent" },
    ]);
    expect((await projectSpec(projectRoot)).targetOverrides).toEqual({
      prod: { tags: { env: "prod" } },
    });
  });

  test.each<
    [label: string, args: string[], message: string, errorType: Parameters<typeof expectError>[2]]
  >([
    ["a missing --target", [], "required option '--target' not specified", InputValidationError],
    ["--name", ["--target", "prod", "--name", "x"], "--name is not valid", InputValidationError],
    [
      "a runtime field without --runtime",
      ["--target", "prod", "--field", "envVars"],
      "--field envVars is a runtime field",
      InputValidationError,
    ],
    [
      "a target with no overrides",
      ["--target", "gamma"],
      "target 'gamma' has no overrides",
      ResourceNotFoundError,
    ],
    [
      "a runtime the target does not override",
      ["--target", "dev", "--runtime", "other"],
      "target 'dev' has no override for runtime 'other'",
      ResourceNotFoundError,
    ],
    [
      "a field the runtime's override lacks",
      ["--target", "dev", "--runtime", "agent", "--field", "tags"],
      "target 'dev' has no override of tags for runtime 'agent'",
      ResourceNotFoundError,
    ],
  ])("rejects %s", async (_label, args, message, errorType) => {
    await projectWithOverrides();

    await expectError(run(["remove", "target-override", ...args]), message, errorType);
  });

  test("--target and --field are refused for other resources", async () => {
    await projectWithOverrides();

    await expect(run(["remove", "runtime", "--name", "agent", "--target", "prod"])).rejects.toThrow(
      "--target is valid only when removing a target-override",
    );
  });
});
