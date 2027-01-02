import { afterEach, test, expect, describe } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRootHandler } from "../index";
import {
  assertMetricEmitted,
  createSilentLogger,
  expectError,
  getTestTelemetryClient,
  initProject,
  inTempDirectory,
  TestCoreClient,
  TestGlobalConfigAccessor,
  testIO,
  withTelemetry,
} from "../../testing";
import { ValueContext, type Context } from "../../router";
import { InputValidationError, SourceResolutionError } from "../../errors";
import { DEFAULT_MODEL_IDS } from "../../projectSchemas/runtime";
import { resolveScaffoldHarnessInput } from "./create/index";
import { readEnvFile } from "../../io/envFile";
import { BOX_RELEASE } from "../../core/project/backends/boxRelease";

async function run(
  args: string[],
  opts?: { core?: TestCoreClient; stdin?: string; platform?: NodeJS.Platform; ctx?: Context },
) {
  const io = testIO({ stdin: opts?.stdin });
  const core = opts?.core ?? new TestCoreClient();
  const root = createRootHandler(core, {
    io: io.io,
    globalConfigAccessor: new TestGlobalConfigAccessor(),
    logger: createSilentLogger(),
    platform: opts?.platform,
  });
  await root.route(["node", "agentcore", ...args], opts?.ctx);
  return { io, core };
}

