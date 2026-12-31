import { afterEach, describe, expect, test } from "bun:test";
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
import { DeserializationError, InputValidationError } from "../../../../errors";

const cleanups: Array<() => Promise<void>> = [];
afterEach(() => Promise.all(cleanups.splice(0).map((cleanup) => cleanup())));

async function run(args: string[], opts?: { core?: TestCoreClient }) {
  const io = testIO();
  const core = opts?.core ?? new TestCoreClient();
  const root = createRootHandler(core, {
    io: io.io,
    globalConfigAccessor: new TestGlobalConfigAccessor(),
    logger: createSilentLogger(),
  });
  await root.route(["node", "agentcore", ...args]);
  return { io, core };
}

describe("project add online-eval", () => {
  test.each<[string, string[], Record<string, unknown>]>([
    [
      "minimal — agent source",
      [
        "--name",
        "x",
        "--agent",
        "agent",
        "--evaluators",
        "Builtin.Correctness",
        "--sampling-rate",
        "50",
      ],
      { agent: "agent", evaluators: ["Builtin.Correctness"], samplingRate: 50 },
    ],
    [
      "custom log-group source",
      [
        "--name",
        "x",
        "--log-group-name",
        "/aws/foo",
        "--evaluators",
        "Builtin.Correctness",
        "--sampling-rate",
        "50",
      ],
      { logGroupNames: ["/aws/foo"], evaluators: ["Builtin.Correctness"], samplingRate: 50 },
    ],
    [
      "agent source with endpoint",
      [
        "--name",
        "x",
        "--agent",
        "agent",
        "--endpoint",
        "PROD",
        "--evaluators",
        "Builtin.Correctness",
        "--sampling-rate",
        "10",
      ],
      { agent: "agent", endpoint: "PROD" },
    ],
    [
      "service-name filter on a custom source",
      [
        "--name",
        "x",
        "--log-group-name",
        "/aws/foo",
        "--service-name",
        "svc",
        "--evaluators",
        "Builtin.Correctness",
        "--sampling-rate",
        "25",
      ],
      { logGroupNames: ["/aws/foo"], serviceNames: ["svc"] },
    ],
    [
      "description",
      [
        "--name",
        "x",
        "--log-group-name",
        "/aws/foo",
        "--evaluators",
        "Builtin.Correctness",
        "--sampling-rate",
        "5",
        "--description",
        "monitor prod",
      ],
      { description: "monitor prod" },
    ],
    [
      "enable-on-create false",
      [
        "--name",
        "x",
        "--agent",
        "agent",
        "--evaluators",
        "Builtin.Correctness",
        "--sampling-rate",
        "5",
        "--enable-on-create",
        "false",
      ],
      { enableOnCreate: false },
    ],
    [
      "session timeout",
      [
        "--name",
        "x",
        "--agent",
        "agent",
        "--evaluators",
        "Builtin.Correctness",
        "--sampling-rate",
        "5",
        "--session-timeout-minutes",
        "45",
      ],
      { sessionTimeoutMinutes: 45 },
    ],
    [
      "tags",
      [
        "--name",
        "x",
        "--log-group-name",
        "/aws/foo",
        "--evaluators",
        "Builtin.Correctness",
        "--sampling-rate",
        "5",
        "--tags",
        "team=ml",
        "--tags",
        "env=prod",
      ],
      { tags: { team: "ml", env: "prod" } },
    ],
  ])("%s", async (_label, flags, expected) => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-minimal"],
    });
    cleanups.push(cleanup);
    await run(["add", "online-eval", ...flags]);

    const agentcoreJson = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    const config = agentcoreJson.onlineEvalConfigs.find((c: { name: string }) => c.name === "x");
    expect(config).toMatchObject(expected);
  });

  test.each<[string, string[], string | undefined]>([
    ["no FailureAnalysis", ["--agent", "agent", "--evaluators", "Builtin.Correctness"], undefined],
    [
      "FailureAnalysis on an agent source",
      ["--agent", "agent", "--evaluators", "Builtin.FailureAnalysis"],
      "--application-name <application-name>",
    ],
    [
      "FailureAnalysis with a service name",
      [
        "--log-group-name",
        "/aws/foo",
        "--service-name",
        "svc",
        "--evaluators",
        "Builtin.FailureAnalysis",
      ],
      "--application-name svc",
    ],
  ])("Insights note with %s", async (_label, flags, application) => {
    const { cleanup } = await initProject({ flags: ["--template", "agent-python-minimal"] });
    cleanups.push(cleanup);
    const { io } = await run([
      "add",
      "online-eval",
      "--name",
      "x",
      "--sampling-rate",
      "5",
      ...flags,
    ]);
    if (application === undefined) {
      expect(io.stderr()).not.toContain("Insights");
    } else {
      expect(io.stderr()).toContain("become available after you deploy");
      expect(io.stderr()).toContain(application);
    }
  });

  test("keeps a hand-written session timeout and writes none when the flag is absent", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-minimal"],
    });
    cleanups.push(cleanup);
    const source = ["--agent", "agent", "--evaluators", "Builtin.Correctness"];
    await run(["add", "online-eval", "--name", "first", "--sampling-rate", "5", ...source]);

    const specPath = join(projectRoot, "agentcore", "agentcore.json");
    const spec = await Bun.file(specPath).json();
    spec.onlineEvalConfigs[0].sessionTimeoutMinutes = 45;
    await Bun.write(specPath, JSON.stringify(spec));

    await run(["add", "online-eval", "--name", "second", "--sampling-rate", "5", ...source]);

    const saved = await Bun.file(specPath).json();
    expect(saved.onlineEvalConfigs[0]).toMatchObject({ name: "first", sessionTimeoutMinutes: 45 });
    expect(saved.onlineEvalConfigs[1].name).toBe("second");
    expect(saved.onlineEvalConfigs[1]).not.toHaveProperty("sessionTimeoutMinutes");
  });

  test("rejects a duplicate online-eval name", async () => {
    const { cleanup } = await initProject({ flags: ["--template", "agent-python-minimal"] });
    cleanups.push(cleanup);
    const flags = [
      "--name",
      "x",
      "--log-group-name",
      "/aws/foo",
      "--evaluators",
      "Builtin.Correctness",
      "--sampling-rate",
      "50",
    ];
    await run(["add", "online-eval", ...flags]);
    await expect(run(["add", "online-eval", ...flags])).rejects.toBeInstanceOf(
      InputValidationError,
    );
  });

  test("rejects an evaluator name that is not declared in the project", async () => {
    const { cleanup } = await initProject({ flags: ["--template", "agent-python-minimal"] });
    cleanups.push(cleanup);

    await expectError(
      run([
        "add",
        "online-eval",
        "--name",
        "x",
        "--agent",
        "agent",
        "--evaluators",
        "not_in_project",
        "--sampling-rate",
        "50",
      ]),
      'unknown evaluator "not_in_project"',
      InputValidationError,
    );
  });

  test("rejects more than ten evaluators", async () => {
    const { cleanup } = await initProject({ flags: ["--template", "agent-python-minimal"] });
    cleanups.push(cleanup);

    await expectError(
      run([
        "add",
        "online-eval",
        "--name",
        "x",
        "--agent",
        "agent",
        "--evaluators",
        ...Array.from({ length: 11 }, (_, index) => `Builtin.Evaluator${index}`),
        "--sampling-rate",
        "50",
      ]),
      "At most 10 evaluators may be selected",
      InputValidationError,
    );
  });

  test("rejects when the existing spec is invalid", async () => {
    const { projectRoot, cleanup } = await initProject({
      flags: ["--template", "agent-python-minimal"],
    });
    cleanups.push(cleanup);

    const specPath = join(projectRoot, "agentcore", "agentcore.json");
    const spec = await Bun.file(specPath).json();
    spec.unknownField = "bad";
    await Bun.write(specPath, JSON.stringify(spec));

    await expect(
      run([
        "add",
        "online-eval",
        "--name",
        "x",
        "--agent",
        "a",
        "--evaluators",
        "e",
        "--sampling-rate",
        "5",
      ]),
    ).rejects.toBeInstanceOf(DeserializationError);
  });

  test.each<[string, string[], string?]>([
    [
      "missing --name",
      ["--log-group-name", "/x", "--evaluators", "e", "--sampling-rate", "10"],
      "required option '--name' not specified",
    ],
    [
      "missing --sampling-rate",
      ["--name", "x", "--log-group-name", "/x", "--evaluators", "e"],
      "required option '--sampling-rate' not specified",
    ],
    [
      "deployed name over the 48-character service limit",
      [
        "--name",
        `o${"x".repeat(28)}`,
        "--log-group-name",
        "/x",
        "--evaluators",
        "e",
        "--sampling-rate",
        "10",
      ],
      `Online-eval config deployed name 'TestProject_default_o${"x".repeat(28)}' is 49 characters. The maximum is 48.`,
    ],
    [
      "--agent and --log-group-name are mutually exclusive",
      [
        "--name",
        "x",
        "--agent",
        "a",
        "--log-group-name",
        "/x",
        "--evaluators",
        "e",
        "--sampling-rate",
        "10",
      ],
    ],
    [
      "neither --agent nor --log-group-name",
      ["--name", "x", "--evaluators", "e", "--sampling-rate", "10"],
    ],
    ["no evaluator", ["--name", "x", "--agent", "a", "--sampling-rate", "10"]],
    [
      "--session-timeout-minutes above the service maximum",
      [
        "--name",
        "x",
        "--agent",
        "agent",
        "--evaluators",
        "Builtin.Correctness",
        "--sampling-rate",
        "10",
        "--session-timeout-minutes",
        "1441",
      ],
      "<=1440",
    ],
    [
      "--endpoint without --agent",
      [
        "--name",
        "x",
        "--log-group-name",
        "/x",
        "--endpoint",
        "PROD",
        "--evaluators",
        "e",
        "--sampling-rate",
        "10",
      ],
    ],
    [
      "--service-name without --log-group-name",
      [
        "--name",
        "x",
        "--agent",
        "a",
        "--service-name",
        "svc",
        "--evaluators",
        "e",
        "--sampling-rate",
        "10",
      ],
    ],
  ])("%s", async (...[_label, flags, requiredMessage]) => {
    const { cleanup } = await initProject({ flags: ["--template", "agent-python-minimal"] });
    cleanups.push(cleanup);
    const promise = run(["add", "online-eval", ...flags]);
    await expectError(promise, requiredMessage ?? /./, InputValidationError);
  });
});
