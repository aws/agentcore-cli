import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeMigrationState } from "../../../core/project/migrate/journal";
import {
  InternalServerException,
  type InvokeHarnessStreamOutput,
} from "@aws-sdk/client-bedrock-agentcore";
import type { GetHarnessResponse } from "@aws-sdk/client-bedrock-agentcore-control";
import type { ProjectRuntime } from "../../../projectSchemas/runtime";
import {
  InputValidationError,
  NotImplementedError,
  ResourceNotFoundError,
  SilentCLIError,
  UserCancellationError,
} from "../../../errors";
import type { HttpRequestHandler, PortChecker } from "../../../io";
import { GlobalConfigAccessorKey, ProjectKey, Router, ValueContext } from "../../../router";
import { TestCoreClient, TestGlobalConfigAccessor, testIO } from "../../../testing";
import { ProjectStateError } from "../../../errors";
import { JsonRendererKey } from "../../../tui";
import { JsonKey, RegionKey } from "../../keys";
import type { DeployProjectInput, Project, ProjectManager } from "../types";
import type { V0DeployInput } from "../../../core/project/legacy/deploy";
import type { V0DeployRunner } from "../../../core/project/legacy/deploy";
import { ProjectSpecSchema } from "../../../projectSchemas/project";
import {
  BMA_POLICY_FILE,
  BMA_TEMPLATE_NAME,
  BMA_TEMPLATE_TAG_KEY,
  BMA_TEMPLATE_TAG_VALUE,
} from "../bma";
import { createDevProjectHandler, type DevProjectHandlerConfig } from ".";
import type { DevEnvironmentInput } from "./environment";
import type { DevEvent, DevRunner, DevServerInput, DevTraceCollector } from "./types";

function runtime(name = "orders", build: ProjectRuntime["build"] = "CodeZip"): ProjectRuntime {
  return {
    name,
    build,
    protocol: "HTTP",
    entrypoint: "main.py",
    codeLocation: `app/${name}`,
    ...(build === "CodeZip" && { runtimeVersion: "PYTHON_3_14" }),
  } as ProjectRuntime;
}

function project(...runtimes: ProjectRuntime[]): Project {
  return {
    name: "test-project",
    rootPath: "/workspace/project",
    spec: { ...ProjectSpecSchema.parse({ name: "testProject", version: 2 }), runtimes },
  };
}

function bmaRuntime(overrides: Partial<ProjectRuntime> = {}): ProjectRuntime {
  return {
    ...runtime("environment", "Container"),
    tags: { [BMA_TEMPLATE_TAG_KEY]: BMA_TEMPLATE_TAG_VALUE },
    additionalPolicies: [BMA_POLICY_FILE],
    ...overrides,
  };
}

function captureRunner(events: DevEvent[] = []) {
  const inputs: DevServerInput[] = [];
  const runner: DevRunner = {
    run: async function* (input) {
      inputs.push(input);
      yield* events;
    },
  };
  return { runner, inputs };
}