async function runWithTelemetry(args: string[], opts?: { platform?: NodeJS.Platform }) {
  const { client, filePath, cleanup } = await getTestTelemetryClient();
  cleanups.push(cleanup);
  const error = await withTelemetry(ValueContext.EmptyContext(), client, (ctx) =>
    run(args, { ...opts, ctx }),
  ).then(
    () => undefined,
    (caught: unknown) => caught,
  );
  return { filePath, error };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(() => Promise.all(cleanups.splice(0).map((cleanup) => cleanup())));

test("project status requires an AgentCore project", async () => {
  cleanups.push((await inTempDirectory()).cleanup);
  await expect(run(["status"])).rejects.toThrow(/No AgentCore project found/);
});

test("project dev requires an AgentCore project", async () => {
  cleanups.push((await inTempDirectory()).cleanup);
  await expect(run(["dev"])).rejects.toThrow(/No AgentCore project found/);
});

describe("project create", () => {
  test("--json returns the created project without human success text", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    const { io } = await run([
      "create",
      "--name",
      "JsonProject",
      "--skip-install",
      "--skip-git",
      "--json",
    ]);
    const projectRoot = join(directory, "JsonProject");

    expect(JSON.parse(io.stdout())).toEqual({
      operation: "create",
      project: { name: "JsonProject", path: projectRoot },
    });
    expect(io.stderr()).not.toContain("created project");
    expect(io.stderr()).not.toContain("Next steps");
  });

  test("scaffolds an empty project when --template is omitted", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    await run(["create", "--name", "MyAgent", "--skip-install", "--skip-git"]);

    const projectRoot = join(directory, "MyAgent");
    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(spec.runtimes ?? []).toEqual([]);
    expect(spec.harnesses ?? []).toEqual([]);
    expect(existsSync(join(projectRoot, "app", "MyAgent"))).toBe(false);
  });

  test("refuses a project root that would exceed MAX_PATH on Windows, leaving nothing behind", async () => {
    const { path, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    const deep = join(path, "n".repeat(120));
    await mkdir(deep);
    process.chdir(deep);

    await expect(run(["create", "--name", "Deep"], { platform: "win32" })).rejects.toThrow(
      /too long for Windows/,
    );
    expect(await readdir(deep)).toEqual([]);

    await run(["create", "--name", "Deep", "--skip-install", "--skip-git"], { platform: "win32" });
    expect(await readdir(deep)).toEqual(["Deep"]);
  });

  test("an empty create installs CDK dependencies and git only (no uv sync)", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    const { io, core } = await run(["create", "--name", "MyAgent"]);

    const projectRoot = join(directory, "MyAgent");
    expect(core.projectCommands).toEqual([
      {
        command: ["npm", "install", "--loglevel=http"],
        cwd: join(projectRoot, "agentcore", "cdk"),
      },
      { command: ["git", "init"], cwd: projectRoot },
    ]);
    // An empty project has nothing to run or deploy yet, so the next steps point at `add`.
    expect(io.stderr()).toContain("created empty project 'MyAgent' in ./MyAgent.");
    expect(io.stderr()).toMatch(
      /next steps:\n  cd MyAgent\n  agentcore add harness +add a config-based agent/,
    );
    expect(io.stderr()).toMatch(/agentcore add runtime +add a code-based agent you write yourself/);
    expect(io.stderr()).toContain("agentcore add --help");
  });

  test("the empty template scaffolds a project with no runtime and no harness", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    const { io } = await run([
      "create",
      "--name",
      "MyAgent",
      "--template",
      "empty",
      "--skip-install",
      "--skip-git",
    ]);

    const projectRoot = join(directory, "MyAgent");
    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(spec.runtimes ?? []).toEqual([]);
    expect(spec.harnesses ?? []).toEqual([]);
    expect(existsSync(join(projectRoot, "app"))).toBe(true);
    expect(io.stderr()).toContain("next steps:\n  cd MyAgent\n  agentcore add harness");
  });

  test.each([
    ["agent-python-strands-box", { version: BOX_RELEASE.version }],
    ["agent-python-strands-box-container", { version: BOX_RELEASE.version }],
    ["agent-python-minimal-box", { version: BOX_RELEASE.version }],
    ["agent-python-langchain-box", { version: BOX_RELEASE.version }],
    ["a2a-python-strands-box", { version: BOX_RELEASE.version }],
    ["agui-python-strands-box", { version: BOX_RELEASE.version }],
    ["agent-python-strands", undefined],
    ["agent-python-minimal", undefined],
    ["agent-python-langchain", undefined],
    ["a2a-python-strands", undefined],
    ["agui-python-strands", undefined],
    ["mcp-python-fastmcp", undefined],
    ["agent-python-strands-container", undefined],
  ] as const)("create --template %s writes the runtime's box %j", async (template, box) => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    await run([
      "create",
      "--name",
      "BoxApp",
      "--template",
      template,
      "--skip-install",
      "--skip-git",
    ]);

    const spec = await Bun.file(join(directory, "BoxApp", "agentcore", "agentcore.json")).json();
    expect(spec.runtimes[0].box).toEqual(box);
  });

  test.each(["us-west-1", "ap-south-2", "us-gov-west-1"])(
    "create of a box template in %s warns that it cannot deploy there, and still creates it",
    async (region) => {
      const { path: directory, cleanup } = await inTempDirectory();
      cleanups.push(cleanup);
      const { io } = await run([
        "create",
        "--name",
        "BoxApp",
        "--template",
        "agent-python-strands-box",
        "--region",
        region,
        "--skip-install",
        "--skip-git",
      ]);

      expect(io.stderr()).toContain(
        `Warning: Box runs on AgentCore Runtime V2, which is not available in ${region}, so this ` +
          "project cannot be deployed there.",
      );
      expect(existsSync(join(directory, "BoxApp", "agentcore", "agentcore.json"))).toBe(true);
    },
  );

  test.each([
    ["a box template in us-west-2", "agent-python-strands-box", "us-west-2"],
    ["a template that is not a box template in us-west-1", "agent-python-strands", "us-west-1"],
  ])("create of %s gives no Runtime V2 warning", async (_name, template, region) => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    const { io } = await run([
      "create",
      "--name",
      "BoxApp",
      "--template",
      template,
      "--region",
      region,
      "--skip-install",
      "--skip-git",
    ]);

    expect(io.stderr()).not.toContain("AgentCore Runtime V2");
    expect(existsSync(join(directory, "BoxApp", "agentcore", "agentcore.json"))).toBe(true);
  });

  const createModelApp = (template: string, core: TestCoreClient, ...flags: string[]) =>
    run(
      [
        "create",
        "--name",
        "ModelApp",
        "--template",
        template,
        "--region",
        "us-west-2",
        "--skip-install",
        "--skip-git",
        ...flags,
      ],
      { core },
    );
  const NO_MODEL_ACCESS_WARNING =
    "Warning: Amazon Bedrock reports that the active AWS credentials have no access to the model " +
    `'${DEFAULT_MODEL_IDS.Bedrock}' in us-west-2, so runtime 'agent' may fail when it calls it. ` +
    "Get access to the model, or change the model the code in app/agent calls";

  // The box template records its model id in agentcore.json, and its Box gateway lets the agent
  // call only that model, so the warning names both places; the other leaves it to the code.
  test.each([
    ["agent-python-strands", "."],
    [
      "agent-python-strands-box",
      " and the modelId of runtime 'agent' in agentcore/agentcore.json.",
    ],
  ])(
    "create --template %s warns when the account has no access to its Bedrock model, and still creates it",
    async (template, ending) => {
      const { path: directory, cleanup } = await inTempDirectory();
      cleanups.push(cleanup);
      const core = new TestCoreClient();
      core.bedrockModels.withoutAccess.add(DEFAULT_MODEL_IDS.Bedrock);

      const { io } = await createModelApp(template, core);

      expect(io.stderr()).toContain(`${NO_MODEL_ACCESS_WARNING}${ending}`);
      expect(core.bedrockModels.calls).toEqual([
        { modelId: DEFAULT_MODEL_IDS.Bedrock, options: { region: "us-west-2" } },
      ]);
      expect(existsSync(join(directory, "ModelApp", "agentcore", "agentcore.json"))).toBe(true);
    },
  );

  test("create --json keeps the model access warning out of the JSON it prints", async () => {
    cleanups.push((await inTempDirectory()).cleanup);
    const core = new TestCoreClient();
    core.bedrockModels.withoutAccess.add(DEFAULT_MODEL_IDS.Bedrock);

    const { io } = await createModelApp("agent-python-strands", core, "--json");

    expect(JSON.parse(io.stdout())).toMatchObject({ operation: "create" });
    expect(io.stderr()).toContain(NO_MODEL_ACCESS_WARNING);
  });

  test.each<[string, string, (core: TestCoreClient) => void, number]>([
    ["the account has access to the model", "agent-python-strands", () => {}, 1],
    [
      "Bedrock cannot be asked",
      "agent-python-strands",
      (core) => {
        core.bedrockModels.withoutAccess.add(DEFAULT_MODEL_IDS.Bedrock);
        core.bedrockModels.error = new Error("Could not load credentials from any providers");
      },
      1,
    ],
    [
      "the template calls no model",
      "agent-python-minimal",
      (core) => core.bedrockModels.withoutAccess.add(DEFAULT_MODEL_IDS.Bedrock),
      0,
    ],
  ])("create gives no model access warning when %s", async (_name, template, arrange, asked) => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    const core = new TestCoreClient();
    arrange(core);

    const { io } = await createModelApp(template, core);

    expect(io.stderr()).not.toContain("no access to the model");
    expect(core.bedrockModels.calls).toHaveLength(asked);
    expect(existsSync(join(directory, "ModelApp", "agentcore", "agentcore.json"))).toBe(true);
  });

  test.each(["agent-python-strands", "empty"])(
    "create --template %s --containment private-vpc is refused and writes nothing",
    async (template) => {
      const { path: directory, cleanup } = await inTempDirectory();
      cleanups.push(cleanup);
      await expect(
        run([
          "create",
          "--name",
          "VpcApp",
          "--template",
          template,
          "--containment",
          "private-vpc",
          "--skip-install",
          "--skip-git",
        ]),
      ).rejects.toThrow("--containment private-vpc needs a box template");
      expect(existsSync(join(directory, "VpcApp"))).toBe(false);
    },
  );

  test.each([
    ["agent-python-strands-container", "ContainerLocal"],
    ["environment-python-bma", "ContainerLocal"],
    ["agent-python-strands-box-container", "ContainerLocal"],
    ["agent-python-strands-container", "Container"],
  ])(
    "create --template %s --build-config build %s scaffolds a runtime with that build",
    async (template, build) => {
      const { path: directory, cleanup } = await inTempDirectory();
      cleanups.push(cleanup);
      await run([
        "create",
        "--name",
        "LocalApp",
        "--template",
        template,
        "--build-config",
        JSON.stringify({ build }),
        "--skip-install",
        "--skip-git",
      ]);

      const projectRoot = join(directory, "LocalApp");
      const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
      expect(spec.runtimes).toHaveLength(1);
      expect(spec.runtimes[0]).toMatchObject({ name: "agent", build, dockerfile: "Dockerfile" });
      expect(existsSync(join(projectRoot, "app", "agent", "Dockerfile"))).toBe(true);
    },
  );

  test.each([
    ['{"build":"CodeZip"}', 'expected one of "Container"|"ContainerLocal"'],
    ['{"build":"ContainerLocal","dockerfile":"Dockerfile"}', '"dockerfile"'],
    ["{}", 'expected one of "Container"|"ContainerLocal"'],
  ])(
    "create --build-config %s on a container template is refused",
    async (buildConfig, message) => {
      const { path: directory, cleanup } = await inTempDirectory();
      cleanups.push(cleanup);
      await expect(
        run([
          "create",
          "--name",
          "LocalApp",
          "--template",
          "agent-python-strands-container",
          "--build-config",
          buildConfig,
          "--skip-install",
          "--skip-git",
        ]),
      ).rejects.toThrow(message);
      expect(existsSync(join(directory, "LocalApp"))).toBe(false);
    },
  );

  test.each([
    ["agent-python-strands-container", []],
    ["environment-python-bma", []],
    // The box setup (box version, Box gateway, profile, containment) is the same for both builds.
    ["agent-python-strands-box-container", []],
    ["agent-python-strands-box-container", ["--containment", "private-vpc"]],
  ])(
    "create --template %s %j with ContainerLocal differs from Container only in build",
    async (template, extraFlags) => {
      const { path: directory, cleanup } = await inTempDirectory();
      cleanups.push(cleanup);
      const specs: Record<string, unknown>[] = [];
      for (const build of ["Container", "ContainerLocal"]) {
        const name = `${build}App`;
        await run([
          "create",
          "--name",
          name,
          "--template",
          template,
          "--build-config",
          JSON.stringify({ build }),
          ...extraFlags,
          "--skip-install",
          "--skip-git",
        ]);
        const spec = await Bun.file(join(directory, name, "agentcore", "agentcore.json")).json();
        delete spec.name;
        for (const runtime of spec.runtimes) delete runtime.build;
        specs.push(spec);
      }
      expect(JSON.stringify(specs[1]).replaceAll("ContainerLocalApp", "ContainerApp")).toBe(
        JSON.stringify(specs[0]),
      );
    },
  );

  test.each([
    // A private-VPC project builds its image locally by default.
    [[], "ContainerLocal"],
    // An explicit --build-config wins over the private-VPC default.
    [["--build-config", '{"build":"Container"}'], "Container"],
  ])(
    "create --template agent-python-strands-box-container --containment private-vpc %j builds %s",
    async (extraFlags, build) => {
      const { path: directory, cleanup } = await inTempDirectory();
      cleanups.push(cleanup);
      await run([
        "create",
        "--name",
        "VpcApp",
        "--template",
        "agent-python-strands-box-container",
        "--containment",
        "private-vpc",
        ...extraFlags,
        "--skip-install",
        "--skip-git",
      ]);
      const spec = await Bun.file(join(directory, "VpcApp", "agentcore", "agentcore.json")).json();
      expect(spec.runtimes[0].build).toBe(build);
      expect(spec.projectType).toBe("box");
      expect(spec.runtimes[0].containment).toBe("PRIVATE_VPC");
    },
  );

  test("create --template without --build-config keeps the template's build", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    await run([
      "create",
      "--name",
      "CodeBuildApp",
      "--template",
      "agent-python-strands-container",
      "--skip-install",
      "--skip-git",
    ]);

    const spec = await Bun.file(
      join(directory, "CodeBuildApp", "agentcore", "agentcore.json"),
    ).json();
    expect(spec.runtimes[0].build).toBe("Container");
  });

  test.each([
    "agent-python-strands",
    "agent-typescript-strands",
    "agent-python-strands-box",
    "empty",
  ])("create --template %s --build-config is refused and writes nothing", async (template) => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    await expect(
      run([
        "create",
        "--name",
        "LocalApp",
        "--template",
        template,
        "--build-config",
        '{"build":"ContainerLocal"}',
        "--skip-install",
        "--skip-git",
      ]),
    ).rejects.toThrow(
      "--build-config needs a container template: agent-python-strands-container, " +
        "agent-python-strands-box-container, environment-python-bma.",
    );
    expect(existsSync(join(directory, "LocalApp"))).toBe(false);
  });

  test("an API key and an API key ARN are mutually exclusive on the harness path", () => {
    expect(() =>
      resolveScaffoldHarnessInput({
        name: "MyAgent",
        "model-provider": "open_ai",
        "api-key": "file://key.txt",
        "api-key-arn":
          "arn:aws:bedrock-agentcore:us-east-1:123456789012:token-vault/default/apikeycredentialprovider/k",
      }),
    ).toThrow(/either an API key or an API key credential provider ARN, not both/);
  });

  test("runs the post-scaffold steps and reports progress on stderr", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    const { io, core } = await run([
      "create",
      "--name",
      "MyAgent",
      "--template",
      "agent-python-minimal",
    ]);

    const projectRoot = join(directory, "MyAgent");
    expect(core.projectCommands).toEqual([
      {
        command: ["npm", "install", "--loglevel=http"],
        cwd: join(projectRoot, "agentcore", "cdk"),
      },
      { command: ["uv", "sync"], cwd: join(projectRoot, "app", "agent") },
      { command: ["git", "init"], cwd: projectRoot },
    ]);
    expect(io.stderr()).toContain("creating project tree");
    expect(io.stderr()).toContain("installing CDK dependencies with npm");
    expect(io.stderr()).toContain("syncing Python dependencies with uv");
    expect(io.stderr()).toContain("initializing git repository");
    expect(io.stderr()).toContain("created project 'MyAgent' in ./MyAgent");
    expect(io.stderr()).toContain("next steps:\n  cd MyAgent\n  agentcore dev");
  });

  test("--skip-install and --skip-git run no commands", async () => {
    cleanups.push((await inTempDirectory()).cleanup);
    const { core } = await run(["create", "--name", "MyAgent", "--skip-install", "--skip-git"]);

    expect(core.projectCommands).toEqual([]);
  });

  test("scaffolds the strands template with longAndShortTerm memory pre-configured", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    await run([
      "create",
      "--name",
      "MyProject",
      "--template",
      "agent-python-strands",
      "--skip-install",
      "--skip-git",
    ]);

    const projectRoot = join(directory, "MyProject");
    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(spec.runtimes[0]).toMatchObject({
      name: "agent",
      build: "CodeZip",
      codeLocation: "app/agent",
      runtimeVersion: "PYTHON_3_14",
    });
    const memory = (spec.memories ?? [])[0];
    expect(memory).toMatchObject({ name: "agentMemory", eventExpiryDuration: 30 });
    expect(memory.strategies.map(({ type }: { type: string }) => type)).toEqual([
      "SEMANTIC",
      "EPISODIC",
    ]);
    expect(await Bun.file(join(projectRoot, "app", "agent", "main.py")).exists()).toBe(true);
  });

  // The A2A and AG-UI strands templates scaffold the same Bedrock model module
  // as agent-python-strands — only the protocol differs.
  // The third column is each template's strands-agents version range: the A2A
  // template is pinned (upstream #2511) to a 1.57.x whose litellm extra already
  // caps litellm at 1.96.0, so it stays put; AG-UI's floor is 1.62.0, the first
  // release whose litellm extra excludes the compromised litellm 1.107.0.
  const PROTOCOL_STRANDS_TEMPLATES: [string, string, string][] = [
    ["a2a-python-strands", "A2A", "~= 1.57.2"],
    ["agui-python-strands", "AGUI", ">= 1.62.0, < 2.0.0"],
  ];

  test.each(PROTOCOL_STRANDS_TEMPLATES)(
    "%s scaffolds its Bedrock default",
    async (template, protocol, strandsRange) => {
      const { path: directory, cleanup } = await inTempDirectory();
      cleanups.push(cleanup);
      await run([
        "create",
        "--name",
        "MyProject",
        "--template",
        template,
        "--skip-install",
        "--skip-git",
      ]);

      const projectRoot = join(directory, "MyProject");
      const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
      expect(spec.runtimes[0]).toMatchObject({ protocol, modelProvider: "Bedrock" });
      expect(spec.runtimes[0].modelId).toBeUndefined();
      expect(spec.credentials ?? []).toEqual([]);
      const loadModel = await Bun.file(
        join(projectRoot, "app", "agent", "model", "load.py"),
      ).text();
      expect(loadModel).toContain("from strands.models.bedrock import BedrockModel");
      expect(loadModel).toContain(`model_id="${DEFAULT_MODEL_IDS.Bedrock}"`);
      const pyproject = await Bun.file(join(projectRoot, "app", "agent", "pyproject.toml")).text();
      expect(pyproject).toContain(`"strands-agents ${strandsRange}"`);
      expect(pyproject).not.toContain("strands-agents[");
    },
  );

  test("agent-typescript-strands keeps its Bedrock default without the identity module", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    await run([
      "create",
      "--name",
      "TsAgent",
      "--template",
      "agent-typescript-strands",
      "--skip-install",
      "--skip-git",
    ]);
    const appRoot = join(directory, "TsAgent", "app", "agent");
    const loadModel = await Bun.file(join(appRoot, "model", "load.ts")).text();
    expect(loadModel).toContain("from '@strands-agents/sdk/models/bedrock'");
    expect(loadModel).toContain(`modelId: '${DEFAULT_MODEL_IDS.Bedrock}'`);
    expect(loadModel).not.toContain("getApiKey");
    expect(existsSync(join(appRoot, "model", "apiKey.ts"))).toBe(false);
    const pkg = await Bun.file(join(appRoot, "package.json")).json();
    expect(Object.keys(pkg.dependencies)).toEqual([
      "@opentelemetry/api",
      "@strands-agents/sdk",
      "bedrock-agentcore",
      "tsx",
      "zod",
    ]);
  });

  test("scaffolds a Container agent from the strands -container template", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    await run([
      "create",
      "--name",
      "MyProject",
      "--template",
      "agent-python-strands-container",
      "--skip-install",
      "--skip-git",
    ]);

    const projectRoot = join(directory, "MyProject");
    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(spec.runtimes[0]).toMatchObject({
      name: "agent",
      build: "Container",
      codeLocation: "app/agent",
      dockerfile: "Dockerfile",
    });
    expect(spec.runtimes[0].runtimeVersion).toBeUndefined();
    const runtimeRoot = join(projectRoot, "app", "agent");
    expect(await Bun.file(join(runtimeRoot, "Dockerfile")).exists()).toBe(true);
    expect(await Bun.file(join(runtimeRoot, ".dockerignore")).exists()).toBe(true);
  });

  test("scaffolds a Bedrock Managed Agents execution environment", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    const { core } = await run([
      "create",
      "--name",
      "BmaProject",
      "--template",
      "environment-python-bma",
    ]);

    const projectRoot = join(directory, "BmaProject");
    const runtimeRoot = join(projectRoot, "app", "agent");
    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(spec.runtimes).toEqual([
      {
        name: "agent",
        build: "Container",
        bedrockManagedAgents: true,
        entrypoint: "lifecycle/server.py",
        codeLocation: "app/agent",
        dockerfile: "Dockerfile",
        additionalPolicies: ["bma-acr-policy.json"],
        protocol: "HTTP",
        lifecycleConfiguration: {
          idleRuntimeSessionTimeout: 1800,
          maxLifetime: 28800,
        },
        tags: { "agentcore:template": "BedrockManagedAgents" },
      },
    ]);
    expect(spec.memories ?? []).toEqual([]);
    expect(await Bun.file(join(runtimeRoot, "lifecycle", "server.py")).exists()).toBe(true);
    expect(await Bun.file(join(runtimeRoot, "client.py")).exists()).toBe(true);
    expect(await Bun.file(join(runtimeRoot, ".dockerignore")).exists()).toBe(true);
    expect(await Bun.file(join(runtimeRoot, "Dockerfile")).text()).toContain(
      "RUN uv sync --no-dev",
    );
    expect(core.projectCommands).toEqual([
      {
        command: ["npm", "install", "--loglevel=http"],
        cwd: join(projectRoot, "agentcore", "cdk"),
      },
      { command: ["git", "init"], cwd: projectRoot },
    ]);
  });

  test("omits the Dockerfile from a CodeZip strands template", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    await run([
      "create",
      "--name",
      "MyProject",
      "--template",
      "agent-python-strands",
      "--skip-install",
      "--skip-git",
    ]);

    const runtimeRoot = join(directory, "MyProject", "app", "agent");
    expect(await Bun.file(join(runtimeRoot, "Dockerfile")).exists()).toBe(false);
    expect(await Bun.file(join(runtimeRoot, ".dockerignore")).exists()).toBe(false);
  });

  test("generates uv.lock for a Container scaffold even with --skip-install", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    const { core } = await run([
      "create",
      "--name",
      "MyProject",
      "--template",
      "agent-python-strands-container",
      "--skip-install",
      "--skip-git",
    ]);

    expect(core.projectCommands).toContainEqual({
      command: ["uv", "lock"],
      cwd: join(directory, "MyProject", "app", "agent"),
    });
  });

  test("scaffolds an MCP server from the mcp-python-fastmcp template (CodeZip default)", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    await run([
      "create",
      "--name",
      "MyProject",
      "--template",
      "mcp-python-fastmcp",
      "--skip-install",
      "--skip-git",
    ]);

    const projectRoot = join(directory, "MyProject");
    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(spec.runtimes[0]).toMatchObject({
      name: "agent",
      build: "CodeZip",
      protocol: "MCP",
      codeLocation: "app/agent",
      runtimeVersion: "PYTHON_3_14",
    });
    const runtimeRoot = join(projectRoot, "app", "agent");
    const mainPy = await Bun.file(join(runtimeRoot, "main.py")).text();
    expect(mainPy).toContain("FastMCP");
    expect(mainPy).toContain('port=int(os.environ.get("FASTMCP_PORT", "8000"))');
    expect(mainPy).toContain('mcp.run(transport="streamable-http")');
    expect(await Bun.file(join(runtimeRoot, "Dockerfile")).exists()).toBe(false);
    expect(spec.memories ?? []).toEqual([]);
  });

  test("scaffolds the minimal Python template", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    await run([
      "create",
      "--name",
      "MyAgent",
      "--template",
      "agent-python-minimal",
      "--skip-install",
      "--skip-git",
    ]);

    const projectRoot = join(directory, "MyAgent");
    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(spec.runtimes).toEqual([
      {
        name: "agent",
        build: "CodeZip",
        entrypoint: "main.py",
        codeLocation: "app/agent",
        runtimeVersion: "PYTHON_3_14",
      },
    ]);
    expect(spec.memories ?? []).toEqual([]);
  });

  test("scaffolds the LangChain template with no credentials", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    await run([
      "create",
      "--name",
      "MyAgent",
      "--template",
      "agent-python-langchain",
      "--skip-install",
      "--skip-git",
    ]);

    const projectRoot = join(directory, "MyAgent");
    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(spec.credentials ?? []).toEqual([]);
  });

  test("scaffolds a TypeScript strands runtime with memory pre-configured", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    await run([
      "create",
      "--name",
      "MyAgent",
      "--template",
      "agent-typescript-strands",
      "--skip-install",
      "--skip-git",
    ]);

    const projectRoot = join(directory, "MyAgent");
    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    // NODE_22 runtimes deploy a compiled main.js, so the spec entrypoint is main.js
    // even though the scaffolded source is main.ts.
    expect(spec.runtimes[0]).toMatchObject({
      name: "agent",
      build: "CodeZip",
      entrypoint: "main.js",
      codeLocation: "app/agent",
      runtimeVersion: "NODE_22",
      protocol: "HTTP",
    });
    expect(spec.memories ?? []).toHaveLength(1);
    expect(await Bun.file(join(projectRoot, "app", "agent", "main.ts")).exists()).toBe(true);
  });

  test.each([
    [[], "empty"],
    [["--template", "agent-python-minimal"], "agent-python-minimal"],
  ] as const)("create %j records project_template %s", async (templateArgs, template) => {
    cleanups.push((await inTempDirectory()).cleanup);
    const { filePath, error } = await runWithTelemetry([
      "create",
      "--name",
      "MyAgent",
      "--skip-install",
      "--skip-git",
      ...templateArgs,
    ]);
    expect(error).toBeUndefined();
    await assertMetricEmitted(filePath, "cli.command_run", {
      command_path: "/agentcore/create",
      exit_reason: "success",
      project_template: template,
    });
  });

  test("a create that fails still records the chosen project_template", async () => {
    const { path, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    const deep = join(path, "n".repeat(120));
    await mkdir(deep);
    process.chdir(deep);

    const { filePath, error } = await runWithTelemetry(
      ["create", "--name", "Deep", "--template", "agent-python-strands"],
      { platform: "win32" },
    );
    expect(error).toBeInstanceOf(InputValidationError);
    await assertMetricEmitted(filePath, "cli.command_run", {
      exit_reason: "failure",
      project_template: "agent-python-strands",
    });
  });

  test("rejects an invalid --name", async () => {
    cleanups.push((await inTempDirectory()).cleanup);
    await expect(run(["create", "--name", "1-bad"])).rejects.toThrow();
  });

  test("rejects a reserved --name", async () => {
    cleanups.push((await inTempDirectory()).cleanup);
    await expect(run(["create", "--name", "test"])).rejects.toThrow(/conflicts with/);
  });

  test("rejects the model flags it no longer takes", async () => {
    cleanups.push((await inTempDirectory()).cleanup);
    for (const removed of ["--model-provider", "--model-id", "--api-key", "--api-base"]) {
      await expect(run(["create", "--name", "MyAgent", removed, "x"])).rejects.toThrow(
        `unknown option '${removed}'`,
      );
    }
  });

  test("rejects an unknown --template value", async () => {
    cleanups.push((await inTempDirectory()).cleanup);
    await expect(run(["create", "--name", "MyAgent", "--template", "nonsense"])).rejects.toThrow();
  });
});

describe("project add config-bundle", () => {
  const components = {
    "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/orders-agent": {
      configuration: {
        systemPrompt: "Help customers with their orders.",
        temperature: 0.2,
      },
    },
  };

  test("adds a configuration bundle to agentcore.json", async () => {
    const { projectRoot, cleanup } = await initProject();
    cleanups.push(cleanup);
    const { io } = await run([
      "add",
      "config-bundle",
      "--name",
      "OrdersConfig",
      "--components",
      JSON.stringify(components),
    ]);

    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(spec.configBundles).toEqual([
      {
        name: "OrdersConfig",
        type: "ConfigurationBundle",
        components,
        branchName: "mainline",
      },
    ]);
    expect(io.stderr()).toContain("added configuration bundle 'OrdersConfig' to 'TestProject'");
  });

  test("stores optional configuration bundle fields", async () => {
    const { projectRoot, cleanup } = await initProject();
    cleanups.push(cleanup);
    const kmsKeyArn = "arn:aws:kms:us-east-1:123456789012:key/12345678-1234-1234-1234-123456789012";

    await run([
      "add",
      "config-bundle",
      "--name",
      "OrdersConfig",
      "--description",
      "Configuration for the order support runtime",
      "--components",
      JSON.stringify(components),
      "--branch-name",
      "production",
      "--commit-message",
      "Add the initial order support configuration",
      "--kms-key-arn",
      kmsKeyArn,
    ]);

    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(spec.configBundles[0]).toEqual({
      name: "OrdersConfig",
      type: "ConfigurationBundle",
      description: "Configuration for the order support runtime",
      components,
      branchName: "production",
      commitMessage: "Add the initial order support configuration",
      kmsKeyArn,
    });
  });

  test("reads components from a file", async () => {
    const { projectRoot, cleanup } = await initProject();
    cleanups.push(cleanup);
    const componentsPath = join(projectRoot, "components.json");
    await Bun.write(componentsPath, JSON.stringify(components));

    await run([
      "add",
      "config-bundle",
      "--name",
      "OrdersConfig",
      "--components",
      `file://${componentsPath}`,
    ]);

    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(spec.configBundles[0].components).toEqual(components);
  });

  test("adds no files under app", async () => {
    const { projectRoot, cleanup } = await initProject();
    cleanups.push(cleanup);

    await run([
      "add",
      "config-bundle",
      "--name",
      "OrdersConfig",
      "--components",
      JSON.stringify(components),
    ]);

    expect(existsSync(join(projectRoot, "app", "OrdersConfig"))).toBe(false);
  });

  test("rejects a duplicate configuration bundle name", async () => {
    const { cleanup } = await initProject();
    cleanups.push(cleanup);
    const args = [
      "add",
      "config-bundle",
      "--name",
      "OrdersConfig",
      "--components",
      JSON.stringify(components),
    ];

    await run(args);
    await expect(run(args)).rejects.toBeInstanceOf(InputValidationError);
  });

  test.each<[string, string[], string?]>([
    [
      "missing name",
      ["--components", JSON.stringify(components)],
      "required option '--name' not specified",
    ],
    [
      "missing components",
      ["--name", "OrdersConfig"],
      "required option '--components' not specified",
    ],
    ["invalid name", ["--name", "orders-config", "--components", JSON.stringify(components)]],
    [
      "a deployed name over the 100-character service limit",
      ["--name", `c${"x".repeat(80)}`, "--components", JSON.stringify(components)],
      `Configuration bundle deployed name 'TestProject_default_c${"x".repeat(80)}' is 101 characters. The maximum is 100.`,
    ],
    ["empty components", ["--name", "OrdersConfig", "--components", "{}"]],
    [
      "component without configuration",
      ["--name", "OrdersConfig", "--components", '{"arn:component":{}}'],
    ],
    [
      "non-object component configuration",
      [
        "--name",
        "OrdersConfig",
        "--components",
        '{"arn:component":{"configuration":"not-an-object"}}',
      ],
    ],
    [
      "unexpected component field",
      [
        "--name",
        "OrdersConfig",
        "--components",
        '{"arn:component":{"configuration":{},"unexpected":true}}',
      ],
    ],
    ["malformed components", ["--name", "OrdersConfig", "--components", "{not-json"]],
    [
      "empty description",
      ["--name", "OrdersConfig", "--description", "", "--components", JSON.stringify(components)],
    ],
    [
      "branch name above maximum length",
      [
        "--name",
        "OrdersConfig",
        "--components",
        JSON.stringify(components),
        "--branch-name",
        "b".repeat(129),
      ],
    ],
    [
      "commit message above maximum length",
      [
        "--name",
        "OrdersConfig",
        "--components",
        JSON.stringify(components),
        "--commit-message",
        "m".repeat(501),
      ],
    ],
    [
      "invalid KMS key ARN",
      [
        "--name",
        "OrdersConfig",
        "--components",
        JSON.stringify(components),
        "--kms-key-arn",
        "not-an-arn",
      ],
    ],
  ])("rejects %s", async (...[_label, flags, requiredMessage]) => {
    const { cleanup } = await initProject();
    cleanups.push(cleanup);
    await expectError(
      run(["add", "config-bundle", ...flags]),
      requiredMessage ?? /./,
      InputValidationError,
    );
  });
});