/** A runner that emits `events` then stays alive until aborted, rejecting with the abort reason like the real process runner. */
function stayingRunner(events: DevEvent[] = []) {
  const inputs: DevServerInput[] = [];
  const runner: DevRunner = {
    run: async function* (input) {
      inputs.push(input);
      yield* events;
      if (!input.signal.aborted) {
        await new Promise<void>((resolve) =>
          input.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      }
      throw input.signal.reason;
    },
  };
  return { runner, inputs };
}

function fakeCollector() {
  const starts: Parameters<DevProjectHandlerConfig["startTraceCollector"]>[0][] = [];
  const state = { closed: 0 };
  const collector: DevTraceCollector = {
    port: 43180,
    envVars: {
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:43180",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:43180/v1/traces",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
    },
    traces: { list: async () => [], get: async () => undefined },
    close: async () => {
      state.closed++;
    },
  };
  const start: DevProjectHandlerConfig["startTraceCollector"] = async (options) => {
    starts.push(options);
    return collector;
  };
  return { start, starts, state };
}

type HarnessOptions = {
  project?: Project;
  tty?: boolean;
  reloadedRuntimes?: ProjectRuntime[];
  codeZip?: ReturnType<typeof captureRunner>;
  container?: ReturnType<typeof captureRunner>;
  checkPort?: PortChecker;
  json?: boolean;
  loadEnvironment?: DevProjectHandlerConfig["loadDevEnvironment"];
  /** Deploy through the real project manager instead of recording deployments. */
  realDeploy?: boolean;
  runV0Deploy?: V0DeployRunner;
  /**
   * Replaces the build-settings sync. By default it passes the project through,
   * since most projects here are in-memory; `"real"` uses the project manager's.
   */
  syncRuntimeBuilds?: "real" | ProjectManager["syncRuntimeBuilds"];
  fetch?: DevProjectHandlerConfig["fetch"];
};

function harness(options: HarnessOptions = {}) {
  const io = testIO();
  const ui = { starts: [] as { port?: number }[], opened: [] as string[], closed: 0 };
  const watchers: { path: string; onChange: () => void }[] = [];
  let capturedHandler: HttpRequestHandler | undefined;
  const codeZip = options.codeZip ?? captureRunner();
  const container = options.container ?? captureRunner();
  const collector = fakeCollector();
  const environmentInputs: DevEnvironmentInput[] = [];
  const deployments: { project: Project; input: DeployProjectInput }[] = [];
  const legacyDeployments: V0DeployInput[] = [];
  const resolutions: Parameters<
    DevProjectHandlerConfig["projectManager"]["resolveDeployedResource"]
  >[1][] = [];
  const core = new TestCoreClient();
  const harnessClient = core.harness.setGetResponse({
    harness: { arn: "arn:aws:bedrock-agentcore:eu-west-1:111122223333:harness/test" },
  } as GetHarnessResponse);
  const projectManager = core.projectManager;
  if (!options.realDeploy) {
    projectManager.deploy = async function* (configuredProject, input) {
      deployments.push({ project: configuredProject, input });
      yield { type: "output", line: "Deploying harnesses" };
      return { outputs: {} };
    };
  }
  projectManager.resolveTarget = async () => undefined;
  if (options.syncRuntimeBuilds !== "real") {
    projectManager.syncRuntimeBuilds =
      options.syncRuntimeBuilds ??
      (async (configuredProject) => ({ project: configuredProject, messages: [], written: false }));
  }
  projectManager.resolveDeployedResource = async (_project, input) => {
    resolutions.push(input);
    return {
      resourceType: "harness",
      name: input.name,
      id: "harness-test",
      target: { name: input.target, account: "111122223333", region: "eu-west-1" },
      credentialProvider: async () => ({ accessKeyId: "test", secretAccessKey: "test" }),
    };
  };
  projectManager.resolve = async () =>
    options.reloadedRuntimes ? project(...options.reloadedRuntimes) : undefined;
  const handler = createDevProjectHandler({
    io: io.io,
    harness: harnessClient,
    memory: core.memory,
    runners: { CodeZip: codeZip.runner, Container: container.runner },
    loadDevEnvironment:
      options.loadEnvironment ??
      (async (input) => {
        environmentInputs.push(input);
        return { env: { FROM_LOADER: "yes" } };
      }),
    checkPort: options.checkPort ?? (async () => true),
    startTraceCollector: collector.start,
    startServer: async (requestHandler, serverOptions) => {
      capturedHandler = requestHandler;
      ui.starts.push({ port: serverOptions?.port });
      return {
        port: serverOptions?.port ?? 8081,
        close: async () => {
          ui.closed++;
        },
      };
    },
    openBrowser: async (url) => {
      ui.opened.push(url);
    },
    inspectorAssets: { read: async () => undefined },
    isInteractive: () => options.tty ?? false,
    watchFile: (path, onChange) => {
      watchers.push({ path, onChange });
    },
    projectManager,
    runV0Deploy: async (input) => {
      legacyDeployments.push(input);
      return options.runV0Deploy ? options.runV0Deploy(input) : 0;
    },
    waitReady: async () => {
      await Bun.sleep(5);
    },
    fetch:
      options.fetch ??
      (async (url) => {
        throw new Error(`unexpected HTTP call to ${url}`);
      }),
  });
  const ctx = ValueContext.EmptyContext()
    .withValue(GlobalConfigAccessorKey, new TestGlobalConfigAccessor())
    .withValue(ProjectKey, options.project ?? project(runtime()))
    .withValue(JsonKey, options.json ?? false)
    .withValue(RegionKey, "us-west-2")
    .withValue(JsonRendererKey, {
      renderJson: (data) => io.io.stdout.write(`${JSON.stringify(data, null, 2)}\n`),
      renderJsonLine: (data) => io.io.stdout.write(`${JSON.stringify(data)}\n`),
    });

  return {
    codeZip,
    container,
    collector,
    environmentInputs,
    deployments,
    legacyDeployments,
    resolutions,
    harnessClient,
    core,
    io,
    ui,
    watchers,
    inspectorHandler: () => capturedHandler,
    run: (
      flags: {
        agent?: string;
        port?: number;
        traces?: boolean;
        mode?: "browser" | "headless";
        target?: string;
        yes?: boolean;
        "skip-deploy"?: boolean;
        "ui-port"?: number;
      } = {},
    ) =>
      handler.handle(
        ctx,
        { traces: true, yes: false, "skip-deploy": false, mode: "headless", ...flags },
        {},
      ),
    route: (args: readonly string[]) =>
      new Router("agentcore", "test")
        .handler(handler)
        .route(["node", "agentcore", "dev", ...args], ctx),
  };
}

/** Ask the captured Inspector handler for the current agent status. */
async function inspectorStatus(subject: ReturnType<typeof harness>): Promise<{ name: string }[]> {
  const response = await inspectorRequest({ subject, url: "/api/status" });
  const status = JSON.parse(String(response.body)) as { agents: { name: string }[] };
  return status.agents;
}

const prebuiltRuntime = (name = "image"): ProjectRuntime => ({
  ...runtime(name, "Container"),
  containerUri: "123456789012.dkr.ecr.us-west-2.amazonaws.com/agent:v1",
});

describe("project dev build settings sync", () => {
  test("pre-built images fail before any local builder, environment, or listener starts", async () => {
    const subject = harness({ project: project(runtime("orders"), prebuiltRuntime()) });
    await expect(subject.run({ agent: "image" })).rejects.toThrow(
      "Runtime 'image' uses a pre-built containerUri. Deploy it with agentcore deploy, then use agentcore invoke.",
    );
    expect(subject.container.inputs).toEqual([]);
    expect(subject.codeZip.inputs).toEqual([]);
    expect(subject.environmentInputs).toEqual([]);
    expect(subject.collector.starts).toEqual([]);
    expect(subject.ui.starts).toEqual([]);
  });

  async function codeProject(files: Record<string, string>) {
    const root = await mkdtemp(join(tmpdir(), "dev-sync-"));
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
    const configured = { ...project(runtime("search")), rootPath: root };
    await mkdir(join(root, "agentcore"), { recursive: true });
    await writeFile(join(root, "agentcore", "agentcore.json"), JSON.stringify(configured.spec));
    return configured;
  }

  const specOnDisk = async (root: string) =>
    JSON.parse(await readFile(join(root, "agentcore", "agentcore.json"), "utf-8"));

  test("writes the version the code asks for to agentcore.json, prints it, and runs with it", async () => {
    const configured = await codeProject({
      "app/search/main.py": "",
      "app/search/pyproject.toml": '[project]\nrequires-python = ">=3.10,<3.13"\n',
    });
    const subject = harness({ project: configured, syncRuntimeBuilds: "real" });

    await subject.run({ agent: "search" });

    expect(subject.io.stderr()).toContain(
      'search: runtimeVersion PYTHON_3_14 -> PYTHON_3_12 (requires-python ">=3.10,<3.13" in ' +
        "app/search/pyproject.toml)",
    );
    expect(subject.codeZip.inputs[0]?.runtime).toMatchObject({
      build: "CodeZip",
      runtimeVersion: "PYTHON_3_12",
    });
    expect((await specOnDisk(configured.rootPath)).runtimes[0].runtimeVersion).toBe("PYTHON_3_12");
  });

  test("a Dockerfile in the code folder switches to the container runner", async () => {
    const configured = await codeProject({ "app/search/Dockerfile": "FROM scratch\n" });
    const subject = harness({ project: configured, syncRuntimeBuilds: "real" });

    await subject.run({ agent: "search" });

    expect(subject.io.stderr()).toContain(
      "search: build CodeZip -> Container (Dockerfile in app/search)",
    );
    expect(subject.container.inputs[0]?.runtime).toMatchObject({
      build: "Container",
      dockerfile: "Dockerfile",
    });
    expect(subject.codeZip.inputs).toEqual([]);
    const written = (await specOnDisk(configured.rootPath)).runtimes[0];
    expect(written).toMatchObject({ build: "Container", dockerfile: "Dockerfile" });
    expect(written.runtimeVersion).toBeUndefined();
  });

  test("stops before running anything when the folder is missing what the build needs", async () => {
    const configured = await codeProject({ "app/search/README.md": "" });
    const subject = harness({ project: configured, syncRuntimeBuilds: "real" });

    await expect(subject.run({ agent: "search" })).rejects.toThrow(
      'runtime "search": no pyproject.toml in app/search/. See app/search/README.md.',
    );
    expect(subject.codeZip.inputs).toEqual([]);
    expect(subject.collector.starts).toEqual([]);
  });
});

describe("project dev selection and dispatch", () => {
  test("loads the environment and dispatches a translated v0 runtime", async () => {
    const configuredProject = project(runtime());
    configuredProject.legacy = {
      format: "v0",
      v0Spec: {} as never,
    };
    const subject = harness({ project: configuredProject });

    await subject.run({ agent: "orders" });

    expect(subject.environmentInputs).toEqual([
      {
        projectRoot: "/workspace/project",
        runtime: expect.objectContaining({ name: "orders" }),
        region: "us-west-2",
      },
    ]);
    expect(subject.codeZip.inputs).toHaveLength(1);
  });

  test.each([
    ["headless", undefined, project(bmaRuntime({ additionalPolicies: undefined }))],
    ["browser", undefined, project(bmaRuntime({ tags: undefined }))],
    [
      "headless",
      "environment",
      project(bmaRuntime({ tags: { [BMA_TEMPLATE_TAG_KEY]: "Custom" } }), runtime()),
    ],
    ["browser", "environment", project(bmaRuntime(), runtime())],
  ] as const)(
    "rejects unsupported BMA selection (%s, %s)",
    async (mode, agent, configuredProject) => {
      const subject = harness({ project: configuredProject });
      const pending = subject.run({ mode, agent });
      await expect(pending).rejects.toBeInstanceOf(NotImplementedError);
      await expect(pending).rejects.toMatchObject({ source: "user", exitCode: 1 });
      await expect(pending).rejects.toThrow(
        `Local dev is not supported for runtime 'environment' (${BMA_TEMPLATE_NAME})`,
      );
      expect(subject.codeZip.inputs).toHaveLength(0);
      expect(subject.container.inputs).toHaveLength(0);
      expect(subject.collector.starts).toHaveLength(0);
      expect(subject.ui.starts).toHaveLength(0);
    },
  );

  test.each([
    [project(), {}, "This project has no runtimes or harnesses", InputValidationError],
    [
      harnessProject(["orders"], [runtime("orders")]),
      { agent: "orders" },
      "names both a runtime and a harness",
      InputValidationError,
    ],
    [
      project(runtime("orders"), runtime("support", "Container")),
      { port: 4567 },
      "--port applies to a single runtime. Use --agent to select one.",
      InputValidationError,
    ],
    [
      project(runtime("orders"), runtime("support", "Container")),
      { agent: "missing" },
      "Agent 'missing' was not found. Available agents: orders, support",
      ResourceNotFoundError,
    ],
  ] as const)(
    "rejects invalid runtime selection",
    async (configuredProject, flags, message, ErrorType) => {
      const pending = harness({ project: configuredProject }).run(flags);
      await expect(pending).rejects.toBeInstanceOf(ErrorType);
      await expect(pending).rejects.toThrow(message);
    },
  );

  test("loads the environment and dispatches the selected runtime", async () => {
    const subject = harness({
      project: project(bmaRuntime(), runtime("orders"), runtime("support", "Container")),
    });
    await subject.run({ agent: "support", port: 4567 });

    expect(subject.codeZip.inputs).toHaveLength(0);
    expect(subject.environmentInputs).toEqual([
      {
        projectRoot: "/workspace/project",
        runtime: expect.objectContaining({ name: "support" }),
        region: "us-west-2",
      },
    ]);
    expect(subject.container.inputs[0]).toMatchObject({
      projectRoot: "/workspace/project",
      port: 4567,
      env: {
        FROM_LOADER: "yes",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://host.docker.internal:43180",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://host.docker.internal:43180/v1/traces",
        OTEL_SERVICE_NAME: "support",
      },
      runtime: { name: "support", build: "Container" },
    });
    expect(subject.io.stderr()).not.toContain("Skipping runtime");
  });

  test('tells the runner whether agentcore.json has "projectType": "box", as build reads it', async () => {
    const plain = harness({ project: project(runtime("orders")) });
    await plain.run({ agent: "orders", port: 4567 });
    expect(plain.codeZip.inputs[0]).toMatchObject({ boxProject: false });

    const boxed = project(runtime("orders"));
    const box = harness({ project: { ...boxed, spec: { ...boxed.spec, projectType: "box" } } });
    await box.run({ agent: "orders", port: 4567 });
    expect(box.codeZip.inputs[0]).toMatchObject({ boxProject: true });
  });

  test("announces an automatically selected port", async () => {
    const checked: number[] = [];
    const subject = harness({
      checkPort: async (port) => {
        checked.push(port);
        return port === 8081;
      },
    });
    await subject.run({ agent: "orders" });

    expect(checked).toEqual([8080, 8081]);
    expect(subject.codeZip.inputs[0]?.port).toBe(8081);
    expect(subject.io.stderr()).toContain("Port 8080 is in use; using 8081.");
  });
});

describe("project dev build warmup hook", () => {
  const withHook = (): ProjectRuntime => ({
    ...runtime("orders"),
    hooksConfiguration: { build: { warmup: { action: { httpPost: { path: "/warmup" } } } } },
  });
  const healthy = () =>
    new Response(JSON.stringify({ status: "Healthy" }), {
      headers: { "content-type": "application/json" },
    });
  /** A runner that serves briefly and then exits, so a successful run of `dev --agent` returns. */
  const briefRunner = () => {
    const inputs: DevServerInput[] = [];
    const runner: DevRunner = {
      run: async function* (input) {
        inputs.push(input);
        yield { type: "stdout", line: "serving" };
        await Bun.sleep(100);
      },
    };
    return { runner, inputs };
  };

  test("dev --agent waits for /ping, then sends memory and disk warmup calls", async () => {
    const calls: string[] = [];
    const subject = harness({
      project: project(withHook()),
      codeZip: briefRunner(),
      fetch: async (url, init) => {
        const type = (init.headers as Record<string, string> | undefined)?.[
          "x-amzn-bedrock-agentcore-runtime-warmup-type"
        ];
        calls.push(`${init.method} ${url}${type ? ` ${type}` : ""}`);
        return url.endsWith("/ping") ? healthy() : new Response("{}");
      },
    });
    await subject.run({ agent: "orders" });

    expect(calls).toEqual([
      "GET http://127.0.0.1:8080/ping",
      "POST http://127.0.0.1:8080/warmup memory",
      "POST http://127.0.0.1:8080/warmup disk",
    ]);
    expect(subject.io.stderr()).toContain("Warmup hook for 'orders' succeeded");
  });

  test("dev --agent stops the agent and fails when the warmup hook fails", async () => {
    const codeZip = stayingRunner([{ type: "stdout", line: "serving" }]);
    const subject = harness({
      project: project(withHook()),
      codeZip,
      fetch: async (url) =>
        url.endsWith("/ping") ? healthy() : new Response("not ready", { status: 503 }),
    });
    await expect(subject.run({ agent: "orders" })).rejects.toThrow(
      "Agent 'orders' failed to start: The warmup memory call (POST /warmup on port 8080) returned 503: not ready.",
    );
    expect(codeZip.inputs[0]?.signal.aborted).toBe(true);
  });

  test("dev --agent warns when hooksConfiguration has no warmup it recognizes", async () => {
    const subject = harness({
      project: project({
        ...runtime("orders"),
        hooksConfiguration: { Build: { Warmup: {} } } as ProjectRuntime["hooksConfiguration"],
      }),
      codeZip: briefRunner(),
    });
    await subject.run({ agent: "orders" });
    expect(subject.io.stderr()).toContain(
      "Warning: Runtime 'orders' has a hooksConfiguration without build.warmup.action.httpPost.path",
    );
    expect(subject.io.stderr()).not.toContain("GET /ping");
  });

  test("dev --agent without a warmup hook makes no HTTP calls", async () => {
    const subject = harness({ codeZip: briefRunner() });
    await subject.run({ agent: "orders" });
    expect(subject.io.stderr()).not.toContain("GET /ping");
  });
});

describe("project dev headless multi-agent", () => {
  const twoRuntimes = () => project(runtime("orders"), runtime("support", "Container"));

  /** Start a headless multi-agent run and give its agents time to reach "running". */
  async function supervised(subject: ReturnType<typeof harness>) {
    const pending = subject.run();
    pending.catch(() => undefined);
    await Bun.sleep(30);
    return { pending };
  }

  test("supervises supported runtimes with attributed output and per-runtime env", async () => {
    const codeZip = stayingRunner([{ type: "stdout", line: "orders says hi" }]);
    const container = stayingRunner();
    const subject = harness({
      project: project(
        bmaRuntime({ tags: { [BMA_TEMPLATE_TAG_KEY]: "Custom" } }),
        runtime("orders"),
        runtime("support", "Container"),
      ),
      codeZip,
      container,
    });
    const { pending } = await supervised(subject);

    expect(subject.io.stderr()).toContain("Skipping runtime 'environment'");
    expect(codeZip.inputs).toHaveLength(1);
    expect(container.inputs).toHaveLength(1);
    expect(codeZip.inputs[0]!.env).toMatchObject({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:43180",
      OTEL_SERVICE_NAME: "orders",
    });
    expect(container.inputs[0]!.env).toMatchObject({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://host.docker.internal:43180",
      OTEL_SERVICE_NAME: "support",
    });
    expect(subject.io.stdout()).toContain("[orders] orders says hi");
    expect(subject.io.stderr()).toContain("Agent 'orders' is running on port");

    process.emit("SIGINT", "SIGINT");
    await expect(pending).rejects.toMatchObject({ exitCode: 130 });
    expect(subject.io.stderr()).not.toContain("crashed");
    expect(subject.collector.state.closed).toBe(1);
  });

  test("a mixed project without --agent skips pre-built runtimes and runs the rest", async () => {
    const codeZip = stayingRunner();
    const container = stayingRunner();
    const subject = harness({
      project: project(runtime("orders"), prebuiltRuntime(), runtime("support", "Container")),
      codeZip,
      container,
    });
    const { pending } = await supervised(subject);

    expect(subject.io.stderr()).toContain(
      "Skipping runtime 'image': it deploys a pre-built image. Deploy it with agentcore deploy, then use agentcore invoke.",
    );
    expect(codeZip.inputs.map(({ runtime }) => runtime.name)).toEqual(["orders"]);
    expect(container.inputs.map(({ runtime }) => runtime.name)).toEqual(["support"]);

    process.emit("SIGINT", "SIGINT");
    await expect(pending).rejects.toMatchObject({ exitCode: 130 });
  });

  test("a project of only pre-built runtimes gives the deploy-and-invoke guidance", async () => {
    const subject = harness({ project: project(prebuiltRuntime("a"), prebuiltRuntime("b")) });
    await expect(subject.run()).rejects.toThrow(
      "Runtime 'a' uses a pre-built containerUri. Deploy it with agentcore deploy",
    );
    expect(subject.container.inputs).toEqual([]);
  });

  test("assigns distinct ports to runtimes launched together", async () => {
    const codeZip = stayingRunner();
    const container = stayingRunner();
    const subject = harness({ project: twoRuntimes(), codeZip, container });
    const { pending } = await supervised(subject);

    expect([codeZip.inputs[0]?.port, container.inputs[0]?.port]).toEqual([8080, 8081]);

    process.emit("SIGINT", "SIGINT");
    await expect(pending).rejects.toMatchObject({ exitCode: 130 });
  });

  test("one agent failing to start leaves the others running", async () => {
    const subject = harness({
      project: twoRuntimes(),
      codeZip: captureRunner([{ type: "status", message: "dying" }]),
      container: stayingRunner(),
    });
    const { pending } = await supervised(subject);

    expect(subject.io.stderr()).toContain("[orders] Agent 'orders' failed to start");
    expect(subject.io.stderr()).toContain("Agent 'support' is running on port");

    process.emit("SIGINT", "SIGINT");
    await pending.catch(() => undefined);
  });

  test("refuses CodeZip agents whose warmup hooks share their own port, before starting any", async () => {
    const ownPort = (name: string): ProjectRuntime => ({
      ...runtime(name),
      hooksConfiguration: {
        build: { warmup: { action: { httpPost: { path: "/warmup", port: 9000 } } } },
      },
    });
    const codeZip = stayingRunner();
    const subject = harness({ project: project(ownPort("ta"), ownPort("tb")), codeZip });

    await expect(subject.run()).rejects.toThrow("('ta' and 'tb' on port 9000)");
    expect(codeZip.inputs).toHaveLength(0);
  });

  test("exits non-zero when every agent fails to start", async () => {
    const subject = harness({ project: twoRuntimes() });

    await expect(subject.run()).rejects.toBeInstanceOf(SilentCLIError);
    expect(subject.collector.state.closed).toBe(1);
  });
});

describe("project dev trace collection", () => {
  test("starts the collector, announces it, and points a CodeZip agent at loopback", async () => {
    const subject = harness();
    await subject.run({ agent: "orders" });

    expect(subject.collector.starts).toEqual([
      {
        tracesDirectory: join("/workspace/project", "agentcore", ".cli", "traces", "otlp"),
        host: "127.0.0.1",
        onError: expect.any(Function),
      },
    ]);
    expect(subject.io.stderr()).toContain("OTEL collector listening on port 43180");
    expect(subject.codeZip.inputs[0]?.env).toMatchObject({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:43180",
      OTEL_SERVICE_NAME: "orders",
    });
    expect(subject.collector.state.closed).toBe(1);
  });

  test("binds the collector to all interfaces so a container can reach it", async () => {
    const subject = harness({ project: project(runtime("support", "Container")) });
    await subject.run({ agent: "support" });

    expect(subject.collector.starts[0]?.host).toBe("0.0.0.0");
  });

  test("reports a trace-persistence failure once, not per failed export", async () => {
    const subject = harness();
    await subject.run({ agent: "orders" });

    const onError = subject.collector.starts[0]?.onError;
    onError?.(new Error("disk full"));
    onError?.(new Error("disk full"));

    const stderr = subject.io.stderr();
    expect(stderr).toContain("failed to persist traces");
    expect(stderr).toContain("disk full");
    expect(stderr.match(/failed to persist traces/g)).toHaveLength(1);
  });

  test("--no-traces skips the collector entirely", async () => {
    const subject = harness();
    await subject.run({ agent: "orders", traces: false });

    expect(subject.collector.starts).toHaveLength(0);
    expect(subject.codeZip.inputs[0]?.env).toEqual({ FROM_LOADER: "yes" });
  });

  test("a runtime with instrumentation disabled skips the collector", async () => {
    const disabled = { ...runtime(), instrumentation: { enableOtel: false } } as ProjectRuntime;
    const subject = harness({ project: project(disabled) });
    await subject.run({ agent: "orders" });

    expect(subject.collector.starts).toHaveLength(0);
    expect(subject.codeZip.inputs[0]?.env).toEqual({ FROM_LOADER: "yes" });
  });

  test("the collector is closed when the runner fails", async () => {
    const codeZip = captureRunner();
    codeZip.runner.run = async function* () {
      yield* [];
      throw new InputValidationError("runner failed");
    };
    const subject = harness({ codeZip });

    await expect(subject.run({ agent: "orders" })).rejects.toThrow("runner failed");
    expect(subject.collector.state.closed).toBe(1);
  });

  test("the collector is closed when startup output fails", async () => {
    const subject = harness();
    subject.io.io.stderr.write = () => {
      throw new Error("status output failed");
    };
    await expect(subject.run({ agent: "orders" })).rejects.toThrow("status output failed");
    expect(subject.collector.state.closed).toBe(1);
  });
});

// Return the pending command inside an object so awaiting startup does not wait for dev to exit.
async function runUi(subject: ReturnType<typeof harness>, args: readonly string[] = []) {
  const pending = subject.route(["--mode", "browser", ...args]);
  pending.catch(() => undefined);
  await Bun.sleep(10);
  expect(subject.ui.starts).toHaveLength(1);
  return { pending };
}

describe("project dev Inspector UI mode", () => {
  test("leaves the box's agent port to the box when a CodeZip runtime runs in one", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentcore-dev-box-ui-"));
    try {
      const local = join(root, ".box", "search", "local");
      await mkdir(local, { recursive: true });
      await writeFile(join(local, "profile.toml"), "");
      const base = project({ ...runtime("search"), box: { version: "1.0.0" } } as never);
      const boxed = { ...base, rootPath: root, spec: { ...base.spec, projectType: "box" } };
      const subject = harness({ project: boxed as never });

      const { pending } = await runUi(subject);

      expect(subject.ui.starts).toEqual([{ port: 8082 }]);

      process.emit("SIGINT", "SIGINT");
      await pending.catch(() => undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("takes the box's agent port for the UI when a profile file is left outside a Box project", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentcore-dev-box-ui-"));
    try {
      // A leftover profile does not make the runtime boxed: BoxDevRunner runs it the usual way.
      const local = join(root, ".box", "search", "local");
      await mkdir(local, { recursive: true });
      await writeFile(join(local, "profile.toml"), "");
      const subject = harness({ project: { ...project(runtime("search")), rootPath: root } });

      const { pending } = await runUi(subject);

      expect(subject.ui.starts).toEqual([{ port: 8081 }]);

      process.emit("SIGINT", "SIGINT");
      await pending.catch(() => undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("exposes harness-managed Memory and its records in the Inspector", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentcore-harness-memory-"));
    try {
      await mkdir(join(root, "harnesses", "support"), { recursive: true });
      await writeFile(
        join(root, "harnesses", "support", "harness.yaml"),
        [
          "name: support",
          "model:",
          "  bedrockModelConfig:",
          "    modelId: amazon.nova-lite-v1:0",
          "memory:",
          "  managedMemoryConfiguration: {}",
          "",
        ].join("\n"),
      );
      const configuredProject = harnessProject();
      configuredProject.rootPath = root;
      const subject = harness({ project: configuredProject });
      const memoryArn =
        "arn:aws:bedrock-agentcore:eu-west-1:111122223333:memory/harness_memory-123";
      subject.harnessClient.setGetResponse({
        harness: {
          arn: "arn:aws:bedrock-agentcore:eu-west-1:111122223333:harness/test",
          memory: { managedMemoryConfiguration: { arn: memoryArn } },
        },
      } as GetHarnessResponse);
      subject.core.memory.setGetResponse({
        memory: {
          id: "harness_memory-123",
          arn: memoryArn,
          name: "harness-memory",
          eventExpiryDuration: 30,
          strategies: [{ type: "SEMANTIC", namespaceTemplates: ["/users/{actorId}"] }],
        },
      } as never);
      subject.core.memory.setListMemoryRecordsResponse({
        memoryRecordSummaries: [
          {
            memoryRecordId: "record-1",
            content: { text: "Adithya prefers concise explanations." },
            memoryStrategyId: "semantic-strategy",
            namespaces: ["/users/ada"],
            createdAt: new Date("2026-12-12T00:00:00.000Z"),
          },
        ],
      });
      subject.core.memory.setRetrieveMemoryRecordsResponse({
        memoryRecordSummaries: [
          {
            memoryRecordId: "record-2",
            content: { text: "The matching preference." },
            memoryStrategyId: "semantic-strategy",
            namespaces: ["/users/ada"],
            createdAt: new Date("2026-12-12T00:00:00.000Z"),
            score: 0.91,
          },
        ],
      });

      const { pending } = await runUi(subject);

      const resourcesResponse = await inspectorRequest({ subject, url: "/api/resources" });
      const resources = JSON.parse(String(resourcesResponse.body)) as {
        memories: { name: string; id: string; arn: string; deploymentStatus: string }[];
      };
      expect(resources.memories).toContainEqual(
        expect.objectContaining({
          name: "harness-memory",
          id: "harness_memory-123",
          arn: memoryArn,
          deploymentStatus: "deployed",
        }),
      );

      const recordsResponse = await inspectorRequest({
        subject,
        url: "/api/memory?memoryName=harness-memory&namespace=%2Fusers%2Fada",
      });
      expect(JSON.parse(String(recordsResponse.body))).toEqual({
        success: true,
        records: [
          {
            memoryRecordId: "record-1",
            content: "Adithya prefers concise explanations.",
            memoryStrategyId: "semantic-strategy",
            namespaces: ["/users/ada"],
            createdAt: "2026-12-12T00:00:00.000Z",
          },
        ],
      });

      const searchResponse = await inspectorRequest({
        subject,
        url: "/api/memory/search",
        body: {
          memoryName: "harness-memory",
          namespace: "/users/ada",
          searchQuery: "preference",
        },
      });
      expect(JSON.parse(String(searchResponse.body))).toEqual({
        success: true,
        records: [
          {
            memoryRecordId: "record-2",
            content: "The matching preference.",
            memoryStrategyId: "semantic-strategy",
            namespaces: ["/users/ada"],
            createdAt: "2026-12-12T00:00:00.000Z",
            score: 0.91,
          },
        ],
      });
      expect(
        subject.core.memory.calls.some(
          (call) =>
            call.method === "getMemory" &&
            call.args[0] === "harness_memory-123" &&
            call.args[1] === "full",
        ),
      ).toBe(true);

      process.emit("SIGINT", "SIGINT");
      await pending.catch(() => undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("starts the Inspector, prints the URL, and opens the browser on a TTY", async () => {
    const subject = harness({ tty: true });
    const { pending } = await runUi(subject);

    expect(subject.ui.starts).toEqual([{ port: 8081 }]);
    expect(subject.io.stderr()).toContain("Agent Inspector running at http://127.0.0.1:8081");
    expect(subject.ui.opened).toEqual(["http://127.0.0.1:8081"]);

    process.emit("SIGINT", "SIGINT");
    await pending.catch(() => undefined);
    expect(subject.collector.state.closed).toBe(1);
  });

  test.each([{}, { tty: true, json: true }] as const)(
    "never opens a browser without a TTY or in JSON mode (%o)",
    async (options) => {
      const subject = harness(options);
      const { pending } = await runUi(subject);
      expect(subject.ui.opened).toEqual([]);
      process.emit("SIGINT", "SIGINT");
      await pending.catch(() => undefined);
    },
  );

  test("serves the Inspector API: status lists supported runtimes, none started", async () => {
    const subject = harness({
      project: project(bmaRuntime(), runtime("orders"), runtime("support", "Container")),
    });
    const { pending } = await runUi(subject);

    expect((await inspectorStatus(subject)).map((agent) => agent.name)).toEqual([
      "orders",
      "support",
    ]);
    expect(subject.codeZip.inputs).toHaveLength(0);

    process.emit("SIGINT", "SIGINT");
    await pending.catch(() => undefined);
  });

  test("a reload never passes a newly added pre-built runtime to the local runner", async () => {
    const subject = harness({
      reloadedRuntimes: [runtime("orders"), prebuiltRuntime()],
    });
    const { pending } = await runUi(subject);

    subject.watchers[0]!.onChange();
    await Bun.sleep(5);

    expect((await inspectorStatus(subject)).map((agent) => agent.name)).toEqual(["orders"]);

    process.emit("SIGINT", "SIGINT");
    await pending.catch(() => undefined);
  });

  test("agentcore.json edits reload the supervised agents", async () => {
    const subject = harness({
      reloadedRuntimes: [bmaRuntime({ tags: undefined }), runtime("orders"), runtime("payments")],
    });
    const { pending } = await runUi(subject);

    expect(subject.watchers[0]?.path).toBe(
      join("/workspace/project", "agentcore", "agentcore.json"),
    );
    subject.watchers[0]!.onChange();
    await Bun.sleep(5);

    expect((await inspectorStatus(subject)).map((agent) => agent.name)).toEqual([
      "orders",
      "payments",
    ]);
    expect(subject.io.stderr()).toContain("Reloaded agents from agentcore.json.");

    process.emit("SIGINT", "SIGINT");
    await pending.catch(() => undefined);
  });

  test("a reload that no longer resolves reports why and keeps the current agents", async () => {
    let calls = 0;
    const subject = harness({
      reloadedRuntimes: [runtime("orders"), runtime("payments")],
      syncRuntimeBuilds: async (configuredProject) => {
        if (++calls > 1) {
          throw new ProjectStateError(
            'runtime "payments": app/payments/ does not exist. See app/payments/README.md.',
          );
        }
        return { project: configuredProject, messages: [], written: false };
      },
    });
    const { pending } = await runUi(subject);
    const before = (await inspectorStatus(subject)).map((agent) => agent.name);

    subject.watchers[0]!.onChange();
    await Bun.sleep(5);

    expect(subject.io.stderr()).toContain("Could not reload agents from agentcore.json:");
    expect(subject.io.stderr()).toContain('runtime "payments": app/payments/ does not exist.');
    expect(subject.io.stderr()).not.toContain("Reloaded agents from agentcore.json.");
    expect((await inspectorStatus(subject)).map((agent) => agent.name)).toEqual(before);

    process.emit("SIGINT", "SIGINT");
    await pending.catch(() => undefined);
  });

  test("any reload error is reported, not only an unresolvable runtime", async () => {
    let calls = 0;
    const subject = harness({
      reloadedRuntimes: [runtime("orders")],
      syncRuntimeBuilds: async (configuredProject) => {
        if (++calls > 1) throw new Error("EACCES: permission denied, open agentcore.json");
        return { project: configuredProject, messages: [], written: false };
      },
    });
    const { pending } = await runUi(subject);

    subject.watchers[0]!.onChange();
    await Bun.sleep(5);

    expect(subject.io.stderr()).toContain(
      "Could not reload agents from agentcore.json:\nEACCES: permission denied",
    );

    process.emit("SIGINT", "SIGINT");
    await pending.catch(() => undefined);
  });

  test("the reload caused by the CLI's own write-back is quiet", async () => {
    const results = [
      { messages: [], written: false },
      { messages: ["orders: runtimeVersion PYTHON_3_14 -> PYTHON_3_12 (...)"], written: true },
      { messages: [], written: false },
    ];
    const subject = harness({
      reloadedRuntimes: [runtime("orders")],
      syncRuntimeBuilds: async (configuredProject) => ({
        project: configuredProject,
        ...results.shift()!,
      }),
    });
    const { pending } = await runUi(subject);

    subject.watchers[0]!.onChange(); // the user's edit: rewritten, reported
    await Bun.sleep(5);
    subject.watchers[0]!.onChange(); // the CLI's own write: nothing to change
    await Bun.sleep(5);

    const reloads = subject.io.stderr().split("Reloaded agents from agentcore.json.").length - 1;
    expect(reloads).toBe(1);
    expect(subject.io.stderr()).toContain("orders: runtimeVersion PYTHON_3_14 -> PYTHON_3_12");

    process.emit("SIGINT", "SIGINT");
    await pending.catch(() => undefined);
  });

  test("--agent narrows the supervised set", async () => {
    const container = stayingRunner([{ type: "stdout", line: "support ready" }]);
    const subject = harness({
      project: harnessProject(
        ["harness"],
        [bmaRuntime(), runtime("orders"), runtime("support", "Container")],
      ),
      container,
    });
    const { pending } = await runUi(subject, ["--agent", "support"]);

    expect((await inspectorStatus(subject)).map((agent) => agent.name)).toEqual(["support"]);
    const status = await inspectorRequest({ subject, url: "/api/status" });
    expect(JSON.parse(String(status.body)).harnesses).toEqual([]);
    expect(subject.io.stderr()).not.toContain("Skipping runtime");
    const started = await inspectorRequest({
      subject,
      url: "/api/start",
      body: { agentName: "support" },
    });
    expect(started.status).toBe(200);
    expect(container.inputs[0]?.port).toBe(8080);
    expect(subject.io.stdout()).toContain("[support] support ready");

    process.emit("SIGINT", "SIGINT");
    await pending.catch(() => undefined);
  });

  test("an explicit --ui-port that is taken fails fast", async () => {
    const subject = harness({ checkPort: async () => false });
    await expect(subject.run({ mode: "browser", "ui-port": 9999 })).rejects.toThrow(
      "Port 9999 is already in use",
    );
  });
});

test("project dev renders attributed human and NDJSON output", async () => {
  const events: DevEvent[] = [
    { type: "status", message: "Starting" },
    { type: "stdout", line: "agent output" },
    { type: "stderr", line: "agent warning" },
  ];

  for (const json of [false, true]) {
    const subject = harness({
      project: project(bmaRuntime(), runtime()),
      codeZip: captureRunner(events),
      json,
    });
    await subject.run({ agent: "orders", traces: false });
    expect(subject.io.stdout()).toBe(
      json
        ? events.map((event) => JSON.stringify({ agent: "orders", ...event })).join("\n")
        : "[orders] agent output",
    );
    expect(subject.io.stderr()).toBe(json ? "" : "[orders] Starting\n[orders] agent warning");
  }
});

function harnessProject(
  names: readonly string[] = ["support"],
  runtimes: readonly ProjectRuntime[] = [],
): Project {
  const configured = project(...runtimes);
  configured.spec.harnesses = names.map((name) => ({ name, path: `harnesses/${name}` }));
  return configured;
}

async function inspectorRequest({
  subject,
  url,
  body,
}: {
  subject: ReturnType<typeof harness>;
  url: string;
  body?: unknown;
}) {
  return subject.inspectorHandler()!({
    method: body === undefined ? "GET" : "POST",
    url,
    headers: { host: "127.0.0.1:8081", "x-agentcore-local": "1" },
    body: Buffer.from(body === undefined ? "" : JSON.stringify(body)),
    signal: new AbortController().signal,
  });
}

describe("project dev harnesses", () => {
  test("forwards --skip-bootstrap only to a harness deployment", async () => {
    const subject = harness({ project: harnessProject() });
    await subject.route(["--skip-bootstrap"]);
    expect(subject.deployments[0]?.input.skipBootstrap).toBe(true);
    const local = harness();
    await expect(local.route(["--skip-bootstrap"])).rejects.toThrow(
      "--skip-bootstrap does not apply to runtime dev",
    );
  });

  test("a v0 harness project uses the v0 deployer before continuing in v1 dev", async () => {
    const configuredProject = harnessProject();
    configuredProject.legacy = {
      format: "v0",
      v0Spec: {} as never,
    };
    const subject = harness({ project: configuredProject });

    await subject.route(["--target", "staging", "--yes"]);

    expect(subject.legacyDeployments).toEqual([
      {
        projectRoot: configuredProject.rootPath,
        target: "staging",
        yes: true,
        json: false,
      },
    ]);
    expect(subject.deployments).toEqual([]);
    expect(subject.io.stderr()).toBe(
      "This is a v0 project; running the latest v0 AgentCore CLI deploy in compatibility mode.",
    );
  });

  test("v0 post-deploy warnings still allow harness Inspector to start", async () => {
    const configuredProject = harnessProject();
    configuredProject.legacy = { format: "v0", v0Spec: {} as never };
    const subject = harness({ project: configuredProject, runV0Deploy: async () => 2 });
    const pending = subject.route(["--mode", "browser", "--target", "staging"]);
    pending.catch(() => undefined);
    await Bun.sleep(10);

    try {
      expect(subject.legacyDeployments).toHaveLength(1);
      expect(subject.ui.starts).toEqual([{ port: 8081 }]);
      expect(subject.io.stderr()).toContain("Agent Inspector running at http://127.0.0.1:8081");
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await expect(pending).rejects.toBeInstanceOf(UserCancellationError);
    }
    expect(subject.ui.closed).toBe(1);
  });

  test("harness dev's deploy refuses a target a migration hasn't finished", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentcore-dev-migrate-"));
    try {
      await writeMigrationState(root, {
        version: 2,
        startedAt: "2026-10-13T00:00:00.000Z",
        files: { status: "installed", backup: "agentcore/.cli/migrate-backup", changes: [] },
        refactored: [],
        targets: [
          {
            name: "default",
            account: "111122223333",
            region: "us-east-1",
            stackName: "AgentCore-testProject-default",
            status: "pending",
          },
        ],
      });
      const configured = { ...harnessProject(["support"]), rootPath: root };
      const subject = harness({ project: configured, realDeploy: true });

      await expect(subject.route([])).rejects.toThrow(
        "Target 'default' (AWS account 111122223333, us-east-1) hasn't been migrated yet",
      );
      expect(subject.ui.starts).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    { names: ["support"], args: [], json: false },
    { names: ["orders", "support"], args: ["--mode", "headless"], json: true },
    { names: ["support"], args: ["--skip-deploy"], json: true },
  ])("headless deploys and returns invoke guidance (%o)", async ({ names, args, json }) => {
    const subject = harness({ project: harnessProject(names), tty: true, json });
    await subject.route([...args]);
    const skipDeploy = args.some((arg) => arg === "--skip-deploy");
    expect(subject.deployments).toHaveLength(skipDeploy ? 0 : 1);
    expect(subject.ui.starts).toEqual([]);
    expect(subject.ui.opened).toEqual([]);
    expect(subject.codeZip.inputs).toEqual([]);
    expect(subject.io.stderr()).toContain("next step:\n  agentcore invoke");
  });

  test.each([
    { names: ["support"], args: [], target: "default", port: 8081 },
    {
      names: ["orders", "support"],
      args: ["--target", "staging", "--ui-port", "9001", "--yes"],
      target: "staging",
      port: 9001,
    },
  ])("deploys then serves Inspector (%o)", async ({ names, args, target, port }) => {
    const configuredProject = harnessProject(names);
    const subject = harness({ project: configuredProject, tty: true });
    const { pending } = await runUi(subject, args);
    try {
      const deployment = subject.deployments[0]!;
      expect(subject.deployments).toHaveLength(1);
      expect(deployment.project).toBe(configuredProject);
      expect(deployment.input.target).toBe(target);
      const response = await inspectorRequest({ subject, url: "/api/status" });
      const status = JSON.parse(String(response.body));
      expect(status.agents).toEqual([]);
      expect(status.harnesses.map(({ name }: { name: string }) => name)).toEqual(names);
      expect(subject.ui.starts[0]?.port).toBe(port);
      expect(subject.ui.opened).toEqual([`http://127.0.0.1:${port}`]);
      expect(subject.codeZip.inputs).toHaveLength(0);
      expect(subject.collector.starts).toHaveLength(0);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await expect(pending).rejects.toBeInstanceOf(UserCancellationError);
    }
    expect(subject.ui.closed).toBe(1);
  });

  test("rejects runtime flags on harness dev", async () => {
    const subject = harness({ project: harnessProject() });
    await expect(subject.route(["--port=8080", "--no-traces"])).rejects.toThrow(
      "--port, --no-traces does not apply to harness dev",
    );
    expect(subject.deployments).toHaveLength(0);
  });

  test("rejects harness flags on runtime dev", async () => {
    const subject = harness();
    await expect(subject.route(["--target=default", "--yes", "--skip-deploy"])).rejects.toThrow(
      "--target, --yes, --skip-deploy does not apply to runtime dev",
    );
    expect(subject.codeZip.inputs).toHaveLength(0);
  });

  test("mixed projects require an unambiguous agent and can choose the runtime path", async () => {
    const subject = harness({ project: harnessProject(["support"], [runtime("orders")]) });
    await expect(subject.route([])).rejects.toThrow("Pass --agent <name>");
    await subject.route(["--agent", "orders", "--no-traces"]);
    expect(subject.codeZip.inputs).toHaveLength(1);
    expect(subject.deployments).toHaveLength(0);
  });

  test("Inspector invokes the selected harness without deploying", async () => {
    const subject = harness({
      project: harnessProject(["orders", "support"], [runtime("runtime")]),
      tty: true,
    });
    const toolUse = { toolUseId: "search-1", name: "search" };
    const toolResult = { toolUseId: "search-1", status: "success" as const };
    subject.harnessClient.queueInvokeStream(
      (async function* (): AsyncGenerator<InvokeHarnessStreamOutput> {
        yield { contentBlockStart: { contentBlockIndex: 0, start: undefined } };
        yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Hello" } } };
        yield { contentBlockStart: { contentBlockIndex: 1, start: { toolUse } } };
        yield { contentBlockStart: { contentBlockIndex: 2, start: { toolResult } } };
        yield {
          contentBlockDelta: {
            contentBlockIndex: 2,
            delta: {
              toolResult: [
                { text: "before:" },
                { json: null },
                { json: false },
                { json: 0 },
                { json: { answer: 42 } },
                { text: ":after" },
              ],
            },
          },
        };
        yield {
          contentBlockDelta: {
            contentBlockIndex: 3,
            delta: { reasoningContent: { text: "Thinking" } },
          },
        };
        yield {
          internalServerException: new InternalServerException({
            message: "internal error",
            $metadata: {},
          }),
        };
        yield { $unknown: ["newEventType", {}] };
        throw new Error("stream failed");
      })(),
    );
    const { pending } = await runUi(subject, [
      "--agent",
      "support",
      "--target",
      "staging",
      "--skip-deploy",
    ]);
    try {
      const status = await inspectorRequest({ subject, url: "/api/status" });
      expect(JSON.parse(String(status.body)).harnesses).toEqual([{ name: "support" }]);
      const response = await inspectorRequest({
        subject,
        url: "/invocations",
        body: {
          harnessName: "support",
          prompt: "Hello",
          userId: "user",
        },
      });
      expect(response.status).toBe(200);
      const events = Buffer.concat(
        await Array.fromAsync(response.body as AsyncIterable<Uint8Array>),
      )
        .toString()
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)));
      expect(events).toEqual([
        { type: "contentBlockDelta", contentBlockIndex: 0, delta: { type: "text", text: "Hello" } },
        {
          type: "contentBlockStart",
          contentBlockIndex: 1,
          start: { type: "toolUse", toolUse },
        },
        {
          type: "contentBlockStart",
          contentBlockIndex: 2,
          start: { type: "toolResult", toolResult },
        },
        {
          type: "contentBlockDelta",
          contentBlockIndex: 2,
          delta: {
            type: "toolResult",
            results: [
              { text: "before:" },
              { text: "null" },
              { text: "false" },
              { text: "0" },
              { text: '{"answer":42}' },
              { text: ":after" },
            ],
          },
        },
        {
          type: "contentBlockDelta",
          contentBlockIndex: 3,
          delta: { type: "reasoningContent", text: "Thinking" },
        },
        { type: "error", errorType: "internalServerException", message: "internal error" },
        {
          type: "error",
          errorType: "newEventType",
          message: "Unknown harness stream event: newEventType",
        },
        { type: "error", errorType: "invocationError", message: "stream failed" },
      ]);
      expect(subject.deployments).toHaveLength(0);
      expect(subject.ui.opened).toEqual(["http://127.0.0.1:8081"]);
      expect(subject.resolutions).toEqual([
        { target: "staging", resourceType: "harness", name: "support" },
      ]);
      expect(
        subject.harnessClient.calls
          .find(({ method }) => method === "invokeHarness")
          ?.args.slice(0, 2),
      ).toMatchObject([
        {
          harnessArn: "arn:aws:bedrock-agentcore:eu-west-1:111122223333:harness/test",
          qualifier: "DEFAULT",
          runtimeSessionId: response.headers?.["x-session-id"],
          runtimeUserId: "user",
          messages: [{ role: "user", content: [{ text: "Hello" }] }],
        },
        { region: "eu-west-1", credentials: expect.any(Function) },
      ]);
      const overridden = await inspectorRequest({
        subject,
        url: "/invocations",
        body: {
          harnessName: "support",
          prompt: "Hello",
          harnessOverrides: { qualifier: "STAGING" },
        },
      });
      expect(overridden.status).toBe(200);
      expect(subject.harnessClient.calls.at(-1)?.args[0]).toMatchObject({
        qualifier: "STAGING",
      });
    } finally {
      process.emit("SIGINT", "SIGINT");
      await pending.catch(() => undefined);
    }
    const signal = subject.harnessClient.calls.find(({ method }) => method === "invokeHarness")
      ?.args[2] as AbortSignal;
    expect(signal.aborted).toBe(true);
  });

  test.each([
    ["/invocations", { harnessName: "missing", prompt: "hi" }, 404, 'Harness "missing" not found'],
    ["/invocations", { harnessName: "support", prompt: "hi" }, 502, "lookup failed"],
    ["/api/start", { agentName: "runtime" }, 404, "Runtime 'runtime' was not found"],
  ] as const)("Inspector rejects %s %o", async (url, body, status, error) => {
    const subject = harness({ project: harnessProject() });
    subject.harnessClient.setError(new Error("lookup failed"));
    const { pending } = await runUi(subject, ["--skip-deploy"]);
    try {
      const response = await inspectorRequest({ subject, url, body });
      expect(response.status).toBe(status);
      expect(JSON.parse(String(response.body)).error).toContain(error);
    } finally {
      process.emit("SIGINT", "SIGINT");
      await pending.catch(() => undefined);
    }
  });
});

function heldRunner() {
  let start!: (input: DevServerInput) => void;
  let release: (() => void) | undefined;
  const started = new Promise<DevServerInput>((resolve) => (start = resolve));
  const runner: DevRunner = {
    run: async function* (input) {
      yield* [];
      start(input);
      await new Promise<void>((resolve) => (release = resolve));
      input.signal.throwIfAborted();
    },
  };
  return { runner, inputs: [], started, release: () => release?.() };
}

describe("project dev interruption", () => {
  test.each(["SIGINT", "SIGTERM"] as const)(
    "%s aborts, reports exit 130, and removes its listener",
    async (signal) => {
      const codeZip = heldRunner();
      const before = process.listenerCount(signal);
      const subject = harness({ codeZip });
      const pending = subject.run({ agent: "orders" });
      const input = await codeZip.started;

      process.emit(signal, signal);
      process.emit(signal, signal);
      codeZip.release();

      expect(input.signal.aborted).toBe(true);
      expect(input.signal.reason).toBeInstanceOf(UserCancellationError);
      await expect(pending).rejects.toBe(input.signal.reason);
      expect((input.signal.reason as UserCancellationError).exitCode).toBe(130);
      // Traces are on by default, so the collector's "listening" line precedes this.
      expect(subject.io.stderr()).toContain("Shutting down…");
      expect(subject.collector.state.closed).toBe(1);
      expect(process.listenerCount(signal)).toBe(before);
    },
  );

  test("preserves an ordinary runner failure", async () => {
    const failure = new InputValidationError("runner failed");
    const codeZip = captureRunner();
    codeZip.runner.run = async function* () {
      yield* [];
      throw failure;
    };

    await expect(harness({ codeZip }).run({ agent: "orders" })).rejects.toBe(failure);
  });
});