describe("project add credentials", () => {
  test("--json reports the credential without exposing its secret", async () => {
    const { projectRoot, cleanup } = await initProject();
    cleanups.push(cleanup);
    const keyPath = join(projectRoot, "key.txt");
    await Bun.write(keyPath, "sk-secret-value\n");

    const { io } = await run([
      "add",
      "credentials",
      "api-key",
      "--name",
      "svc-key",
      "--api-key",
      `file://${keyPath}`,
      "--json",
    ]);

    expect(JSON.parse(io.stdout())).toEqual({
      operation: "add",
      project: { name: "TestProject", path: projectRoot },
      resource: { type: "credential", name: "svc-key" },
    });
    expect(io.stdout()).not.toContain("sk-secret-value");
    expect(io.stderr()).not.toContain("added credential");
  });

  test("api-key with a file:// secret records the spec entry and stores the trailing-newline-stripped key in .env.local", async () => {
    const { projectRoot, cleanup } = await initProject();
    cleanups.push(cleanup);
    const keyPath = join(projectRoot, "key.txt");
    // The trailing newline mirrors `echo` and editor output; it must not reach the value.
    await Bun.write(keyPath, "sk-123\n");

    await run([
      "add",
      "credentials",
      "api-key",
      "--name",
      "svc-key",
      "--api-key",
      `file://${keyPath}`,
    ]);

    const agentcoreJson = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(agentcoreJson.credentials).toEqual([
      { authorizerType: "ApiKeyCredentialProvider", name: "svc-key" },
    ]);

    const env = await Bun.file(join(projectRoot, "agentcore", ".env.local")).text();
    expect(env).toContain("AGENTCORE_CREDENTIAL_SVC_KEY='enc:v1:");
    expect(env).not.toContain("sk-123");
    expect(
      (await readEnvFile(join(projectRoot, "agentcore", ".env.local")))
        .AGENTCORE_CREDENTIAL_SVC_KEY,
    ).toBe("sk-123");
  });

  test("api-key without a secret writes a commented placeholder and tells the user to fill it", async () => {
    const { projectRoot, cleanup } = await initProject();
    cleanups.push(cleanup);
    const { io } = await run(["add", "credentials", "api-key", "--name", "svc-key"]);

    const env = await Bun.file(join(projectRoot, "agentcore", ".env.local")).text();
    expect(env).toContain("# API key for credential provider 'svc-key' (set before deploy)");
    expect(env).toContain("AGENTCORE_CREDENTIAL_SVC_KEY=\n");
    expect(io.stderr()).toContain(
      "Set AGENTCORE_CREDENTIAL_SVC_KEY in agentcore/.env.local before you deploy",
    );
  });

  test("--json reports credential setup guidance as structured notes", async () => {
    const { cleanup } = await initProject();
    cleanups.push(cleanup);
    const { io } = await run(["add", "credentials", "api-key", "--name", "svc-key", "--json"]);

    expect(JSON.parse(io.stdout()).notes).toEqual([
      "Set AGENTCORE_CREDENTIAL_SVC_KEY in agentcore/.env.local before you deploy.",
    ]);
    expect(io.stderr()).not.toContain("before you deploy");
  });

  test("api-key with an external secret reference records it in the spec and skips .env.local", async () => {
    const { projectRoot, cleanup } = await initProject();
    cleanups.push(cleanup);
    const secretRef = {
      secretId: "arn:aws:secretsmanager:us-west-2:123456789012:secret:s",
      jsonKey: "apiKey",
    };

    await run([
      "add",
      "credentials",
      "api-key",
      "--name",
      "svc-key",
      "--api-key-secret-reference",
      JSON.stringify(secretRef),
    ]);

    const agentcoreJson = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(agentcoreJson.credentials).toEqual([
      { authorizerType: "ApiKeyCredentialProvider", name: "svc-key", secretRef },
    ]);
    const env = await Bun.file(join(projectRoot, "agentcore", ".env.local")).text();
    expect(env).not.toContain("AGENTCORE_CREDENTIAL_SVC_KEY");
  });

  const discoveryUrl = "https://idp.example.com/.well-known/openid-configuration";

  test("oauth custom with guided flags and a stdin secret records the spec entry and the secret", async () => {
    const { projectRoot, cleanup } = await initProject();
    cleanups.push(cleanup);

    await run(
      [
        "add",
        "credentials",
        "oauth",
        "--name",
        "idp",
        "--discovery-url",
        discoveryUrl,
        "--client-id",
        "client-1",
        "--scopes",
        "openid",
        "email",
        "--client-secret",
        "-",
      ],
      { stdin: "sssh" },
    );

    const agentcoreJson = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(agentcoreJson.credentials).toEqual([
      {
        authorizerType: "OAuthCredentialProvider",
        name: "idp",
        vendor: "CustomOauth2",
        clientId: "client-1",
        discoveryUrl,
        scopes: ["openid", "email"],
      },
    ]);

    const env = await Bun.file(join(projectRoot, "agentcore", ".env.local")).text();
    expect(env).not.toContain("sssh");
    expect(
      (await readEnvFile(join(projectRoot, "agentcore", ".env.local")))
        .AGENTCORE_CREDENTIAL_IDP_CLIENT_SECRET,
    ).toBe("sssh");
  });

  test("oauth vendored with --provider-configuration records the config and a secret placeholder", async () => {
    const { projectRoot, cleanup } = await initProject();
    cleanups.push(cleanup);

    const { io } = await run([
      "add",
      "credentials",
      "oauth",
      "--name",
      "github",
      "--vendor",
      "GithubOauth2",
      "--provider-configuration",
      '{"githubOauth2ProviderConfig":{"clientId":"client-1"}}',
    ]);

    const agentcoreJson = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(agentcoreJson.credentials).toEqual([
      {
        authorizerType: "OAuthCredentialProvider",
        name: "github",
        vendor: "GithubOauth2",
        providerConfig: { githubOauth2ProviderConfig: { clientId: "client-1" } },
      },
    ]);

    const env = await Bun.file(join(projectRoot, "agentcore", ".env.local")).text();
    expect(env).toContain("AGENTCORE_CREDENTIAL_GITHUB_CLIENT_SECRET=\n");
    expect(io.stderr()).toContain(
      "Set AGENTCORE_CREDENTIAL_GITHUB_CLIENT_SECRET in agentcore/.env.local before you deploy",
    );
  });

  test("preserves existing .env.local content and never overwrites an existing key", async () => {
    const { projectRoot, cleanup } = await initProject();
    cleanups.push(cleanup);
    const envPath = join(projectRoot, "agentcore", ".env.local");
    const original = await Bun.file(envPath).text();
    await Bun.write(envPath, `${original}AGENTCORE_CREDENTIAL_SVC_KEY=user-managed\n`);

    const { io } = await run(["add", "credentials", "api-key", "--name", "svc-key"]);

    const env = await Bun.file(envPath).text();
    expect(env).toStartWith(original);
    expect(env.match(/AGENTCORE_CREDENTIAL_SVC_KEY=/g)).toHaveLength(1);
    expect(env).not.toContain("user-managed");
    expect((await readEnvFile(envPath)).AGENTCORE_CREDENTIAL_SVC_KEY).toBe("user-managed");
    expect(io.stderr()).toContain("already exists");
  });

  test("creates .env.local when the project lacks one", async () => {
    const { projectRoot, cleanup } = await initProject();
    cleanups.push(cleanup);
    const envPath = join(projectRoot, "agentcore", ".env.local");
    await rm(envPath);

    await run(["add", "credentials", "api-key", "--name", "svc-key"]);

    const env = await Bun.file(envPath).text();
    expect(env).toContain("AGENTCORE_CREDENTIAL_SVC_KEY=\n");
  });

  test("rejects a duplicate credential name across credential types", async () => {
    const { cleanup } = await initProject();
    cleanups.push(cleanup);
    await run(["add", "credentials", "api-key", "--name", "dup"]);
    await expect(
      run(["add", "credentials", "oauth", "--name", "dup", "--discovery-url", discoveryUrl]),
    ).rejects.toThrow(/already exists/);
  });

  test("rejects two names that derive the same environment variable", async () => {
    const { cleanup } = await initProject();
    cleanups.push(cleanup);
    await run(["add", "credentials", "api-key", "--name", "svc-key"]);
    await expect(run(["add", "credentials", "api-key", "--name", "svc_key"])).rejects.toThrow(
      /same environment variable/,
    );
  });

  test("rejects different credential types that collide on one secret variable", async () => {
    const { cleanup } = await initProject();
    cleanups.push(cleanup);
    // OAuth 'foo' → AGENTCORE_CREDENTIAL_FOO_CLIENT_SECRET; api-key 'foo_client_secret' → the same.
    await run(["add", "credentials", "oauth", "--name", "foo", "--discovery-url", discoveryUrl]);
    await expect(
      run(["add", "credentials", "api-key", "--name", "foo_client_secret"]),
    ).rejects.toThrow(/same environment variable/);
  });

  test("rejects a name ending in a field suffix even with nothing to collide with", async () => {
    const { cleanup } = await initProject();
    cleanups.push(cleanup);
    // Nothing in the spec derives AGENTCORE_CREDENTIAL_SVC_CLIENT_ID, but a pre-0.29
    // OAuth credential named 'svc' would read it as its client id.
    await expect(run(["add", "credentials", "api-key", "--name", "svc-client-id"])).rejects.toThrow(
      /_CLIENT_ID/,
    );
  });

  test.each<
    [label: string, args: string[], message: RegExp, errorType?: Parameters<typeof expectError>[2]]
  >([
    [
      "api-key: an inline secret value",
      ["api-key", "--name", "x", "--api-key", "sk-inline"],
      /file:\/\//,
      SourceResolutionError,
    ],
    [
      "api-key: a multi-line secret",
      ["api-key", "--name", "x", "--api-key", "-"],
      /single-line/,
      SourceResolutionError,
    ],
    [
      "oauth: an inline secret value",
      ["oauth", "--name", "x", "--discovery-url", discoveryUrl, "--client-secret", "sssh"],
      /file:\/\//,
      SourceResolutionError,
    ],
    [
      "api-key: a secret combined with a secret reference",
      [
        "api-key",
        "--name",
        "x",
        "--api-key",
        "-",
        "--api-key-secret-reference",
        '{"secretId":"arn:aws:secretsmanager:us-west-2:123:secret:s","jsonKey":"apiKey"}',
      ],
      /mutually exclusive/,
    ],
    [
      "oauth: a secret combined with a secret reference",
      [
        "oauth",
        "--name",
        "x",
        "--discovery-url",
        discoveryUrl,
        "--client-secret",
        "-",
        "--client-secret-reference",
        '{"secretId":"arn:aws:secretsmanager:us-west-2:123:secret:s","jsonKey":"clientSecret"}',
      ],
      /mutually exclusive/,
    ],
    ["api-key: a missing --name", ["api-key"], /--name/],
    ["oauth: a missing --name", ["oauth"], /--name/],
    [
      "oauth: a vendored provider without --provider-configuration",
      ["oauth", "--name", "x", "--vendor", "GithubOauth2"],
      /--provider-configuration/,
    ],
    [
      "oauth: a guided custom provider without --discovery-url",
      ["oauth", "--name", "x", "--client-id", "c"],
      /--discovery-url/,
    ],
    [
      "oauth: --provider-configuration combined with --scopes",
      [
        "oauth",
        "--name",
        "x",
        "--vendor",
        "GithubOauth2",
        "--provider-configuration",
        '{"githubOauth2ProviderConfig":{"clientId":"c"}}',
        "--scopes",
        "repo",
      ],
      /mutually exclusive/,
    ],
    [
      "oauth: secret material inside --provider-configuration",
      [
        "oauth",
        "--name",
        "x",
        "--vendor",
        "GithubOauth2",
        "--provider-configuration",
        '{"githubOauth2ProviderConfig":{"clientId":"c","clientSecret":"sssh"}}',
      ],
      /secret material/,
    ],
  ])("rejects %s", async (_label, args, message, errorType = InputValidationError) => {
    const { cleanup } = await initProject();
    cleanups.push(cleanup);
    const promise = run(["add", "credentials", ...args], { stdin: "line1\nline2" });
    await expectError(promise, message, errorType);
  });
});

describe("project build", () => {
  async function inBuildableProject(): Promise<string> {
    const { projectRoot, cleanup } = await initProject({ name: "MyAgent" });
    cleanups.push(cleanup);
    // create --skip-install installs nothing, and build installs a missing library.
    const cdkDirectory = join(projectRoot, "agentcore", "cdk");
    const library = join(cdkDirectory, "node_modules", "@aws", "agentcore-cdk");
    const { dependencies } = JSON.parse(await readFile(join(cdkDirectory, "package.json"), "utf8"));
    await mkdir(library, { recursive: true });
    await writeFile(
      join(library, "package.json"),
      JSON.stringify({ version: dependencies["@aws/agentcore-cdk"] }),
    );
    return projectRoot;
  }

  test("synthesizes the CDK app of the enclosing project", async () => {
    const projectRoot = await inBuildableProject();
    const { io, core } = await run(["build"]);

    expect(core.projectCommands).toEqual([
      {
        command: [
          "npm",
          "run",
          "cdk",
          "--",
          "synth",
          "--quiet",
          "--output",
          join(projectRoot, "agentcore", "cdk", "cdk.out"),
        ],
        cwd: join(projectRoot, "agentcore", "cdk"),
      },
    ]);
    expect(io.stderr()).toContain("synthesizing CloudFormation templates");
    expect(io.stderr()).toContain("built project 'MyAgent'");
  });

  test("resolves the project from a nested directory", async () => {
    const projectRoot = await inBuildableProject();
    // The default (empty) create still scaffolds the app directory.
    process.chdir(join(projectRoot, "app"));

    const { core } = await run(["build"]);

    expect(core.projectCommands.map(({ cwd }) => cwd)).toEqual([
      join(projectRoot, "agentcore", "cdk"),
    ]);
  });

  test("fails with actionable guidance outside a project", async () => {
    cleanups.push((await inTempDirectory()).cleanup);
    await expect(run(["build"])).rejects.toThrow(/No AgentCore project found/);
  });

  test("installs the CDK dependencies when they have not been installed", async () => {
    const projectRoot = await inBuildableProject();
    await rm(join(projectRoot, "agentcore", "cdk", "node_modules"), { recursive: true });

    const { core } = await run(["build"]);

    expect(core.projectCommands[0]).toEqual({
      command: ["npm", "install", "--no-audit", "--no-fund"],
      cwd: join(projectRoot, "agentcore", "cdk"),
    });
  });
});

describe("project deploy", () => {
  test("requires an AgentCore project", async () => {
    cleanups.push((await inTempDirectory()).cleanup);
    await expect(run(["deploy"])).rejects.toThrow(/No AgentCore project found/);
  });

  // A bare `deploy` on a fresh project synthesizes the default target instead
  // of rejecting (covered with a stubbed backend in deploy/index.test.ts); only
  // a named target still demands configuration.
  test("rejects a project with no deployment targets for a named target", async () => {
    const { cleanup } = await initProject();
    cleanups.push(cleanup);
    await expect(run(["deploy", "--target", "staging"])).rejects.toThrow(
      /No deployment targets are configured/,
    );
  });
});

describe("create in China regions", () => {
  const skips = ["--skip-install", "--skip-git"];

  test("rejects a Bedrock-wired template", async () => {
    cleanups.push((await inTempDirectory()).cleanup);
    await expect(
      run([
        "create",
        "--name",
        "CnAgent",
        "--template",
        "agent-python-strands",
        ...skips,
        "--region",
        "cn-north-1",
      ]),
    ).rejects.toThrow(
      /not accessible from China regions.*To use this template.*'agentcore create' takes no model flags/,
    );
  });

  test("rejects the Bedrock Managed Agents template", async () => {
    cleanups.push((await inTempDirectory()).cleanup);
    await expect(
      run([
        "create",
        "--name",
        "CnBma",
        "--template",
        "environment-python-bma",
        ...skips,
        "--region",
        "cn-north-1",
      ]),
    ).rejects.toThrow(/Bedrock Managed Agents is not available in China regions/);
  });

  test.each(["a2a-python-strands", "agui-python-strands"])(
    "rejects %s on its Bedrock default",
    async (template) => {
      cleanups.push((await inTempDirectory()).cleanup);
      await expect(
        run([
          "create",
          "--name",
          "CnProto",
          "--template",
          template,
          ...skips,
          "--region",
          "cn-north-1",
        ]),
      ).rejects.toThrow(/not accessible from China regions/);
    },
  );

  test("allows a provider-free template", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    await run([
      "create",
      "--name",
      "CnMcp",
      "--template",
      "mcp-python-fastmcp",
      ...skips,
      "--region",
      "cn-north-1",
    ]);

    const spec = JSON.parse(
      await readFile(join(directory, "CnMcp", "agentcore", "agentcore.json"), "utf8"),
    );
    expect(spec.runtimes[0].modelProvider).toBeUndefined();
  });

  test("allows omitting --template, which scaffolds the empty project", async () => {
    cleanups.push((await inTempDirectory()).cleanup);
    const { io } = await run(["create", "--name", "CnDefault", ...skips, "--region", "cn-north-1"]);
    // Harnesses are not available in China, so the next steps skip `add harness`.
    expect(io.stderr()).toContain("next steps:\n  cd CnDefault\n  agentcore add runtime");
    expect(io.stderr()).not.toContain("add harness");
  });

  test("allows the empty template", async () => {
    cleanups.push((await inTempDirectory()).cleanup);
    await run([
      "create",
      "--name",
      "CnEmpty",
      "--template",
      "empty",
      ...skips,
      "--region",
      "cn-north-1",
    ]);
  });
});
