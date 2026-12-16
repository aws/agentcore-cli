import { afterEach, describe, expect, test } from "bun:test";
import { parse } from "smol-toml";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { writeMigrationState } from "./migrate/journal";
import { dirname, join, relative } from "node:path";
import { homedir, tmpdir } from "node:os";
import semver from "semver";
import {
  DeserializationError,
  InputValidationError,
  ProjectStateError,
  RegionUnsupportedFeatureError,
  ResourceNotFoundError,
  TargetOverrideValidationError,
} from "../../errors/errors";
import type { AwsDeploymentTarget } from "../../projectSchemas/aws-targets";
import {
  credentialEnvVarName,
  credentialProviderNameEnvVarName,
} from "../../projectSchemas/credential";
import { boxGatewaySpec, ProjectSpecSchema } from "../../projectSchemas/project";
import type { FilesystemConfiguration } from "../../projectSchemas/runtime";
import { ENV_LOCAL_RELATIVE_PATH } from "./envLocal";
import { readEnvFile } from "../../io/envFile";
import {
  BMA_CN_MESSAGE,
  cnConnectorTargetMessage,
  cnUnsupportedResourceMessage,
  FsProjectManager,
  LITELLM_BEDROCK_MODEL_ID_CN_MESSAGE,
  LITELLM_MODEL_ID_REQUIRED_CN_MESSAGE,
  MEMORY_STRIPPED_CN_MESSAGE,
  MODEL_PROVIDER_RUNTIMES_CN_MESSAGE,
  PUBLIC_BYO_ACCESS_POINT_MOUNTS_CN_MESSAGE,
  chinaModelProviderRestriction,
  modelProviderOverridableCnMessage,
} from "./manager";
import {
  getDefaultMemorySpec,
  resolveRuntimeTemplateShortcut,
} from "../../handlers/project/shortcuts";
import {
  type AddResourceInput,
  type CreateProjectInput,
  type DeployResult,
  type Project,
  type ProjectEvent,
  type ScaffoldRuntimeInput,
  type AddResourceOptions,
} from "../../handlers/project/types";
import { createSilentLogger, TestIdentityClient } from "../../testing";
import {
  boxLocalProfileFile,
  boxProfileWarnings,
  renderAwsMetadataPolicy,
  renderBoxProfile,
} from "./templates/boxProfile";
import { defaultLogTargetNotice } from "./runtimeProfile/rules/additions";
import type { DeployBackendInput, ProjectBackend } from "./backends/types";
import { BOX_INSTALL_HINT, BOX_RELEASE } from "./backends/boxRelease";
import { MissingToolError } from "../../io/exec";
import { FakeBoxProfileResolver } from "./boxProfileResolver-test-support";
import { seedBoxCache } from "./backends/box-release-test-support";
import { MINIMUM_COMPATIBLE_CDK_VERSION } from "./backends/cdk/compatibility";

const AGENT_PYTHON = resolveRuntimeTemplateShortcut("agent-python-minimal");
const AGENT_PYTHON_STRANDS = resolveRuntimeTemplateShortcut("agent-python-strands");
const AGENT_PYTHON_STRANDS_CONTAINER = resolveRuntimeTemplateShortcut(
  "agent-python-strands-container",
);
const AGENT_PYTHON_STRANDS_BOX = resolveRuntimeTemplateShortcut("agent-python-strands-box");
const AGENT_PYTHON_STRANDS_BOX_CONTAINER = resolveRuntimeTemplateShortcut(
  "agent-python-strands-box-container",
);
const BOX_PROFILE_FILE = boxLocalProfileFile(AGENT_PYTHON_STRANDS_BOX.runtimeName);
const AGENT_TYPESCRIPT_STRANDS = resolveRuntimeTemplateShortcut("agent-typescript-strands");
const A2A_PYTHON_STRANDS = resolveRuntimeTemplateShortcut("a2a-python-strands");
const AGUI_PYTHON_STRANDS = resolveRuntimeTemplateShortcut("agui-python-strands");
const AGENT_PYTHON_LANGCHAIN = resolveRuntimeTemplateShortcut("agent-python-langchain");
const BEDROCK_MANAGED_AGENTS = resolveRuntimeTemplateShortcut("environment-python-bma");

function withTemplateProfile(
  input: ScaffoldRuntimeInput,
  profile: NonNullable<ScaffoldRuntimeInput["templateProfile"]>,
): ScaffoldRuntimeInput {
  return { ...input, templateProfile: profile };
}

const originalCwd = process.cwd();
const tempDirectories: string[] = [];

async function inTempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "agentcore-manager-"));
  tempDirectories.push(directory);
  process.chdir(directory);
  // cwd is the realpath (macOS tmpdir lives behind a /var -> /private/var
  // symlink), matching the paths the manager derives from process.cwd().
  return process.cwd();
}

afterEach(async () => {
  process.chdir(originalCwd);
  await Promise.all(
    tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

/** A command the manager ran, with the uv Python settings it set, if any. */
type Command = {
  command: string[];
  cwd: string;
  UV_MANAGED_PYTHON?: string;
  UV_PYTHON_INSTALL_DIR?: string;
};

// A manager whose runner records commands instead of spawning them.
function manager(processEnv?: NodeJS.ProcessEnv): {
  manager: FsProjectManager;
  commands: Command[];
  checkedTools: string[];
} {
  const commands: Command[] = [];
  const checkedTools: string[] = [];
  return {
    manager: new FsProjectManager({
      logger: createSilentLogger(),
      processEnv,
      boxProfileResolver: new FakeBoxProfileResolver(),
      identity: new TestIdentityClient(),
      enableTransactionSearch: async () => {},
      runner: async (command, { cwd, env }) => {
        const managedPython = env?.UV_MANAGED_PYTHON;
        const installDir = env?.UV_PYTHON_INSTALL_DIR;
        commands.push({
          command,
          cwd,
          ...(managedPython && { UV_MANAGED_PYTHON: managedPython }),
          ...(installDir && { UV_PYTHON_INSTALL_DIR: installDir }),
        });
      },
      // CI hosts don't have uv installed.
      checkTool: async (tool) => {
        checkedTools.push(tool);
      },
    }),
    commands,
    checkedTools,
  };
}

async function runCreate(
  subject: FsProjectManager,
  input: CreateProjectInput,
): Promise<{ events: ProjectEvent[]; project: Project }> {
  const iterator = subject.create(input);
  const events: ProjectEvent[] = [];

  while (true) {
    const next = await iterator.next();
    if (next.done) {
      return { events, project: next.value };
    }
    events.push(next.value);
  }
}

async function runAdd(
  subject: FsProjectManager,
  project: Project,
  input: AddResourceInput,
  options?: AddResourceOptions,
): Promise<Project> {
  const iterator = subject.addResource(project, input, options);
  while (true) {
    const next = await iterator.next();
    if (next.done) return next.value;
  }
}

async function projectManifest(projectRoot: string): Promise<string[]> {
  return (await readdir(projectRoot, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(projectRoot, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .sort();
}

describe("FsProjectManager.create", () => {
  test("scaffolds the expected file tree into a fresh directory", async () => {
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON,
    });

    const projectRoot = join(directory, "example");
    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(spec).toMatchObject({ version: 2 });
    // The v2 schema endpoint is unpublished, so scaffolding must not point at it.
    expect(spec).not.toHaveProperty("$schema");
    expect(ProjectSpecSchema.safeParse(spec).success).toBe(true);
    expect(semver.gte(MINIMUM_COMPATIBLE_CDK_VERSION, "1.0.0")).toBe(true);
    expect(await projectManifest(projectRoot)).toMatchSnapshot();
  });

  test("snapshots the Strands project manifest and runtime spec", async () => {
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON_STRANDS,
    });

    const projectRoot = join(directory, "example");
    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect({
      manifest: await projectManifest(projectRoot),
      runtimes: spec.runtimes,
      memories: spec.memories,
    }).toMatchSnapshot();
  });

  test("snapshots the Strands TypeScript project manifest and runtime spec", async () => {
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: AGENT_TYPESCRIPT_STRANDS,
    });

    const projectRoot = join(directory, "example");
    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect({
      manifest: await projectManifest(projectRoot),
      runtimes: spec.runtimes,
      memories: spec.memories,
    }).toMatchSnapshot();
  });

  test("snapshots the Strands A2A project manifest and runtime spec", async () => {
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: A2A_PYTHON_STRANDS,
    });

    const projectRoot = join(directory, "example");
    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect({
      manifest: await projectManifest(projectRoot),
      runtimes: spec.runtimes,
      memories: spec.memories,
    }).toMatchSnapshot();
  });

  test("snapshots the LangChain project manifest and runtime spec", async () => {
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON_LANGCHAIN,
    });

    const projectRoot = join(directory, "example");
    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect({
      manifest: await projectManifest(projectRoot),
      runtimes: spec.runtimes,
      memories: spec.memories,
    }).toMatchSnapshot();
  });

  test("scaffolds the Strands A2A runtime with the A2A protocol", async () => {
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: A2A_PYTHON_STRANDS,
    });

    const spec = await Bun.file(join(directory, "example", "agentcore", "agentcore.json")).json();
    expect(spec.runtimes[0]).toMatchObject({
      name: "a2a_python_strands",
      build: "CodeZip",
      protocol: "A2A",
      entrypoint: "main.py",
    });
    expect(spec.memories).toMatchObject([{ name: "a2a_python_strandsMemory" }]);
  });

  test("builds the AG-UI app with FastAPI's environment-driven OTLP export turned off", async () => {
    // FastAPI >= 0.142 adds its own unsigned OTLP exporters from the OTEL_* env at
    // startup, next to the runtime's SigV4-signing distro: every batch is sent twice
    // and the unsigned copy is rejected with 403.
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: AGUI_PYTHON_STRANDS,
    });

    const agentDir = join(directory, "example", "app", "agui_python_strands");
    const main = await Bun.file(join(agentDir, "main.py")).text();
    expect(main).toContain('telemetry={"auto_configure": False}');
    expect(main).not.toContain("create_strands_app(");
    expect(main).toContain('add_strands_fastapi_endpoint(app, agui_agent, "/invocations")');
    expect(main).toContain('add_ping(app, "/ping")');
    // The telemetry= argument only exists from FastAPI 0.142.
    const pyproject = await Bun.file(join(agentDir, "pyproject.toml")).text();
    expect(pyproject).toContain('"fastapi >= 0.142.0, < 1.0.0"');
  });

  test("renders the Strands memory session reading the deploy-injected memory id", async () => {
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON_STRANDS,
    });

    const session = await Bun.file(
      join(directory, "example", "app", "agent_python_strands", "memory", "session.py"),
    ).text();
    expect(session).toContain('MEMORY_ID = os.getenv("MEMORY_AGENT_PYTHON_STRANDSMEMORY_ID")');
  });

  test.each([
    ["Python Strands", AGENT_PYTHON_STRANDS, "model/load.py"],
    ["TypeScript Strands", AGENT_TYPESCRIPT_STRANDS, "model/apiKey.ts"],
    ["A2A Python Strands", A2A_PYTHON_STRANDS, "model/load.py"],
    ["AG-UI Python Strands", AGUI_PYTHON_STRANDS, "model/load.py"],
  ] as const)(
    "renders the %s credential names for local secrets and deployed provider discovery",
    async (_label, template, modelFile) => {
      const directory = await inTempDirectory();
      await runCreate(manager().manager, {
        name: "example",
        scaffoldRuntimeInput: {
          ...template,
          modelProvider: "Anthropic",
          apiKey: "sk-secret",
        },
        skipInstall: true,
        skipGit: true,
      });

      const credentialName = `${template.runtimeName}AnthropicApiKey`;
      const model = await Bun.file(
        join(directory, "example", "app", template.runtimeName, ...modelFile.split("/")),
      ).text();
      const localSecretName = credentialEnvVarName(credentialName);
      const providerName = credentialProviderNameEnvVarName(credentialName);

      expect(model).toContain(providerName);
      expect(model).toContain(localSecretName);
      expect(model).not.toContain(`${localSecretName}_NAME`);
    },
  );

  test("writes a deploy-ready agentcore.json registering the template agent", async () => {
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON,
    });

    const configDir = join(directory, "example", "agentcore");
    const spec = await Bun.file(join(configDir, "agentcore.json")).json();
    expect(spec.name).toBe("example");
    expect(spec.runtimes).toEqual([
      {
        name: "agent_python_minimal",
        build: "CodeZip",
        entrypoint: "main.py",
        codeLocation: "app/agent_python_minimal",
        runtimeVersion: "PYTHON_3_14",
      },
    ]);
    expect(await Bun.file(join(configDir, "aws-targets.json")).json()).toEqual([]);
  });

  test("scaffolds the container template with a Dockerfile and .dockerignore", async () => {
    const directory = await inTempDirectory();
    const setup = manager();
    await runCreate(setup.manager, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON_STRANDS_CONTAINER,
    });

    const appDir = join(directory, "example", "app", "agent_python_strands_container");
    // dockerignore.template must render to .dockerignore (the fsTree regex fix).
    expect(await Bun.file(join(appDir, ".dockerignore")).exists()).toBe(true);
    expect(await Bun.file(join(appDir, "dockerignore.template")).exists()).toBe(false);
    expect(await Bun.file(join(appDir, "Dockerfile")).exists()).toBe(true);

    const spec = await Bun.file(join(directory, "example", "agentcore", "agentcore.json")).json();
    expect(spec.runtimes[0]).toMatchObject({ build: "Container", dockerfile: "Dockerfile" });
    // The image builds its own venv, so the host venv may use any Python. Only a box template runs
    // the agent in a box, so this template gets no box profile and makes no Box project.
    expect(setup.commands).toContainEqual({ command: ["uv", "sync"], cwd: appDir });
    expect(await Bun.file(join(directory, "example", BOX_PROFILE_FILE)).exists()).toBe(false);
    expect(await Bun.file(join(appDir, "start.sh")).exists()).toBe(false);
    expect(spec.projectType).toBeUndefined();
  });

  test("scaffolds a container image that runs the box dev, build and deploy stage", async () => {
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON_STRANDS_BOX_CONTAINER,
    });

    const appDir = join(directory, "example", "app", "agent_python_strands_box_container");
    // The image runs `box run` directly; it needs no start script.
    expect(await Bun.file(join(appDir, "start.sh")).exists()).toBe(false);
    const dockerfile = await Bun.file(join(appDir, "Dockerfile")).text();
    // The image downloads the release that box-release.env names, staged from the runtime's
    // box.version; dev names its own .box-dev/ with BOX_DIST.
    expect(dockerfile).toContain("ARG BOX_DIST=.box-dist\nCOPY ${BOX_DIST}/box-release.env");
    expect(dockerfile).toContain("sha256sum -c");
    expect(dockerfile).not.toContain("--mount=type=secret");
    // The profile and its policy files are staged into an agent-owned folder, not /opt/box.
    expect(dockerfile).toContain(
      "COPY --chown=bedrock_agentcore:bedrock_agentcore ${BOX_DIST}/ /home/bedrock_agentcore/box-profile/",
    );
    // The entry point is box run on that profile, not a start script.
    expect(dockerfile).toContain(
      'ENTRYPOINT ["/opt/box/box", "run", "/home/bedrock_agentcore/box-profile/profile.toml",',
    );
    expect(dockerfile).not.toContain("start.sh");
    const spec = await Bun.file(join(directory, "example", "agentcore", "agentcore.json")).json();
    expect(spec.runtimes[0].box).toEqual({ version: BOX_RELEASE.version });
    expect(spec.runtimes[0].customDockerBuildArgs).toBeUndefined();
  });

  test("scaffolds the Bedrock Managed Agents environment and runtime defaults", async () => {
    const directory = await inTempDirectory();
    const setup = manager();
    const bmaWithoutTemplateProfile: ScaffoldRuntimeInput = { ...BEDROCK_MANAGED_AGENTS };
    delete bmaWithoutTemplateProfile.templateProfile;
    await runCreate(setup.manager, {
      name: "example",
      scaffoldRuntimeInput: bmaWithoutTemplateProfile,
    });

    const projectRoot = join(directory, "example");
    const appDir = join(projectRoot, "app", "environment_python_bma");
    const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
    expect(spec.runtimes).toEqual([
      {
        name: "environment_python_bma",
        build: "Container",
        bedrockManagedAgents: true,
        entrypoint: "lifecycle/server.py",
        codeLocation: "app/environment_python_bma",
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
    expect(await Bun.file(join(appDir, "lifecycle", "server.py")).exists()).toBe(true);
    expect(await Bun.file(join(appDir, "otel", "collector.yaml")).exists()).toBe(true);
    expect(
      await Bun.file(
        join(appDir, "plugins", "acr-report", "skills", "acr-report", "SKILL.md"),
      ).exists(),
    ).toBe(true);
    expect(await Bun.file(join(appDir, "pyproject.toml")).text()).toContain(
      'name = "environment_python_bma"',
    );
    expect(setup.commands).toEqual([
      {
        command: ["npm", "install", "--loglevel=http"],
        cwd: join(projectRoot, "agentcore", "cdk"),
      },
      { command: ["git", "init"], cwd: projectRoot },
    ]);
    expect(setup.checkedTools).toEqual(["npm", "git"]);
  });

  test("refuses to overwrite an existing project", async () => {
    await inTempDirectory();
    const input: CreateProjectInput = {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON,
    };

    await runCreate(manager().manager, input);
    await expect(runCreate(manager().manager, input)).rejects.toBeInstanceOf(ProjectStateError);
  });

  test("validates a harness Dockerfile before writing the project tree", async () => {
    const directory = await inTempDirectory();
    const dockerfile = join(directory, "MissingDockerfile");

    await expect(
      runCreate(manager().manager, {
        name: "example",
        skipInstall: true,
        skipGit: true,
        scaffoldHarnessInput: {
          name: "example",
          model: { provider: "bedrock", modelId: "global.anthropic.claude-sonnet-4-6" },
          dockerfile,
        },
      }),
    ).rejects.toThrow(`no dockerfile exists at ${dockerfile}`);

    expect(existsSync(join(directory, "example"))).toBe(false);
  });

  test("runs npm install, uv sync, and git init after scaffolding", async () => {
    const directory = await inTempDirectory();
    const { manager: subject, commands } = manager();
    await runCreate(subject, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON,
    });

    const projectRoot = join(directory, "example");
    expect(commands).toEqual([
      {
        command: ["npm", "install", "--loglevel=http"],
        cwd: join(projectRoot, "agentcore", "cdk"),
      },
      // The minimal template is not a box template, so uv may use any Python.
      {
        command: ["uv", "sync"],
        cwd: join(projectRoot, "app", "agent_python_minimal"),
      },
      { command: ["git", "init"], cwd: projectRoot },
    ]);
  });

  test("fails before writing files or running npm when a later dependency is missing", async () => {
    const directory = await inTempDirectory();
    const checkedTools: string[] = [];
    const commands: string[][] = [];
    const subject = new FsProjectManager({
      logger: createSilentLogger(),
      identity: new TestIdentityClient(),
      enableTransactionSearch: async () => {},
      runner: async (command) => {
        commands.push(command);
      },
      checkTool: async (tool) => {
        checkedTools.push(tool);
        if (tool === "uv") throw new Error("uv is missing");
      },
    });

    await expect(
      runCreate(subject, { name: "example", scaffoldRuntimeInput: AGENT_PYTHON }),
    ).rejects.toThrow("uv is missing");

    expect(checkedTools).toEqual(["npm", "uv"]);
    expect(commands).toEqual([]);
    expect(existsSync(join(directory, "example"))).toBe(false);
  });

  test("checks the tools required by the selected create path", async () => {
    await inTempDirectory();

    const python = manager();
    await runCreate(python.manager, {
      name: "python",
      scaffoldRuntimeInput: AGENT_PYTHON,
    });
    // Only a box template makes a Box project, whose dev runs the box on PATH.
    expect(python.checkedTools).toEqual(["npm", "uv", "git", "uv"]);

    const typescript = manager();
    await runCreate(typescript.manager, {
      name: "typescript",
      scaffoldRuntimeInput: AGENT_TYPESCRIPT_STRANDS,
    });
    expect(typescript.checkedTools).toEqual(["npm", "git", "npm"]);

    const harness = manager();
    await runCreate(harness.manager, {
      name: "harness",
      scaffoldHarnessInput: {
        name: "harness",
        model: { provider: "bedrock", modelId: "global.anthropic.claude-sonnet-4-6" },
      },
    });
    expect(harness.checkedTools).toEqual(["npm", "git"]);
  });

  test("syncs a boxed agent's venv on a uv-managed Python in the folder its profile grants", async () => {
    const directory = await inTempDirectory();
    const { manager: subject, commands } = manager();
    // A user's own UV_PYTHON_INSTALL_DIR would put the Python outside the profile's exec grant.
    const userDir = process.env.UV_PYTHON_INSTALL_DIR;
    process.env.UV_PYTHON_INSTALL_DIR = "/opt/pythons";
    try {
      await runCreate(subject, { name: "example", scaffoldRuntimeInput: AGENT_PYTHON_STRANDS_BOX });
    } finally {
      if (userDir === undefined) delete process.env.UV_PYTHON_INSTALL_DIR;
      else process.env.UV_PYTHON_INSTALL_DIR = userDir;
    }

    expect(commands).toContainEqual({
      command: ["uv", "sync"],
      cwd: join(directory, "example", "app", "agent_python_strands_box"),
      UV_MANAGED_PYTHON: "1",
      UV_PYTHON_INSTALL_DIR: join(homedir(), ".local", "share", "uv", "python"),
    });
  });

  test("checks for box only for a CodeZip Box template, whose dev runs the box on PATH", async () => {
    await inTempDirectory();

    const codeZip = manager();
    await runCreate(codeZip.manager, {
      name: "codezip",
      scaffoldRuntimeInput: AGENT_PYTHON_STRANDS_BOX,
    });
    expect(codeZip.checkedTools).toEqual(["npm", "uv", "box", "git", "uv"]);

    // The container image downloads its own box.
    const container = manager();
    await runCreate(container.manager, {
      name: "container",
      scaffoldRuntimeInput: AGENT_PYTHON_STRANDS_BOX_CONTAINER,
    });
    expect(container.checkedTools).not.toContain("box");

    const skipInstall = manager();
    await runCreate(skipInstall.manager, {
      name: "skipped",
      scaffoldRuntimeInput: AGENT_PYTHON_STRANDS_BOX,
      skipInstall: true,
    });
    expect(skipInstall.checkedTools).toEqual(["git"]);
  });

  // box drops the profile's optional .venv deny_write while the folder is missing, and then refuses
  // the profile, as the venv's Python would be under the project's write grant. A container's image
  // builds its own venv, and an agent outside a box has no profile.
  test.each([
    ["a CodeZip box agent", AGENT_PYTHON_STRANDS_BOX, true],
    ["a container box agent", AGENT_PYTHON_STRANDS_BOX_CONTAINER, false],
    ["an agent outside a box", AGENT_PYTHON, false],
  ] as const)("makes an empty .venv for %s: %p", async (_, runtime, made) => {
    const directory = await inTempDirectory();

    await runCreate(manager().manager, {
      name: "demo",
      scaffoldRuntimeInput: runtime,
      skipInstall: true,
    });

    const venv = join(directory, "demo", "app", runtime.runtimeName, ".venv");
    expect(existsSync(venv)).toBe(made);
    if (made) expect(readdirSync(venv)).toEqual([]);
  });

  test("fails before writing files when box is not on PATH, with the install hint", async () => {
    const directory = await inTempDirectory();
    const subject = new FsProjectManager({
      logger: createSilentLogger(),
      identity: new TestIdentityClient(),
      enableTransactionSearch: async () => {},
      runner: async () => {},
      checkTool: async (tool, installHint) => {
        if (tool === "box") throw new MissingToolError(tool, installHint);
      },
    });

    await expect(
      runCreate(subject, { name: "example", scaffoldRuntimeInput: AGENT_PYTHON_STRANDS_BOX }),
    ).rejects.toThrow(`'box' was not found on your PATH. ${BOX_INSTALL_HINT}`);
    expect(existsSync(join(directory, "example"))).toBe(false);
  });

  test("defers template-managed local dependency setup", async () => {
    const directory = await inTempDirectory();
    const { manager: subject, commands, checkedTools } = manager();
    await runCreate(subject, {
      name: "example",
      scaffoldRuntimeInput: withTemplateProfile(AGENT_PYTHON, {
        dependencySetup: "deferred",
      }),
    });

    expect(commands).toEqual([
      {
        command: ["npm", "install", "--loglevel=http"],
        cwd: join(directory, "example", "agentcore", "cdk"),
      },
      { command: ["git", "init"], cwd: join(directory, "example") },
    ]);
    expect(checkedTools).toEqual(["npm", "git"]);
  });

  test("skipInstall skips npm install and uv sync", async () => {
    const directory = await inTempDirectory();
    const { manager: subject, commands, checkedTools } = manager();
    await runCreate(subject, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON,
      skipInstall: true,
    });

    expect(commands).toEqual([{ command: ["git", "init"], cwd: join(directory, "example") }]);
    expect(checkedTools).toEqual(["git"]);
  });

  test.each([
    [
      "Python",
      resolveRuntimeTemplateShortcut("agent-python-strands-container"),
      ["uv", "lock"],
      "agent_python_strands_container",
    ],
  ])(
    "skipInstall still generates the container lockfile for %s",
    async (_label, scaffoldRuntimeInput, lockCommand, runtimeName) => {
      const directory = await inTempDirectory();
      const { manager: subject, commands, checkedTools } = manager();
      await runCreate(subject, {
        name: "example",
        scaffoldRuntimeInput,
        skipInstall: true,
        skipGit: true,
      });

      expect(commands).toEqual([
        { command: lockCommand, cwd: join(directory, "example", "app", runtimeName) },
      ]);
      expect(checkedTools).toEqual([]);
    },
  );

  test("does not generate a container lockfile when dependency setup is deferred", async () => {
    await inTempDirectory();
    const { manager: subject, commands, checkedTools } = manager();
    await runCreate(subject, {
      name: "example",
      scaffoldRuntimeInput: withTemplateProfile(AGENT_PYTHON_STRANDS_CONTAINER, {
        dependencySetup: "deferred",
      }),
      skipInstall: true,
      skipGit: true,
    });

    expect(commands).toEqual([]);
    expect(checkedTools).toEqual([]);
  });

  test("skipGit skips git init", async () => {
    await inTempDirectory();
    const { manager: subject, commands, checkedTools } = manager();
    await runCreate(subject, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON,
      skipGit: true,
    });

    expect(commands.map(({ command }) => command[0])).toEqual(["npm", "uv"]);
    expect(checkedTools).toEqual(["npm", "uv", "uv"]);
  });

  test("yields each step as a project event", async () => {
    await inTempDirectory();
    const { events, project } = await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON,
    });

    expect(events.flatMap((event) => (event.type === "step" ? [event.message] : []))).toEqual([
      "creating project tree",
      "installing CDK dependencies with npm",
      "syncing Python dependencies with uv",
      "initializing git repository",
    ]);
    expect(project.name).toBe("example");
    expect(project.rootPath).toContain("example");
    expect(project.spec.runtimes).toHaveLength(1);
  });

  test("a failed step propagates and leaves the scaffolded files in place", async () => {
    const directory = await inTempDirectory();
    const failing = new FsProjectManager({
      logger: createSilentLogger(),
      identity: new TestIdentityClient(),
      enableTransactionSearch: async () => {},
      runner: async () => {
        throw new Error("npm exploded");
      },
      checkTool: async () => {},
    });

    await expect(
      runCreate(failing, { name: "example", scaffoldRuntimeInput: AGENT_PYTHON }),
    ).rejects.toThrow("npm exploded");
    expect(await Bun.file(join(directory, "example", "agentcore", "agentcore.json")).exists()).toBe(
      true,
    );
  });

  test("refuses to create a project inside an existing project", async () => {
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "root",
      scaffoldRuntimeInput: AGENT_PYTHON,
    });

    process.chdir(join(directory, "root"));
    await expect(
      runCreate(manager().manager, {
        name: "child",
        scaffoldRuntimeInput: AGENT_PYTHON,
      }),
    ).rejects.toBeInstanceOf(ProjectStateError);
  });
});

describe("FsProjectManager.create box profile", () => {
  test.each([
    ["a Box project gets the Box lines", AGENT_PYTHON_STRANDS_BOX, true],
    ["a project with no box matches v1.x", AGENT_PYTHON, false],
  ])("writes .gitignore: %s", async (_label, scaffoldRuntimeInput, boxed) => {
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput,
      skipInstall: true,
      skipGit: true,
    });

    const gitignore = await readFile(join(directory, "example", ".gitignore"), "utf8");
    for (const line of [".box/*/aws/", ".box-dist/", ".box-dev/"]) {
      expect(gitignore.split("\n").includes(line)).toBe(boxed);
    }
  });

  test.each([
    ["after installing", false],
    ["with --skip-install", true],
  ])(
    "writes the box profile into the agent's .box/<name>/local folder %s",
    async (_label, skipInstall) => {
      const directory = await inTempDirectory();
      const { events } = await runCreate(manager().manager, {
        name: "example",
        scaffoldRuntimeInput: AGENT_PYTHON_STRANDS_BOX,
        skipInstall,
        skipGit: true,
        region: "eu-west-1",
      });

      const path = join(directory, "example", BOX_PROFILE_FILE);
      expect(await readFile(path, "utf8")).toBe(
        renderBoxProfile("example", AGENT_PYTHON_STRANDS_BOX, "eu-west-1")!,
      );
      expect(events).toContainEqual({ type: "step", message: `writing box profile ${path}` });
      // Beside it, the policy file it lists, written first.
      const policy = join(dirname(path), "aws-metadata-block.dw");
      expect(await readFile(policy, "utf8")).toBe(renderAwsMetadataPolicy());
      const messages = events.map((event) => (event as { message?: string }).message);
      expect(messages.indexOf(`writing box policy file ${policy}`)).toBeGreaterThanOrEqual(0);
      expect(messages.indexOf(`writing box policy file ${policy}`)).toBeLessThan(
        messages.indexOf(`writing box profile ${path}`),
      );
      expect(events).toContainEqual({
        type: "warning",
        message: defaultLogTargetNotice(AGENT_PYTHON_STRANDS_BOX.runtimeName, BOX_PROFILE_FILE),
      });
    },
  );

  test("warns when a LiteLLM agent's box profile reads a key that nothing set", async () => {
    await inTempDirectory();
    const runtime = resolveRuntimeTemplateShortcut("agent-python-strands-box", {
      modelProvider: "LiteLLM",
      modelId: "openai/gpt-4o",
    });
    const { events } = await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: runtime,
      skipInstall: true,
      skipGit: true,
    });

    expect(events).toContainEqual({ type: "warning", message: boxProfileWarnings(runtime)[0]! });
  });

  test("scaffolds a CodeZip box agent that runs box through start.py, with no start.sh", async () => {
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON_STRANDS_BOX,
      skipInstall: true,
      skipGit: true,
    });

    const appDir = join(directory, "example", "app", "agent_python_strands_box");
    // start.py execs box run and exports the paths the @box/agentcore-codezip pack reads; no start.sh.
    const startPy = await readFile(join(appDir, "start.py"), "utf8");
    expect(startPy).toContain("os.execve");
    expect(startPy).toContain("BOX_PYTHON");
    expect(await Bun.file(join(appDir, "start.sh")).exists()).toBe(false);
    const spec = await Bun.file(join(directory, "example", "agentcore", "agentcore.json")).json();
    expect(spec.runtimes[0].entrypoint).toBe("start.py");
    expect(spec.runtimes[0].box).toEqual({ version: BOX_RELEASE.version });
  });

  test("leaves an existing box profile unchanged", async () => {
    const directory = await inTempDirectory();
    const path = join(directory, "example", BOX_PROFILE_FILE);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, "# mine\n");

    const { events } = await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON_STRANDS_BOX,
      skipInstall: true,
      skipGit: true,
    });

    expect(await readFile(path, "utf8")).toBe("# mine\n");
    expect(events).toContainEqual({
      type: "warning",
      message: `box profile ${path} already exists; left unchanged`,
    });
  });

  test.each([
    ["a template with no box profile", AGENT_TYPESCRIPT_STRANDS],
    ["a Python template without box", AGENT_PYTHON_STRANDS],
    ["an empty project", undefined],
  ])("writes no box profile for %s", async (_label, runtime) => {
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "example",
      ...(runtime && { scaffoldRuntimeInput: runtime }),
      skipInstall: true,
      skipGit: true,
    } as CreateProjectInput);

    expect(existsSync(join(directory, "example", ".box"))).toBe(false);
  });

  test.each([
    ["the CodeZip box template", AGENT_PYTHON_STRANDS_BOX, "agent-python-strands-box"],
    [
      "the container box template",
      AGENT_PYTHON_STRANDS_BOX_CONTAINER,
      "agent-python-strands-box-container",
    ],
  ])("a template with a box profile makes a Box project: %s", async (_label, runtime, template) => {
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: runtime,
      skipInstall: true,
      skipGit: true,
    });

    const spec = JSON.parse(
      await readFile(join(directory, "example", "agentcore", "agentcore.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(spec.projectType).toBe("box");
    expect(spec.agentCoreGateways).toEqual([boxGatewaySpec(runtime.runtimeName, template)]);
  });

  test("a template with no box profile makes no Box project", async () => {
    const directory = await inTempDirectory();
    await runCreate(manager().manager, {
      name: "example",
      scaffoldRuntimeInput: AGENT_TYPESCRIPT_STRANDS,
      skipInstall: true,
      skipGit: true,
    });

    const spec = JSON.parse(
      await readFile(join(directory, "example", "agentcore", "agentcore.json"), "utf8"),
    ) as Record<string, unknown>;
    expect("projectType" in spec).toBe(false);
    expect(spec.agentCoreGateways ?? []).toEqual([]);
  });
});

describe("FsProjectManager.addResource", () => {
  test("applies a runtime template profile and defers its dependency setup", async () => {
    await inTempDirectory();
    const setup = manager();
    const { project } = await runCreate(setup.manager, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON,
      skipInstall: true,
      skipGit: true,
    });
    setup.commands.length = 0;
    setup.checkedTools.length = 0;

    const runtimeName = "profiled_runtime";
    const updated = await runAdd(setup.manager, project, {
      resourceType: "runtime",
      resourceConfig: {
        name: runtimeName,
        additionalPolicies: ["custom-policy.json", "template-policy.json"],
        lifecycleConfiguration: { maxLifetime: 600 },
        tags: { team: "runtime", "agentcore:template": "Override" },
        scaffoldRuntimeInput: {
          ...withTemplateProfile(AGENT_PYTHON_STRANDS_CONTAINER, {
            usesModel: false,
            dependencySetup: "deferred",
            runtime: {
              entrypoint: "lifecycle/server.py",
              dockerfile: "Dockerfile",
              lifecycleConfiguration: {
                idleRuntimeSessionTimeout: 1800,
                maxLifetime: 28800,
              },
              additionalPolicies: ["template-policy.json"],
              tags: { "agentcore:template": "Example" },
            },
          }),
          runtimeName,
        },
      },
    });

    expect(updated.spec.runtimes).toContainEqual(
      expect.objectContaining({
        name: runtimeName,
        build: "Container",
        entrypoint: "lifecycle/server.py",
        dockerfile: "Dockerfile",
        lifecycleConfiguration: {
          idleRuntimeSessionTimeout: 600,
          maxLifetime: 600,
        },
        additionalPolicies: ["template-policy.json", "custom-policy.json"],
        tags: { "agentcore:template": "Override", team: "runtime" },
      }),
    );
    expect(updated.spec.runtimes.find(({ name }) => name === runtimeName)?.modelProvider).toBe(
      undefined,
    );
    expect(setup.commands).toEqual([]);
    expect(setup.checkedTools).toEqual([]);
  });

  test.each([
    ["Python", AGENT_PYTHON, "uv"],
    ["TypeScript", AGENT_TYPESCRIPT_STRANDS, "npm"],
  ] as const)(
    "fails before scaffolding a %s runtime when its installer is missing",
    async (_language, template, tool) => {
      await inTempDirectory();
      const checkedTools: string[] = [];
      const commands: string[][] = [];
      let missingTool: string | undefined;
      const subject = new FsProjectManager({
        logger: createSilentLogger(),
        identity: new TestIdentityClient(),
        enableTransactionSearch: async () => {},
        runner: async (command) => {
          commands.push(command);
        },
        checkTool: async (candidate) => {
          checkedTools.push(candidate);
          if (candidate === missingTool) throw new Error(`${candidate} is missing`);
        },
      });
      const { project } = await runCreate(subject, {
        name: "example",
        scaffoldRuntimeInput: AGENT_PYTHON,
        skipInstall: true,
        skipGit: true,
      });
      const runtimeName = `added_${tool}`;
      const runtimePath = join(project.rootPath, "app", runtimeName);
      const specPath = join(project.rootPath, "agentcore", "agentcore.json");
      const specBefore = await Bun.file(specPath).text();
      missingTool = tool;

      await expect(
        runAdd(subject, project, {
          resourceType: "runtime",
          resourceConfig: {
            name: runtimeName,
            scaffoldRuntimeInput: { ...template, runtimeName },
          },
        }),
      ).rejects.toThrow(`${tool} is missing`);

      expect(checkedTools).toEqual([tool]);
      expect(commands).toEqual([]);
      expect(existsSync(runtimePath)).toBe(false);
      expect(await Bun.file(specPath).text()).toBe(specBefore);
    },
  );

  describe("a harness with a managed API key", () => {
    async function emptyProject() {
      await inTempDirectory();
      const setup = manager();
      const { project } = await runCreate(setup.manager, {
        name: "example",
        skipInstall: true,
        skipGit: true,
      });
      return { subject: setup.manager, project };
    }

    async function collectSteps(iterator: AsyncGenerator<ProjectEvent, Project>) {
      const steps: string[] = [];
      while (true) {
        const next = await iterator.next();
        if (next.done) return { steps, project: next.value };
        if (next.value.type === "step") steps.push(next.value.message);
      }
    }

    test("declares the credential, names it from harness.yaml, and writes the key to .env.local", async () => {
      const { subject, project } = await emptyProject();
      const updated = await runAdd(subject, project, {
        resourceType: "harness",
        resourceConfig: { name: "assistant", model: { provider: "open_ai", modelId: "gpt" } },
        apiKey: "sk-secret",
      });

      expect(updated.spec.credentials).toEqual([
        { authorizerType: "ApiKeyCredentialProvider", name: "assistantOpenAIApiKey" },
      ]);
      const harnessYaml = await readFile(
        join(project.rootPath, "app", "assistant", "harness.yaml"),
        "utf8",
      );
      expect(harnessYaml).toContain("apiKeyCredentialName: assistantOpenAIApiKey");
      expect(harnessYaml).not.toContain("apiKeyArn");
      const envLocal = await readFile(join(project.rootPath, ENV_LOCAL_RELATIVE_PATH), "utf8");
      expect(envLocal).toContain(
        "# API key for the OpenAI model provider (harness assistant)\n" +
          `${credentialEnvVarName("assistantOpenAIApiKey")}='enc:v1:`,
      );
      expect(
        (await readEnvFile(join(project.rootPath, ENV_LOCAL_RELATIVE_PATH)))[
          credentialEnvVarName("assistantOpenAIApiKey")
        ],
      ).toBe("sk-secret");
      expect(envLocal).not.toContain("sk-secret");
    });

    test.each([
      ["gemini", "Gemini"],
      ["lite_llm", "LiteLLM"],
    ] as const)("names a %s key credential with the %s label", async (provider, label) => {
      const { subject, project } = await emptyProject();
      const updated = await runAdd(subject, project, {
        resourceType: "harness",
        resourceConfig: { name: "assistant", model: { provider, modelId: "m" } },
        apiKey: "sk-secret",
      });
      expect(updated.spec.credentials.map(({ name }) => name)).toEqual([`assistant${label}ApiKey`]);
    });

    test("reuses an existing credential and leaves an existing .env.local value alone", async () => {
      const { subject, project } = await emptyProject();
      const credentialName = "assistantOpenAIApiKey";
      const withCredential = await runAdd(subject, project, {
        resourceType: "credential",
        resourceConfig: { authorizerType: "ApiKeyCredentialProvider", name: credentialName },
        envEntries: [{ key: credentialEnvVarName(credentialName), value: "old", comment: "c" }],
      });

      const { steps, project: updated } = await collectSteps(
        subject.addResource(withCredential, {
          resourceType: "harness",
          resourceConfig: { name: "assistant", model: { provider: "open_ai", modelId: "gpt" } },
          apiKey: "new",
        }),
      );

      expect(updated.spec.credentials).toEqual([
        { authorizerType: "ApiKeyCredentialProvider", name: credentialName },
      ]);
      expect(steps).toContain(
        `'${credentialEnvVarName(credentialName)}' already exists in ${ENV_LOCAL_RELATIVE_PATH}; left unchanged`,
      );
      const envLocal = await readFile(join(project.rootPath, ENV_LOCAL_RELATIVE_PATH), "utf8");
      expect(
        (await readEnvFile(join(project.rootPath, ENV_LOCAL_RELATIVE_PATH)))[
          credentialEnvVarName(credentialName)
        ],
      ).toBe("old");
      expect(envLocal).not.toContain("new");
    });

    test("refuses an API key for bedrock and alongside an apiKeyArn, writing nothing", async () => {
      const { subject, project } = await emptyProject();
      await expect(
        runAdd(subject, project, {
          resourceType: "harness",
          resourceConfig: { name: "assistant", model: { provider: "bedrock", modelId: "m" } },
          apiKey: "sk-secret",
        }),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        runAdd(subject, project, {
          resourceType: "harness",
          resourceConfig: {
            name: "assistant",
            model: { provider: "open_ai", modelId: "gpt", apiKeyArn: "arn:aws:key" },
          },
          apiKey: "sk-secret",
        }),
      ).rejects.toBeInstanceOf(InputValidationError);
      expect(existsSync(join(project.rootPath, "app", "assistant"))).toBe(false);
      const spec = ProjectSpecSchema.parse(
        JSON.parse(await readFile(join(project.rootPath, "agentcore", "agentcore.json"), "utf8")),
      );
      expect(spec.credentials).toEqual([]);
      expect(spec.harnesses).toEqual([]);
    });

    test("refuses a model naming a credential the project does not declare", async () => {
      const { subject, project } = await emptyProject();
      await expect(
        runAdd(subject, project, {
          resourceType: "harness",
          resourceConfig: {
            name: "assistant",
            model: { provider: "open_ai", modelId: "gpt", apiKeyCredentialName: "missing" },
          },
        }),
      ).rejects.toThrow(
        new ResourceNotFoundError("no credential named 'missing' exists in this project"),
      );
      expect(existsSync(join(project.rootPath, "app", "assistant"))).toBe(false);
    });

    test("create threads harnessApiKey through to the scaffolded harness", async () => {
      await inTempDirectory();
      const { manager: subject } = manager();
      const { project } = await runCreate(subject, {
        name: "example",
        skipInstall: true,
        skipGit: true,
        scaffoldHarnessInput: {
          name: "example",
          model: {
            provider: "gemini",
            modelId: "gemini-pro",
            apiKeyCredentialName: "exampleGeminiApiKey",
          },
        },
        harnessApiKey: "sk-gemini",
      });
      expect(project.spec.credentials).toEqual([
        { authorizerType: "ApiKeyCredentialProvider", name: "exampleGeminiApiKey" },
      ]);
      const envLocal = await readFile(join(project.rootPath, ENV_LOCAL_RELATIVE_PATH), "utf8");
      expect(envLocal).not.toContain("sk-gemini");
      expect(
        (await readEnvFile(join(project.rootPath, ENV_LOCAL_RELATIVE_PATH)))[
          credentialEnvVarName("exampleGeminiApiKey")
        ],
      ).toBe("sk-gemini");
    });
  });

  // Model-provider templates are gated in the aws-cn partition: none of the
  // template model providers are reachable there, so the add must fail before
  // any scaffolding. Provider-free templates and commercial-only targets pass.
  describe("China (aws-cn) deployment targets", () => {
    const MCP_PYTHON_FASTMCP = resolveRuntimeTemplateShortcut("mcp-python-fastmcp");

    const EFS_ACCESS_POINT_MOUNT: FilesystemConfiguration = {
      efsAccessPoint: {
        accessPointArn:
          "arn:aws:elasticfilesystem:cn-north-1:111122223333:access-point/fsap-0123456789abcdef0",
        mountPath: "/mnt/efs",
      },
    };
    const S3_FILES_ACCESS_POINT_MOUNT: FilesystemConfiguration = {
      s3FilesAccessPoint: {
        accessPointArn:
          "arn:aws:s3files:cn-north-1:111122223333:file-system/fs-0123456789abcdef0/access-point/fsap-0123456789abcdef0",
        mountPath: "/mnt/s3files",
      },
    };
    // Both the add and deploy China guards cover EFS and S3 Files access-point mounts.
    const PUBLIC_ACCESS_POINT_MOUNTS: [string, FilesystemConfiguration][] = [
      ["EFS", EFS_ACCESS_POINT_MOUNT],
      ["S3 Files", S3_FILES_ACCESS_POINT_MOUNT],
    ];

    async function projectWithTarget(
      region: string,
      missingToolAfterCreate?: string,
      scaffoldRuntimeInput: ScaffoldRuntimeInput = AGENT_PYTHON,
    ) {
      const checkedTools: string[] = [];
      const deployCalls: { project: Project; input: DeployBackendInput }[] = [];
      let missingTool: string | undefined;
      const backend: ProjectBackend = {
        async *build() {},
        async *deploy(project, input) {
          deployCalls.push({ project, input });
          yield { type: "step", message: "Deployment started" };
          return { outputs: {} };
        },
        async resolveDeployedResources() {
          return [];
        },
        async resolveProjectResources() {
          return [];
        },
      };
      const subject = new FsProjectManager({
        logger: createSilentLogger(),
        identity: new TestIdentityClient(),
        enableTransactionSearch: async () => {},
        backends: { CDK: backend },
        boxProfileResolver: new FakeBoxProfileResolver(),
        runner: async () => {},
        checkTool: async (candidate: string) => {
          checkedTools.push(candidate);
          if (candidate === missingTool) throw new Error(`${candidate} is missing`);
        },
      });
      const { project } = await runCreate(subject, {
        name: "example",
        scaffoldRuntimeInput,
        skipInstall: true,
        skipGit: true,
      });
      await writeFile(
        join(project.rootPath, "agentcore", "aws-targets.json"),
        JSON.stringify([{ name: "primary", account: "111122223333", region }]),
      );
      missingTool = missingToolAfterCreate;
      checkedTools.length = 0;
      return { subject, project, checkedTools, deployCalls };
    }

    test.each(PUBLIC_ACCESS_POINT_MOUNTS)(
      "rejects a public %s access-point mount before scaffolding",
      async (_label, mount) => {
        await inTempDirectory();
        const { subject, project, checkedTools } = await projectWithTarget(
          "cn-north-1",
          undefined,
          MCP_PYTHON_FASTMCP,
        );

        await expect(
          runAdd(subject, project, {
            resourceType: "runtime",
            resourceConfig: {
              name: "cn_public_mount",
              networkMode: "PUBLIC",
              platformVersion: "V2",
              filesystemConfigurations: [mount],
              scaffoldRuntimeInput: { ...MCP_PYTHON_FASTMCP, runtimeName: "cn_public_mount" },
            },
          }),
        ).rejects.toThrow(
          new RegionUnsupportedFeatureError(PUBLIC_BYO_ACCESS_POINT_MOUNTS_CN_MESSAGE),
        );

        expect(checkedTools).toEqual([]);
      },
    );

    test("lets a VPC-mode EFS access-point mount past the China gate at add", async () => {
      await inTempDirectory();
      const { subject, project } = await projectWithTarget("cn-north-1", "uv", MCP_PYTHON_FASTMCP);

      // The China guard blocks only PUBLIC access-point mounts; a VPC mount gets past it to the
      // dependency checks, which stop on the injected missing tool rather than the region gate.
      await expect(
        runAdd(subject, project, {
          resourceType: "runtime",
          resourceConfig: {
            name: "cn_vpc_mount",
            networkMode: "VPC",
            networkConfig: { subnets: ["subnet-12345678"], securityGroups: ["sg-12345678"] },
            filesystemConfigurations: [EFS_ACCESS_POINT_MOUNT],
            scaffoldRuntimeInput: { ...MCP_PYTHON_FASTMCP, runtimeName: "cn_vpc_mount" },
          },
        }),
      ).rejects.toThrow("uv is missing");
    });

    test("rejects a model-provider template before scaffolding", async () => {
      await inTempDirectory();
      const { subject, project, checkedTools } = await projectWithTarget("cn-north-1");
      const runtimePath = join(project.rootPath, "app", "cn_blocked");

      // strands takes --model-provider, so the message says to keep the template.
      await expect(
        runAdd(subject, project, {
          resourceType: "runtime",
          resourceConfig: {
            name: "cn_blocked",
            scaffoldRuntimeInput: { ...AGENT_PYTHON_STRANDS, runtimeName: "cn_blocked" },
          },
        }),
      ).rejects.toThrow(
        new RegionUnsupportedFeatureError(modelProviderOverridableCnMessage("Bedrock", "Python")),
      );

      expect(checkedTools).toEqual([]);
      expect(existsSync(runtimePath)).toBe(false);
    });

    test("rejects a Bedrock-only template with the pick-another-template message", async () => {
      await inTempDirectory();
      const { subject, project, checkedTools } = await projectWithTarget("cn-north-1");

      await expect(
        runAdd(subject, project, {
          resourceType: "runtime",
          resourceConfig: {
            name: "cn_langchain",
            scaffoldRuntimeInput: { ...AGENT_PYTHON_LANGCHAIN, runtimeName: "cn_langchain" },
          },
        }),
      ).rejects.toThrow(new RegionUnsupportedFeatureError(MODEL_PROVIDER_RUNTIMES_CN_MESSAGE));

      expect(checkedTools).toEqual([]);
      expect(existsSync(join(project.rootPath, "app", "cn_langchain"))).toBe(false);
    });

    test("rejects a Bedrock Managed Agents template before scaffolding", async () => {
      await inTempDirectory();
      const { subject, project, checkedTools } = await projectWithTarget("cn-north-1");
      const runtimePath = join(project.rootPath, "app", "cn_bma");

      await expect(
        runAdd(subject, project, {
          resourceType: "runtime",
          resourceConfig: {
            name: "cn_bma",
            scaffoldRuntimeInput: {
              ...BEDROCK_MANAGED_AGENTS,
              runtimeName: "cn_bma",
            },
          },
        }),
      ).rejects.toThrow(new RegionUnsupportedFeatureError(BMA_CN_MESSAGE));

      expect(checkedTools).toEqual([]);
      expect(existsSync(runtimePath)).toBe(false);
    });

    test("lets a provider-free template past the partition gate", async () => {
      await inTempDirectory();
      const { subject, project } = await projectWithTarget("cn-north-1", "uv");

      // The gate does not fire; the add proceeds to dependency checks.
      await expect(
        runAdd(subject, project, {
          resourceType: "runtime",
          resourceConfig: {
            name: "cn_allowed",
            scaffoldRuntimeInput: { ...MCP_PYTHON_FASTMCP, runtimeName: "cn_allowed" },
          },
        }),
      ).rejects.toThrow("uv is missing");
    });

    test("lets the minimal skeleton past the partition gate despite its nominal provider", async () => {
      await inTempDirectory();
      const { subject, project } = await projectWithTarget("cn-north-1", "uv");

      // agent-python-minimal carries modelProvider Bedrock in its shortcut but
      // renders no model code (framework "none") — it is the BYO vehicle in CN.
      await expect(
        runAdd(subject, project, {
          resourceType: "runtime",
          resourceConfig: {
            name: "cn_minimal",
            scaffoldRuntimeInput: { ...AGENT_PYTHON, runtimeName: "cn_minimal" },
          },
        }),
      ).rejects.toThrow("uv is missing");
    });

    test("requires an explicit model id for LiteLLM", async () => {
      await inTempDirectory();
      const { subject, project, checkedTools } = await projectWithTarget("cn-north-1");
      const runtimePath = join(project.rootPath, "app", "cn_litellm");

      await expect(
        runAdd(subject, project, {
          resourceType: "runtime",
          resourceConfig: {
            name: "cn_litellm",
            scaffoldRuntimeInput: {
              ...AGENT_PYTHON_STRANDS,
              runtimeName: "cn_litellm",
              modelProvider: "LiteLLM",
            },
          },
        }),
      ).rejects.toThrow(new RegionUnsupportedFeatureError(LITELLM_MODEL_ID_REQUIRED_CN_MESSAGE));

      expect(checkedTools).toEqual([]);
      expect(existsSync(runtimePath)).toBe(false);
    });

    test("rejects a LiteLLM model id routing to Bedrock on a China target", async () => {
      await inTempDirectory();
      const { subject, project, checkedTools } = await projectWithTarget("cn-north-1");

      await expect(
        runAdd(subject, project, {
          resourceType: "runtime",
          resourceConfig: {
            name: "cn_litellm",
            scaffoldRuntimeInput: {
              ...AGENT_PYTHON_STRANDS,
              runtimeName: "cn_litellm",
              modelProvider: "LiteLLM",
              modelId: "bedrock/us.anthropic.claude-sonnet-4-5-20250514-v1:0",
            },
          },
        }),
      ).rejects.toThrow(new RegionUnsupportedFeatureError(LITELLM_BEDROCK_MODEL_ID_CN_MESSAGE));

      expect(checkedTools).toEqual([]);
    });

    test("lets LiteLLM with an explicit model id past the partition gate", async () => {
      await inTempDirectory();
      const { subject, project } = await projectWithTarget("cn-north-1", "uv");

      await expect(
        runAdd(subject, project, {
          resourceType: "runtime",
          resourceConfig: {
            name: "cn_litellm_ok",
            scaffoldRuntimeInput: {
              ...AGENT_PYTHON_STRANDS,
              runtimeName: "cn_litellm_ok",
              modelProvider: "LiteLLM",
              modelId: "openai/my-cn-reachable-model",
            },
          },
        }),
      ).rejects.toThrow("uv is missing");
    });

    test("refuses OpenAI like the other unreachable providers", async () => {
      await inTempDirectory();
      const { subject, project, checkedTools } = await projectWithTarget("cn-north-1");

      await expect(
        runAdd(subject, project, {
          resourceType: "runtime",
          resourceConfig: {
            name: "cn_openai",
            scaffoldRuntimeInput: {
              ...AGENT_PYTHON_STRANDS,
              runtimeName: "cn_openai",
              modelProvider: "OpenAI",
              apiKey: "sk-test",
            },
          },
        }),
      ).rejects.toThrow(
        new RegionUnsupportedFeatureError(modelProviderOverridableCnMessage("OpenAI", "Python")),
      );

      expect(checkedTools).toEqual([]);
    });

    test("lets OpenAICompatible past the partition gate", async () => {
      await inTempDirectory();
      const { subject, project } = await projectWithTarget("cn-north-1", "uv");

      await expect(
        runAdd(subject, project, {
          resourceType: "runtime",
          resourceConfig: {
            name: "cn_openai_ok",
            scaffoldRuntimeInput: {
              ...AGENT_PYTHON_STRANDS,
              runtimeName: "cn_openai_ok",
              modelProvider: "OpenAICompatible",
              modelId: "deepseek-chat",
              apiKey: "sk-test",
              apiBase: "https://api.deepseek.com/v1",
            },
          },
        }),
      ).rejects.toThrow("uv is missing");
    });

    async function editSpec(
      project: Project,
      edit: (spec: {
        runtimes: {
          name: string;
          modelProvider?: string;
          modelId?: string;
          bedrockManagedAgents?: boolean;
          tags?: Record<string, string>;
          additionalPolicies?: string[];
          networkMode?: string;
          networkConfig?: unknown;
          platformVersion?: string;
          filesystemConfigurations?: unknown[];
        }[];
        harnesses: unknown[];
        memories?: unknown[];
        agentCoreGateways?: unknown[];
        targetOverrides?: unknown;
      }) => void,
    ) {
      const specPath = join(project.rootPath, "agentcore", "agentcore.json");
      const spec = JSON.parse(await readFile(specPath, "utf8"));
      edit(spec);
      await writeFile(specPath, JSON.stringify(spec, null, 2));
    }

    async function deployOutcome(subject: FsProjectManager, project: Project) {
      // Re-resolve so the deploy sees the spec as edited on disk.
      const fresh = (await subject.resolve({ filePath: project.rootPath }))!;
      const steps: string[] = [];
      try {
        const generator = subject.deploy(fresh, {
          target: "primary",
          region: "us-east-1",
          confirmTeardown: async () => false,
        });
        for await (const event of generator) {
          if (event.type === "step") steps.push(event.message);
        }
        return { steps, error: undefined };
      } catch (error) {
        return { steps, error };
      }
    }

    test.each(PUBLIC_ACCESS_POINT_MOUNTS)(
      "deploy to a China target rejects a public %s access-point mount",
      async (_label, mount) => {
        await inTempDirectory();
        const { subject, project, deployCalls } = await projectWithTarget(
          "cn-north-1",
          undefined,
          MCP_PYTHON_FASTMCP,
        );
        await editSpec(project, (spec) => {
          spec.runtimes[0]!.networkMode = "PUBLIC";
          spec.runtimes[0]!.platformVersion = "V2";
          spec.runtimes[0]!.filesystemConfigurations = [mount];
        });

        const { error } = await deployOutcome(subject, project);
        expect(error).toBeInstanceOf(RegionUnsupportedFeatureError);
        expect(String(error)).toContain("runtime 'mcp_python_fastmcp'");
        expect(String(error)).toContain(PUBLIC_BYO_ACCESS_POINT_MOUNTS_CN_MESSAGE);
        expect(deployCalls).toEqual([]);
      },
    );

    test("deploy to a China target allows a VPC-mode EFS access-point mount", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget(
        "cn-north-1",
        undefined,
        MCP_PYTHON_FASTMCP,
      );
      await editSpec(project, (spec) => {
        spec.runtimes[0]!.networkMode = "VPC";
        spec.runtimes[0]!.networkConfig = {
          subnets: ["subnet-12345678"],
          securityGroups: ["sg-12345678"],
        };
        spec.runtimes[0]!.filesystemConfigurations = [EFS_ACCESS_POINT_MOUNT];
      });

      const { error } = await deployOutcome(subject, project);
      expect(error).toBeUndefined();
      expect(deployCalls).toHaveLength(1);
    });

    test("deploy to a China target judges the mounts by the target's overrides", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget(
        "cn-north-1",
        undefined,
        MCP_PYTHON_FASTMCP,
      );
      await editSpec(project, (spec) => {
        spec.runtimes[0]!.networkMode = "PUBLIC";
        spec.runtimes[0]!.platformVersion = "V2";
        spec.runtimes[0]!.filesystemConfigurations = [EFS_ACCESS_POINT_MOUNT];
        spec.targetOverrides = {
          primary: {
            runtimes: {
              mcp_python_fastmcp: {
                networkMode: "VPC",
                networkConfig: { subnets: ["subnet-12345678"], securityGroups: ["sg-12345678"] },
              },
            },
          },
        };
      });

      const { error } = await deployOutcome(subject, project);
      expect(error).toBeUndefined();
      expect(deployCalls).toHaveLength(1);
      // The backend synthesizes from agentcore.json, so it gets the base spec and its overrides.
      expect(deployCalls[0]!.project.spec.runtimes[0]!.networkMode).toBe("PUBLIC");
    });

    test("deploy to a China target hard-fails on a persisted commercial model provider", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget("cn-north-1");
      await editSpec(project, (spec) => {
        spec.runtimes[0]!.modelProvider = "Bedrock";
      });

      const { error } = await deployOutcome(subject, project);
      expect(error).toBeInstanceOf(RegionUnsupportedFeatureError);
      expect(String(error)).toContain("Cannot deploy to China region cn-north-1");
      expect(String(error)).toContain("'agent_python_minimal'");
      expect(deployCalls).toEqual([]);
    });

    test("deploy of a project that is not a Box project needs no platformVersion", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget("us-west-2");

      const { error } = await deployOutcome(subject, project);
      expect(error).toBeUndefined();
      expect(deployCalls).toHaveLength(1);
    });

    describe("runtimes on Runtime V2 in a region without it", () => {
      // partition.test.ts covers which regions have no Runtime V2; one is enough here.
      test.each(["us-west-1"])(
        "deploy of a Box project to %s fails before anything is written",
        async (region) => {
          await inTempDirectory();
          const { subject, project, deployCalls } = await projectWithTarget(
            region,
            undefined,
            AGENT_PYTHON_STRANDS_BOX,
          );
          const specPath = join(project.rootPath, "agentcore", "agentcore.json");
          const before = await readFile(specPath, "utf8");

          const { error } = await deployOutcome(subject, project);
          expect(error).toBeInstanceOf(RegionUnsupportedFeatureError);
          expect(String(error)).toContain(
            `Cannot deploy runtime 'agent_python_strands_box' of project 'example' to target ` +
              `'primary' in ${region}: Box runs on AgentCore Runtime V2 ("platformVersion": "V2"), ` +
              `which is not available in ${region}. Change the region of ` +
              "target 'primary' in agentcore/aws-targets.json, or deploy with --target to a target " +
              "in another region, then retry.",
          );
          expect(await readFile(specPath, "utf8")).toBe(before);
          expect(deployCalls).toEqual([]);
        },
      );

      // Deploying a project with no runtime is how the CLI removes its stack, so a Box project that was
      // deployed to such a region with an earlier build can still be torn down.
      test("deploy of a Box project with no runtime to us-west-1 is not refused", async () => {
        await inTempDirectory();
        const { subject, project } = await projectWithTarget(
          "us-west-1",
          undefined,
          AGENT_PYTHON_STRANDS_BOX,
        );
        const specPath = join(project.rootPath, "agentcore", "agentcore.json");
        const spec = JSON.parse(await readFile(specPath, "utf8"));
        await writeFile(
          specPath,
          JSON.stringify({ ...spec, runtimes: [], agentCoreGateways: [], memories: [] }, null, 2),
        );

        const { error } = await deployOutcome(subject, project);
        expect(error).not.toBeInstanceOf(RegionUnsupportedFeatureError);
      });

      test("deploy of a Box project with no target to us-west-1 fails before STS or aws-targets.json", async () => {
        await inTempDirectory();
        const { project } = await projectWithTarget(
          "us-east-1",
          undefined,
          AGENT_PYTHON_STRANDS_BOX,
        );
        const targetsPath = join(project.rootPath, "agentcore", "aws-targets.json");
        await rm(targetsPath);
        const accounts: string[] = [];
        const subject = new FsProjectManager({
          logger: createSilentLogger(),
          identity: new TestIdentityClient(),
          enableTransactionSearch: async () => {},
          boxProfileResolver: new FakeBoxProfileResolver(),
          runner: async () => {},
          checkTool: async () => {},
          resolveAccount: async (region) => {
            accounts.push(region);
            return "111122223333";
          },
        });
        const fresh = (await subject.resolve({ filePath: project.rootPath }))!;

        const deploying = (async () => {
          for await (const _ of subject.deploy(fresh, {
            target: "default",
            region: "us-west-1",
            confirmTeardown: async () => false,
          }));
        })();

        await expect(deploying).rejects.toThrow(
          new RegionUnsupportedFeatureError(
            "Cannot deploy runtime 'agent_python_strands_box' of project 'example' to target " +
              "'default' in us-west-1: Box runs on AgentCore Runtime V2 (\"platformVersion\": " +
              '"V2"), which is not available in us-west-1. Deploy with --region set ' +
              "to a region that has it, or add a target in another region to " +
              "agentcore/aws-targets.json, then retry.",
          ),
        );
        expect(accounts).toEqual([]);
        expect(existsSync(targetsPath)).toBe(false);
      });

      test("deploy of a project that is not a Box project to us-west-1 is not refused", async () => {
        await inTempDirectory();
        const { subject, project, deployCalls } = await projectWithTarget("us-west-1");

        const { error } = await deployOutcome(subject, project);
        expect(error).toBeUndefined();
        expect(deployCalls).toHaveLength(1);
      });

      // Outside a Box project too: CloudFormation could not create a V2 runtime there either.
      test("refuses a runtime that asks for V2 in a project that is not a Box project, by name", async () => {
        await inTempDirectory();
        const { subject, project, deployCalls } = await projectWithTarget("us-west-1");
        const specPath = join(project.rootPath, "agentcore", "agentcore.json");
        const spec = JSON.parse(await readFile(specPath, "utf8"));
        spec.runtimes[0].platformVersion = "V2";
        await writeFile(specPath, JSON.stringify(spec, null, 2));

        const { error } = await deployOutcome(subject, project);
        expect(error).toBeInstanceOf(RegionUnsupportedFeatureError);
        expect(String(error)).toContain(
          `Cannot deploy runtime '${spec.runtimes[0].name}' of project 'example' to target ` +
            "'primary' in us-west-1: it asks for AgentCore Runtime V2",
        );
        expect(deployCalls).toEqual([]);
      });

      test("names --target, not a new target, when aws-targets.json has targets", async () => {
        await inTempDirectory();
        const { subject, project } = await projectWithTarget(
          "us-west-2",
          undefined,
          AGENT_PYTHON_STRANDS_BOX,
        );
        const fresh = (await subject.resolve({ filePath: project.rootPath }))!;

        const deploying = (async () => {
          for await (const _ of subject.deploy(fresh, {
            target: "default",
            region: "us-west-1",
            confirmTeardown: async () => false,
          }));
        })();

        await expect(deploying).rejects.toThrow(
          "Deploy with --region set to a region that has it, or with --target set to a target in " +
            "another region, then retry.",
        );
      });
    });

    test("deploy to a China target hard-fails a Bedrock Managed Agents runtime", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget(
        "cn-north-1",
        undefined,
        BEDROCK_MANAGED_AGENTS,
      );

      const { error } = await deployOutcome(subject, project);
      expect(error).toBeInstanceOf(RegionUnsupportedFeatureError);
      expect(String(error)).toContain("runtime 'environment_python_bma'");
      expect(String(error)).toContain(BMA_CN_MESSAGE);
      expect(deployCalls).toEqual([]);
    });

    test("deploy to a China target recognizes the explicit BMA field", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget("cn-north-1");
      await editSpec(project, (spec) => {
        spec.runtimes[0]!.bedrockManagedAgents = true;
      });

      const { error } = await deployOutcome(subject, project);
      expect(error).toBeInstanceOf(RegionUnsupportedFeatureError);
      expect(String(error)).toContain(BMA_CN_MESSAGE);
      expect(deployCalls).toEqual([]);
    });

    test("deploy to a China target ignores BMA template markers without the explicit field", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget("cn-north-1");
      await editSpec(project, (spec) => {
        spec.runtimes[0]!.tags = { "agentcore:template": "BedrockManagedAgents" };
        spec.runtimes[0]!.additionalPolicies = ["bma-acr-policy.json"];
      });

      const { error } = await deployOutcome(subject, project);
      expect(error).toBeUndefined();
      expect(deployCalls).toHaveLength(1);
    });

    test("deploy to a China target proceeds past the gate for LiteLLM", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget("cn-north-1");
      await editSpec(project, (spec) => {
        spec.runtimes[0]!.modelProvider = "LiteLLM";
      });

      const { error } = await deployOutcome(subject, project);
      expect(error).toBeUndefined();
      expect(deployCalls).toHaveLength(1);
    });

    test("deploy to a China target hard-fails a LiteLLM runtime routing to Bedrock", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget("cn-north-1");
      await editSpec(project, (spec) => {
        spec.runtimes[0]!.modelProvider = "LiteLLM";
        spec.runtimes[0]!.modelId = "bedrock/us.anthropic.claude-sonnet-4-5-20250514-v1:0";
      });

      const { error } = await deployOutcome(subject, project);
      expect(error).toBeInstanceOf(RegionUnsupportedFeatureError);
      expect(String(error)).toContain("LiteLLM → bedrock/");
      expect(deployCalls).toEqual([]);
    });

    test("deploy to a China target passes a LiteLLM runtime with a non-Bedrock model id", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget("cn-north-1");
      await editSpec(project, (spec) => {
        spec.runtimes[0]!.modelProvider = "LiteLLM";
        spec.runtimes[0]!.modelId = "deepseek/deepseek-chat";
      });

      const { steps, error } = await deployOutcome(subject, project);
      expect(error).toBeUndefined();
      expect(steps.join("\n")).not.toContain("cannot verify the model provider");
      expect(deployCalls).toHaveLength(1);
    });

    test("deploy to a China target hard-fails an OpenAI runtime", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget("cn-north-1");
      await editSpec(project, (spec) => {
        spec.runtimes[0]!.modelProvider = "OpenAI";
      });

      const { error } = await deployOutcome(subject, project);
      expect(error).toBeInstanceOf(RegionUnsupportedFeatureError);
      expect(String(error)).toContain("(OpenAI)");
      expect(String(error)).toContain("--model-provider openai_compatible --api-base");
      expect(deployCalls).toEqual([]);
    });

    test("deploy to a China target passes an OpenAICompatible runtime", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget("cn-north-1");
      await editSpec(project, (spec) => {
        spec.runtimes[0]!.modelProvider = "OpenAICompatible";
      });

      const { error } = await deployOutcome(subject, project);
      expect(error).toBeUndefined();
      expect(deployCalls).toHaveLength(1);
    });

    test("deploy to a China target notes a LiteLLM runtime without a persisted model id", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget("cn-north-1");
      await editSpec(project, (spec) => {
        spec.runtimes[0]!.modelProvider = "LiteLLM";
      });

      const { steps, error } = await deployOutcome(subject, project);
      expect(error).toBeUndefined();
      expect(steps.join("\n")).toContain("cannot verify the model provider");
      expect(deployCalls).toHaveLength(1);
    });

    test("deploy to a China target notes unclassifiable runtimes and proceeds", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget("cn-north-1");

      const { steps, error } = await deployOutcome(subject, project);
      expect(steps.join("\n")).toContain(
        "cannot verify the model provider of 'agent_python_minimal'",
      );
      expect(error).toBeUndefined();
      expect(deployCalls).toHaveLength(1);
    });

    test("deploy to a China target rejects harness projects", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget("cn-north-1");
      await editSpec(project, (spec) => {
        spec.harnesses = [{ name: "example_harness", path: "harness/example" }];
      });

      const { error } = await deployOutcome(subject, project);
      expect(error).toBeInstanceOf(RegionUnsupportedFeatureError);
      expect(String(error)).toContain("Harness projects are not available in China regions");
      expect(deployCalls).toEqual([]);
    });

    test("deploy to a commercial target skips the China gate entirely", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget("us-west-2");
      await editSpec(project, (spec) => {
        spec.runtimes[0]!.modelProvider = "Bedrock";
      });

      const { steps, error } = await deployOutcome(subject, project);
      expect(error).toBeUndefined();
      expect(steps.join("\n")).not.toContain("cannot verify");
      expect(deployCalls).toHaveLength(1);
    });

    test("strips the default memory from a China runtime scaffold", async () => {
      await inTempDirectory();
      const { subject, project } = await projectWithTarget("cn-north-1", "uv");

      const steps: string[] = [];
      const iterator = subject.addResource(project, {
        resourceType: "runtime",
        resourceConfig: {
          name: "cn_mem",
          scaffoldRuntimeInput: {
            ...AGENT_PYTHON_STRANDS,
            runtimeName: "cn_mem",
            modelProvider: "LiteLLM",
            modelId: "deepseek/deepseek-chat",
          },
        },
      });
      const error = await (async () => {
        try {
          for (;;) {
            const next = await iterator.next();
            if (next.done) return undefined;
            if (next.value.type === "step") steps.push(next.value.message);
          }
        } catch (e) {
          return e;
        }
      })();

      // The memory is stripped with a note before the scaffold proceeds to
      // dependency checks (which fail in this environment).
      expect(steps.join("\n")).toContain(MEMORY_STRIPPED_CN_MESSAGE);
      expect(String(error)).toContain("uv is missing");
    });

    // Before the first deploy a project has no target; the CLI's resolved
    // region stands in, so `add` behaves the same as it will once deployed.
    async function projectWithoutTarget(scaffoldRuntimeInput: ScaffoldRuntimeInput = AGENT_PYTHON) {
      const created = await projectWithTarget("us-east-1", "uv", scaffoldRuntimeInput);
      await rm(join(created.project.rootPath, "agentcore", "aws-targets.json"));
      return created;
    }

    async function collectSteps(iterator: AsyncGenerator<ProjectEvent, Project>) {
      const steps: string[] = [];
      try {
        for (;;) {
          const next = await iterator.next();
          if (next.done) return { steps, error: undefined };
          if (next.value.type === "step") steps.push(next.value.message);
        }
      } catch (error) {
        return { steps, error };
      }
    }

    const LITELLM_RUNTIME = {
      resourceType: "runtime" as const,
      resourceConfig: {
        name: "cn_mem",
        scaffoldRuntimeInput: {
          ...AGENT_PYTHON_STRANDS,
          runtimeName: "cn_mem",
          modelProvider: "LiteLLM" as const,
          modelId: "deepseek/deepseek-chat",
        },
      },
    };

    test("with no target yet, a China resolved region drops the default memory", async () => {
      await inTempDirectory();
      const { subject, project } = await projectWithoutTarget();

      const { steps, error } = await collectSteps(
        subject.addResource(project, LITELLM_RUNTIME, { region: "cn-north-1" }),
      );

      expect(steps.join("\n")).toContain(MEMORY_STRIPPED_CN_MESSAGE);
      expect(String(error)).toContain("uv is missing");
    });

    test("with no target yet, a China resolved region refuses a blocked model provider", async () => {
      await inTempDirectory();
      const { subject, project } = await projectWithoutTarget();

      await expect(
        runAdd(
          subject,
          project,
          {
            resourceType: "runtime",
            resourceConfig: {
              name: "cn_claude",
              scaffoldRuntimeInput: {
                ...AGENT_PYTHON_STRANDS,
                runtimeName: "cn_claude",
                modelProvider: "Anthropic",
              },
            },
          },
          { region: "cn-north-1" },
        ),
      ).rejects.toThrow(RegionUnsupportedFeatureError);
    });

    test("with no target yet, a commercial resolved region keeps the default memory", async () => {
      await inTempDirectory();
      const { subject, project } = await projectWithoutTarget();

      const { steps, error } = await collectSteps(
        subject.addResource(project, LITELLM_RUNTIME, { region: "us-west-2" }),
      );

      expect(steps.join("\n")).not.toContain(MEMORY_STRIPPED_CN_MESSAGE);
      expect(String(error)).toContain("uv is missing");
    });

    test("a defined commercial target wins over a China resolved region", async () => {
      await inTempDirectory();
      const { subject, project } = await projectWithTarget("us-east-1", "uv");

      const { steps, error } = await collectSteps(
        subject.addResource(project, LITELLM_RUNTIME, { region: "cn-north-1" }),
      );

      expect(steps.join("\n")).not.toContain(MEMORY_STRIPPED_CN_MESSAGE);
      expect(String(error)).toContain("uv is missing");
    });

    test("rejects adding a memory on a China target", async () => {
      await inTempDirectory();
      const { subject, project } = await projectWithTarget("cn-north-1");

      await expect(
        runAdd(subject, project, {
          resourceType: "memory",
          resourceConfig: getDefaultMemorySpec("cn_mem"),
        }),
      ).rejects.toThrow(new RegionUnsupportedFeatureError(cnUnsupportedResourceMessage("memory")));
    });

    test("rejects a connector Gateway Target on a China target; a Runtime-backed one is fine", async () => {
      await inTempDirectory();
      const { subject, project } = await projectWithTarget("cn-north-1");
      await runAdd(subject, project, {
        resourceType: "gateway",
        resourceConfig: {
          name: "gw",
          targets: [],
          authorizerType: "AWS_IAM",
          protocolType: "None",
          enableSemanticSearch: false,
          exceptionLevel: "NONE",
        },
      });

      const connectors: [
        "web-search" | "bedrock-knowledge-bases",
        { name: string; parameterValues: Record<string, unknown> }[],
      ][] = [
        ["web-search", [{ name: "WebSearch", parameterValues: { maxResults: 10 } }]],
        [
          "bedrock-knowledge-bases",
          [{ name: "Retrieve", parameterValues: { knowledgeBaseId: "ABCDEFGHIJ" } }],
        ],
      ];
      for (const [connectorId, configurations] of connectors) {
        await expect(
          runAdd(subject, project, {
            resourceType: "gateway-target",
            gatewayName: "gw",
            resourceConfig: {
              name: connectorId,
              targetType: "connector",
              connectorId,
              configurations,
            },
          }),
        ).rejects.toThrow(new RegionUnsupportedFeatureError(cnConnectorTargetMessage(connectorId)));
      }
      expect(cnConnectorTargetMessage("bedrock-knowledge-bases")).toContain(
        "Amazon Bedrock Knowledge Bases are not available in China",
      );
      expect(cnConnectorTargetMessage("web-search")).not.toContain("Knowledge Bases");

      const added = await runAdd(subject, project, {
        resourceType: "gateway-target",
        gatewayName: "gw",
        resourceConfig: {
          name: "rt",
          targetType: "httpRuntime",
          httpRuntime: { runtime: "agent_python_minimal" },
        },
      });
      const gateway = added.spec.agentCoreGateways.find(({ name }) => name === "gw");
      expect(gateway!.targets.map((target) => target.name)).toEqual(["rt"]);
    });

    test("deploy to a China target hard-fails a Gateway with a connector Target", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget("cn-north-1");
      await editSpec(project, (spec) => {
        spec.agentCoreGateways = [
          ...(spec.agentCoreGateways ?? []),
          {
            name: "gw",
            authorizerType: "AWS_IAM",
            targets: [
              {
                name: "web",
                targetType: "connector",
                connectorId: "web-search",
                configurations: [{ name: "WebSearch", parameterValues: { maxResults: 10 } }],
              },
            ],
          },
        ];
      });

      const { error } = await deployOutcome(subject, project);
      expect(error).toBeInstanceOf(RegionUnsupportedFeatureError);
      expect(String(error)).toContain("gateway 'gw' target 'web' is a connector");
      expect(String(error)).toContain(cnConnectorTargetMessage("web-search"));
      expect(deployCalls).toEqual([]);
    });

    test("deploy to a China target rejects unsupported spec collections", async () => {
      await inTempDirectory();
      const { subject, project, deployCalls } = await projectWithTarget("cn-north-1");
      await editSpec(project, (spec) => {
        spec.memories = [getDefaultMemorySpec("cn_mem")];
      });

      const { error } = await deployOutcome(subject, project);
      expect(error).toBeInstanceOf(RegionUnsupportedFeatureError);
      expect(String(error)).toContain("'memories'");
      expect(String(error)).toContain("not available in China regions");
      expect(deployCalls).toEqual([]);
    });

    test("lets a model-provider template through for commercial-only targets", async () => {
      await inTempDirectory();
      const { subject, project } = await projectWithTarget("us-west-2", "uv");

      await expect(
        runAdd(subject, project, {
          resourceType: "runtime",
          resourceConfig: {
            name: "commercial",
            scaffoldRuntimeInput: { ...AGENT_PYTHON_STRANDS, runtimeName: "commercial" },
          },
        }),
      ).rejects.toThrow("uv is missing");
    });
  });
});

describe("chinaModelProviderRestriction", () => {
  test("names the blocked provider and keeps the template when it takes an override", () => {
    const message = chinaModelProviderRestriction(AGENT_PYTHON_STRANDS);
    expect(message).toBe(modelProviderOverridableCnMessage("Bedrock", "Python"));
    expect(message).toStartWith("Amazon Bedrock is not accessible from China regions");
    expect(message).toContain("neither are Anthropic, OpenAI, Gemini");
    expect(message).toContain("To use this template, point it at a model reachable from China");
    expect(message).toContain("--model-provider litellm --model-id");
    expect(message).toContain("--model-provider openai_compatible --api-base");
    expect(message).not.toContain("open_ai --api-base");

    const anthropic = chinaModelProviderRestriction({
      ...AGENT_PYTHON_STRANDS,
      modelProvider: "Anthropic",
    });
    expect(anthropic).toStartWith("Anthropic is not accessible from China regions");
    expect(anthropic).toContain("neither are Amazon Bedrock, OpenAI, Gemini");

    // OpenAI is blocked outright: the client calls api.openai.com, which is unreachable there.
    const openai = chinaModelProviderRestriction({
      ...AGENT_PYTHON_STRANDS,
      modelProvider: "OpenAI",
    });
    expect(openai).toStartWith("OpenAI is not accessible from China regions");
    expect(openai).toContain("neither are Amazon Bedrock, Anthropic, Gemini");
  });

  test("offers only the OpenAI-compatible route for TypeScript templates", () => {
    const message = chinaModelProviderRestriction(AGENT_TYPESCRIPT_STRANDS);
    expect(message).toBe(modelProviderOverridableCnMessage("Bedrock", "TypeScript"));
    expect(message).not.toContain("litellm");
    expect(message).toContain("--model-provider openai_compatible --api-base");
  });

  test("tells Bedrock-only templates to pick another template", () => {
    expect(chinaModelProviderRestriction(AGENT_PYTHON_LANGCHAIN)).toBe(
      MODEL_PROVIDER_RUNTIMES_CN_MESSAGE,
    );
    expect(MODEL_PROVIDER_RUNTIMES_CN_MESSAGE).toContain("takes no --model-provider override");
    // A scaffold without template metadata (e.g. a Bedrock Agent import) gets the same generic text.
    expect(
      chinaModelProviderRestriction({ ...AGENT_PYTHON_STRANDS, templateProfile: undefined }),
    ).toBe(MODEL_PROVIDER_RUNTIMES_CN_MESSAGE);
  });

  test("lets provider-free, LiteLLM-with-id and OpenAICompatible scaffolds through", () => {
    expect(chinaModelProviderRestriction(AGENT_PYTHON)).toBeUndefined();
    expect(
      chinaModelProviderRestriction({
        ...AGENT_PYTHON_STRANDS,
        modelProvider: "LiteLLM",
        modelId: "deepseek/deepseek-chat",
      }),
    ).toBeUndefined();
    expect(
      chinaModelProviderRestriction({
        ...AGENT_TYPESCRIPT_STRANDS,
        modelProvider: "OpenAICompatible",
        modelId: "deepseek-chat",
      }),
    ).toBeUndefined();
  });
});

describe("FsProjectManager.build", () => {
  /** A home whose box cache holds the pinned release: the scaffolded runtime starts in a box. */
  async function boxHome(): Promise<NodeJS.ProcessEnv> {
    const home = await mkdtemp(join(tmpdir(), "agentcore-box-home-"));
    tempDirectories.push(home);
    await seedBoxCache(home);
    return { HOME: home };
  }

  // build() requires the CDK app's node_modules; create() with skipInstall
  // never produces them, so tests stub in the library at the pin create() vends.
  async function scaffolded(
    subject: FsProjectManager,
    directory: string,
    withDependencies = true,
  ): Promise<Project> {
    const { project } = await runCreate(subject, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON_STRANDS_BOX,
      skipInstall: true,
      skipGit: true,
    });
    if (withDependencies) {
      const cdkDirectory = join(directory, "example", "agentcore", "cdk");
      const library = join(cdkDirectory, "node_modules", "@aws", "agentcore-cdk");
      const { dependencies } = JSON.parse(
        await readFile(join(cdkDirectory, "package.json"), "utf8"),
      );
      await mkdir(library, { recursive: true });
      await writeFile(
        join(library, "package.json"),
        JSON.stringify({ version: dependencies["@aws/agentcore-cdk"] }),
      );
    }
    return project;
  }

  async function drain(generator: AsyncGenerator<ProjectEvent, void>): Promise<ProjectEvent[]> {
    const events: ProjectEvent[] = [];
    for await (const event of generator) events.push(event);
    return events;
  }

  test("compiles and synthesizes via the generated cdk script", async () => {
    const directory = await inTempDirectory();
    const { manager: subject, commands } = manager(await boxHome());
    const project = await scaffolded(subject, directory);
    commands.length = 0; // discard create()'s commands

    const events = await drain(subject.build(project));

    expect(commands).toEqual([
      {
        command: [
          "npm",
          "run",
          "cdk",
          "--",
          "synth",
          "--quiet",
          "--output",
          join(directory, "example", "agentcore", "cdk", "cdk.out"),
        ],
        cwd: join(directory, "example", "agentcore", "cdk"),
      },
    ]);
    // Build adds the Bedrock target, and grants it to the Box gateway's role, since the gateway signs
    // the agent's model calls with that role. The Memory calls take no target: they go to Memory
    // directly, signed with the execution role. With OTEL on, build grants the execution role X-Ray
    // for the default traces target of the Runtime profile.
    expect(events).toEqual([
      {
        type: "step",
        message:
          "adding target 'bedrock' to gateway 'agent-python-strands-box-box-egress' in agentcore.json, for the boxed agent's model calls",
      },
      {
        type: "step",
        message:
          "adding 'agentcore/box-bedrock-policy.json' to gateway 'agent-python-strands-box-box-egress' additionalPolicies in agentcore.json, so its role can call the Bedrock model",
      },
      {
        type: "step",
        message:
          "adding agentcore/box-telemetry-policy-agent_python_strands_box.json to additionalPolicies of 'agent_python_strands_box', so its box can send telemetry to CloudWatch",
      },
      { type: "step", message: "writing agentcore/box-bedrock-policy.json" },
      {
        type: "step",
        message: "writing agentcore/box-telemetry-policy-agent_python_strands_box.json",
      },
      { type: "step", message: "synthesizing CloudFormation templates" },
    ]);
    // The zip carries box and the Runtime profile in the code folder's .box-dist.
    const dist = join(directory, "example", "app", "agent_python_strands_box", ".box-dist");
    expect(existsSync(join(dist, "box"))).toBe(true);
    // .box/<agent>/aws has only the rendered Runtime profile, for people to read: box is staged once.
    const aws = join(directory, "example", ".box", "agent_python_strands_box", "aws");
    expect(await readFile(join(aws, "profile.toml"), "utf8")).toBe(
      await readFile(join(dist, "profile.toml"), "utf8"),
    );
    expect(existsSync(join(aws, "box"))).toBe(false);
    expect(existsSync(join(aws, "resources", "shared"))).toBe(false);
  });

  // An existing Box project has no platformVersion, the common case; a V1 one is a hand edit.
  // The project schema holds the rule, so every command stops when it reads agentcore.json, before
  // build, deploy, or any other step writes a file.
  test.each([
    ["no platformVersion", undefined, "has no platformVersion"],
    ['"platformVersion": "V1"', "V1", 'has "platformVersion": "V1"'],
  ])("a Box runtime with %s stops the project from loading", async (_label, version, actual) => {
    const directory = await inTempDirectory();
    const { manager: subject } = manager(await boxHome());
    const project = await scaffolded(subject, directory);
    const specPath = join(project.rootPath, "agentcore", "agentcore.json");
    const spec = JSON.parse(await readFile(specPath, "utf8"));
    spec.runtimes[0].platformVersion = version;
    await writeFile(specPath, JSON.stringify(spec, null, 2));

    await expect(subject.resolve({ filePath: project.rootPath })).rejects.toThrow(
      `${actual}, but every runtime of a Box project runs on AgentCore Runtime V2.`,
    );
  });

  test("downloads box from the public box release when it is not cached", async () => {
    const directory = await inTempDirectory();
    const home = await mkdtemp(join(tmpdir(), "agentcore-box-home-"));
    tempDirectories.push(home);
    const { manager: subject, commands } = manager({ HOME: home });
    const project = await scaffolded(subject, directory);
    commands.length = 0;

    // The test runner downloads nothing, so build stops before synth and names the URL.
    await expect(drain(subject.build(project))).rejects.toThrow(
      /downloaded from https:\/\/github\.com\/strands-agents\/box\//,
    );
    expect(commands.map(({ command }) => command[0])).toEqual(["curl"]);
  });

  test("installs the CDK dependencies when node_modules is missing", async () => {
    const directory = await inTempDirectory();
    const { manager: subject, commands } = manager(await boxHome());
    const project = await scaffolded(subject, directory, false);
    commands.length = 0;
    const cdkDirectory = join(directory, "example", "agentcore", "cdk");

    const events = await drain(subject.build(project));

    expect(events).toContainEqual({
      type: "step",
      message: "installing CDK dependencies (node_modules missing)",
    });
    expect(commands.map(({ command, cwd }) => [command.slice(0, 2), cwd])).toEqual([
      [["npm", "install"], cdkDirectory],
      [["npm", "run"], cdkDirectory],
    ]);
  });

  test("fails actionably when node_modules is missing and dependency management is off", async () => {
    const directory = await inTempDirectory();
    const { manager: subject, commands } = manager();
    const project = await scaffolded(subject, directory, false);
    commands.length = 0;

    await expect(
      drain(subject.build(project, { disableDependencyManagement: true })),
    ).rejects.toThrow(/Run 'npm install'/);
    expect(commands).toEqual([]);
  });

  test("refuses a project managed by a backend it cannot build", async () => {
    const directory = await inTempDirectory();
    const { manager: subject, commands } = manager();
    const project = await scaffolded(subject, directory);
    commands.length = 0;

    // CDK is the only backend today; the cast stands in for a future one.
    const foreign = {
      ...project,
      spec: { ...project.spec, managedBy: "Terraform" as Project["spec"]["managedBy"] },
    };
    await expect(drain(subject.build(foreign))).rejects.toThrow(/unsupported backend: Terraform/);
    expect(commands).toEqual([]);
  });

  test("sends a boxed agent's default Memory calls to Memory directly, not through the Box gateway", async () => {
    const directory = await inTempDirectory();
    const { manager: subject } = manager(await boxHome());
    const project = await scaffolded(subject, directory);

    const events = await drain(subject.build(project));

    const root = join(directory, "example");
    const spec = JSON.parse(await readFile(join(root, "agentcore", "agentcore.json"), "utf8"));
    const boxGatewayName = boxGatewaySpec(AGENT_PYTHON_STRANDS_BOX.runtimeName, "strands-box").name;
    const box = spec.agentCoreGateways.find(
      ({ name }: { name: string }) => name === boxGatewayName,
    );
    // The gateway gets no Memory target, and its role no Memory policy.
    expect(box.targets.map(({ name }: { name: string }) => name)).toEqual(["bedrock"]);
    expect(box.additionalPolicies).toEqual(["agentcore/box-bedrock-policy.json"]);
    expect(existsSync(join(root, "agentcore", "box-memory-policy.json"))).toBe(false);
    expect(events).not.toContainEqual({
      type: "step",
      message: "writing agentcore/box-memory-policy.json",
    });
    // The Runtime profile sends the Memory calls to Memory, signed with the execution role.
    const profile = parse(
      await readFile(
        join(root, "app", "agent_python_strands_box", ".box-dist", "profile.toml"),
        "utf8",
      ),
    ) as { egress: Record<string, unknown> };
    // Build writes both for the region it builds for, which the environment of the test sets.
    const region = box.targets[0].outboundAuth.region as string;
    expect(profile.egress.agentcore).toEqual({
      destinations: [`bedrock-agentcore.${region}.amazonaws.com`],
      secret: { ref: "aws://" },
    });

    // A second build, of the project as it now reads, changes nothing in agentcore.json.
    const reread = await subject.resolve({ filePath: root });
    const again = await drain(subject.build(reread!));
    expect(again).toEqual([{ type: "step", message: "synthesizing CloudFormation templates" }]);
  });

  test("propagates a synthesis failure", async () => {
    const directory = await inTempDirectory();
    const { manager: subject } = manager();
    const project = await scaffolded(subject, directory);
    const failing = new FsProjectManager({
      logger: createSilentLogger(),
      identity: new TestIdentityClient(),
      enableTransactionSearch: async () => {},
      runner: async () => {
        throw new Error("cdk synth exploded");
      },
      checkTool: async () => {},
      processEnv: await boxHome(),
      boxProfileResolver: new FakeBoxProfileResolver(),
    });

    await expect(drain(failing.build(project))).rejects.toThrow("cdk synth exploded");
  });
});

describe("FsProjectManager.deploy", () => {
  type DeployCall = { project: Project; input: DeployBackendInput };

  const STS_ACCOUNT = "999900001111";

  function deployManager(options?: { account?: string | Error }) {
    const calls: DeployCall[] = [];
    const accountCalls: string[] = [];
    const backend: ProjectBackend = {
      async *build() {},
      async *deploy(project, input) {
        calls.push({ project, input });
        yield { type: "step" as const, message: "Deployment started" };
        return { outputs: { RuntimeArn: "arn:runtime" } };
      },
      async resolveDeployedResources() {
        return [];
      },
      async resolveProjectResources() {
        return [];
      },
    };
    return {
      calls,
      accountCalls,
      manager: new FsProjectManager({
        logger: createSilentLogger(),
        identity: new TestIdentityClient(),
        enableTransactionSearch: async () => {},
        backends: { CDK: backend },
        resolveAccount: async (region) => {
          accountCalls.push(region);
          const outcome = options?.account ?? STS_ACCOUNT;
          if (outcome instanceof Error) throw outcome;
          return outcome;
        },
      }),
    };
  }

  async function projectWithTargets(rootPath: string, targets?: unknown): Promise<Project> {
    await mkdir(join(rootPath, "agentcore"), { recursive: true });
    if (targets !== undefined) {
      await writeFile(
        join(rootPath, "agentcore", "aws-targets.json"),
        typeof targets === "string" ? targets : JSON.stringify(targets),
      );
    }
    return {
      name: "example",
      rootPath,
      spec: {
        ...ProjectSpecSchema.parse({ name: "example", version: 2 }),
      },
    };
  }

  async function deploy(
    manager: FsProjectManager,
    project: Project,
    target: string,
    options: { region?: string } = {},
  ): Promise<{ events: ProjectEvent[]; result: DeployResult }> {
    const generator = manager.deploy(project, {
      target,
      region: options.region ?? "us-east-1",
      confirmTeardown: async () => false,
    });
    const events: ProjectEvent[] = [];
    while (true) {
      const next = await generator.next();
      if (next.done) return { events, result: next.value };
      events.push(next.value as ProjectEvent);
    }
  }

  const targets: AwsDeploymentTarget[] = [
    {
      name: "staging",
      account: "111122223333",
      region: "us-east-1",
    },
    {
      name: "prod",
      account: "444455556666",
      region: "eu-west-1",
    },
  ];

  test("resolves one target and returns the backend result", async () => {
    const root = await inTempDirectory();
    const subject = deployManager();
    const project = await projectWithTargets(root, targets);

    const deployed = await deploy(subject.manager, project, "prod");

    expect(subject.calls).toHaveLength(1);
    expect(subject.calls[0]?.project).toBe(project);
    expect(subject.calls[0]?.input.target).toEqual(targets[1]);
    expect(deployed.events).toEqual([{ type: "step", message: "Deployment started" }]);
    expect(deployed.result).toEqual({
      outputs: { RuntimeArn: "arn:runtime" },
    });
  });

  test("reports the resolved target with the number of targets, counting a created default", async () => {
    const root = await inTempDirectory();
    const subject = deployManager();
    const reported: [string, number][] = [];
    const project = await projectWithTargets(root, targets);
    const generator = (target: string) =>
      subject.manager.deploy(project, {
        target,
        region: "us-east-1",
        confirmTeardown: async () => false,
        onTargetResolved: (resolved, count) => reported.push([resolved.name, count]),
      });

    for await (const _ of generator("prod"));
    for await (const _ of generator("default"));

    expect(reported).toEqual([
      ["prod", 2],
      ["default", 3],
    ]);
  });

  test("stops on an override that makes the target's spec invalid, before the backend", async () => {
    const root = await inTempDirectory();
    const subject = deployManager();
    const project = await projectWithTargets(root, targets);
    project.spec = ProjectSpecSchema.parse({
      name: "example",
      version: 2,
      runtimes: [
        {
          name: "agent",
          build: "CodeZip",
          entrypoint: "main.py",
          codeLocation: "app/agent",
          runtimeVersion: "PYTHON_3_13",
        },
      ],
      targetOverrides: { prod: { runtimes: { agent: { networkMode: "VPC" } } } },
    });

    const error = await deploy(subject.manager, project, "prod").catch((caught) => caught);

    expect(error).toBeInstanceOf(TargetOverrideValidationError);
    expect(String(error)).toContain('Target "prod"');
    expect(String(error)).toContain("networkConfig is required when networkMode is VPC");
    expect(subject.calls).toEqual([]);
  });

  test("warns about overrides of targets that are gone or never existed, and still deploys", async () => {
    const root = await inTempDirectory();
    const subject = deployManager();
    const project = await projectWithTargets(root, targets);
    project.spec = ProjectSpecSchema.parse({
      name: "example",
      version: 2,
      // Something to deploy: a teardown does not warn about the overrides prod lost.
      memories: [{ name: "agentMemory", eventExpiryDuration: 30, strategies: [] }],
      targetOverrides: { old: { tags: { env: "old" } }, prdo: { tags: { env: "prod" } } },
    });
    await mkdir(join(root, "agentcore", ".cli"), { recursive: true });
    await writeFile(
      join(root, "agentcore", ".cli", "deployed-state.json"),
      JSON.stringify({
        targets: {
          old: { stackArn: "arn:old" },
          prod: { stackArn: "arn:prod", targetOverrideRuntimes: ["agent"] },
        },
      }),
    );

    const { events } = await deploy(subject.manager, project, "prod");

    expect(events.filter((event) => event.type === "warning")).toEqual([
      {
        type: "warning",
        message: expect.stringContaining(
          'target "old", which is no longer in aws-targets.json, but its stack is still deployed',
        ),
      },
      {
        type: "warning",
        message: expect.stringContaining('target "prdo", which aws-targets.json does not define'),
      },
      {
        type: "warning",
        message: expect.stringContaining(
          'Target "prod" was last deployed with overrides for runtime "agent", and now has none',
        ),
      },
    ]);
    expect(subject.calls).toHaveLength(1);
  });

  test("does not warn a teardown deploy about the runtime overrides its target lost", async () => {
    const root = await inTempDirectory();
    const subject = deployManager();
    const project = await projectWithTargets(root, targets);
    project.spec = ProjectSpecSchema.parse({ name: "example", version: 2 });
    await mkdir(join(root, "agentcore", ".cli"), { recursive: true });
    await writeFile(
      join(root, "agentcore", ".cli", "deployed-state.json"),
      JSON.stringify({
        targets: { prod: { stackArn: "arn:prod", targetOverrideRuntimes: ["agent"] } },
      }),
    );

    const { events } = await deploy(subject.manager, project, "prod");

    expect(events.filter((event) => event.type === "warning")).toEqual([]);
    expect(subject.calls).toHaveLength(1);
  });

  test("does not call a removed target's stack deployed when its first deploy failed", async () => {
    const root = await inTempDirectory();
    const subject = deployManager();
    const project = await projectWithTargets(root, targets);
    project.spec = ProjectSpecSchema.parse({
      name: "example",
      version: 2,
      targetOverrides: { old: { tags: { env: "old" } } },
    });
    await mkdir(join(root, "agentcore", ".cli"), { recursive: true });
    // What a first deploy that stopped after provisioning credentials leaves: no stack.
    await writeFile(
      join(root, "agentcore", ".cli", "deployed-state.json"),
      JSON.stringify({ targets: { old: { resources: { credentials: {} } } } }),
    );

    const { events } = await deploy(subject.manager, project, "prod");

    const warnings = events.flatMap((event) => (event.type === "warning" ? [event.message] : []));
    expect(warnings).toEqual([
      expect.stringContaining('target "old", which aws-targets.json does not'),
    ]);
    expect(warnings.join("\n")).not.toContain("still deployed");
  });

  test("refuses a target a migration hasn't finished, for every caller (CLI, TUI, harness dev)", async () => {
    const root = await inTempDirectory();
    const subject = deployManager();
    const project = await projectWithTargets(root, targets);
    await writeMigrationState(root, {
      version: 2,
      startedAt: "2026-10-13T00:00:00.000Z",
      files: { status: "installed", backup: "agentcore/.cli/migrate-backup", changes: [] },
      refactored: ["staging"],
      targets: [
        {
          name: "prod",
          account: "444455556666",
          region: "eu-west-1",
          stackName: "AgentCore-example-prod",
          status: "refactoring",
          refactorId: "rf-1",
        },
      ],
    });

    await expect(deploy(subject.manager, project, "prod")).rejects.toThrow(
      "Target 'prod' (AWS account 444455556666, eu-west-1) hasn't been migrated yet",
    );
    expect(subject.calls).toEqual([]);
    expect(subject.accountCalls).toEqual([]);
    // The migrated target deploys as usual.
    await deploy(subject.manager, project, "staging");
    expect(subject.calls.map((call) => call.input.target.name)).toEqual(["staging"]);
  });

  test("rejects an unknown target before invoking the backend", async () => {
    const root = await inTempDirectory();
    const subject = deployManager();
    const project = await projectWithTargets(root, targets);

    await expect(deploy(subject.manager, project, "prd")).rejects.toThrow(
      /no deployment target named 'prd'.*staging, prod/s,
    );
    expect(subject.calls).toEqual([]);
  });

  test.each([
    ["a missing file", undefined],
    ["an empty list", []],
  ])(
    "rejects %s before invoking the backend when a named target is requested",
    async (_label, configured) => {
      const root = await inTempDirectory();
      const subject = deployManager();
      const project = await projectWithTargets(root, configured);

      await expect(deploy(subject.manager, project, "staging")).rejects.toThrow(
        /No deployment targets are configured/,
      );
      expect(subject.calls).toEqual([]);
      expect(subject.accountCalls).toEqual([]);
    },
  );

  test.each([
    ["malformed JSON", "{ not-json"],
    ["an invalid target", [{ name: "default", account: "not-an-account", region: "us-east-1" }]],
    [
      "duplicate targets",
      [
        {
          name: "default",
          account: "111122223333",
          region: "us-east-1",
        },
        {
          name: "default",
          account: "444455556666",
          region: "eu-west-1",
        },
      ],
    ],
  ])("rejects %s before invoking the backend", async (_label, configured) => {
    const root = await inTempDirectory();
    const subject = deployManager();
    const project = await projectWithTargets(root, configured);

    await expect(deploy(subject.manager, project, "default")).rejects.toBeInstanceOf(
      DeserializationError,
    );
    expect(subject.calls).toEqual([]);
  });

  const targetsFile = (root: string) => join(root, "agentcore", "aws-targets.json");
  const SYNTHESIZED: AwsDeploymentTarget = {
    name: "default",
    account: STS_ACCOUNT,
    region: "us-east-2",
  };
  const CREATED_MESSAGE =
    `created default deployment target: account ${STS_ACCOUNT}, ` +
    `region us-east-2 (${join("agentcore", "aws-targets.json")})`;

  test.each([
    ["a missing file", undefined],
    ["an empty list", []],
  ])("synthesizes the default target from %s", async (_label, configured) => {
    const root = await inTempDirectory();
    const subject = deployManager();
    const project = await projectWithTargets(root, configured);

    const deployed = await deploy(subject.manager, project, "default", { region: "us-east-2" });

    expect(subject.accountCalls).toEqual(["us-east-2"]);
    expect(subject.calls).toHaveLength(1);
    expect(subject.calls[0]?.input.target).toEqual(SYNTHESIZED);
    expect(deployed.events).toEqual([
      { type: "step", message: CREATED_MESSAGE },
      { type: "step", message: "Deployment started" },
    ]);
    expect(await Bun.file(targetsFile(root)).json()).toEqual([SYNTHESIZED]);
  });

  test("appends the default target and preserves other entries byte for byte", async () => {
    const root = await inTempDirectory();
    const subject = deployManager();
    // Non-canonical key order plus a key the schema does not know about, so a
    // rewrite through the schema (which would reorder and strip) is caught.
    const existing =
      `[\n` +
      `  {\n` +
      `    "region": "eu-west-1",\n` +
      `    "name": "prod",\n` +
      `    "account": "444455556666",\n` +
      `    "note": "hand-tuned"\n` +
      `  }\n` +
      `]`;
    const project = await projectWithTargets(root, existing);

    await deploy(subject.manager, project, "default", { region: "us-east-2" });

    expect(subject.calls[0]?.input.target).toEqual(SYNTHESIZED);
    expect(await Bun.file(targetsFile(root)).text()).toBe(
      `[\n` +
        `  {\n` +
        `    "region": "eu-west-1",\n` +
        `    "name": "prod",\n` +
        `    "account": "444455556666",\n` +
        `    "note": "hand-tuned"\n` +
        `  },\n` +
        `  {\n` +
        `    "name": "default",\n` +
        `    "account": "${STS_ACCOUNT}",\n` +
        `    "region": "us-east-2"\n` +
        `  }\n` +
        `]`,
    );
  });

  test("never synthesizes a named target", async () => {
    const root = await inTempDirectory();
    const subject = deployManager();
    const project = await projectWithTargets(root, targets);

    await expect(deploy(subject.manager, project, "gamma")).rejects.toThrow(
      /no deployment target named 'gamma'.*staging, prod/s,
    );
    expect(subject.calls).toEqual([]);
    expect(subject.accountCalls).toEqual([]);
    expect(await Bun.file(targetsFile(root)).json()).toEqual(targets);
  });

  test("reports an actionable error when the account cannot be resolved", async () => {
    const root = await inTempDirectory();
    const subject = deployManager({
      account: new Error("The security token included in the request is expired"),
    });
    const project = await projectWithTargets(root, undefined);

    await expect(
      deploy(subject.manager, project, "default", { region: "us-east-2" }),
    ).rejects.toThrow(
      /the AWS account could not be resolved in region 'us-east-2': The security token included in the request is expired[\s\S]*Check that 'us-east-2' is a region enabled[\s\S]*aws login/,
    );
    expect(subject.calls).toEqual([]);
    expect(await Bun.file(targetsFile(root)).exists()).toBe(false);
  });

  test("leaves an existing default target alone", async () => {
    const root = await inTempDirectory();
    const subject = deployManager();
    const configured: AwsDeploymentTarget[] = [
      { name: "default", account: "111122223333", region: "us-west-2" },
    ];
    const contents = JSON.stringify(configured, null, 2);
    const project = await projectWithTargets(root, contents);

    // The requested region differs from the entry's; the entry must win.
    const deployed = await deploy(subject.manager, project, "default", { region: "us-east-2" });

    expect(subject.accountCalls).toEqual([]);
    expect(subject.calls[0]?.input.target).toEqual(configured[0]!);
    expect(deployed.events).toEqual([{ type: "step", message: "Deployment started" }]);
    expect(await Bun.file(targetsFile(root)).text()).toBe(contents);
  });
});

describe("FsProjectManager.resolve", () => {
  async function legacyProject(
    dependency: unknown,
    version: unknown,
  ): Promise<{ root: string; configPath: string; manifestPath: string }> {
    const root = await inTempDirectory();
    const configPath = join(root, "agentcore", "agentcore.json");
    const manifestPath = join(root, "agentcore", "cdk", "package.json");
    await mkdir(join(root, "agentcore", "cdk"), { recursive: true });
    await writeFile(
      configPath,
      JSON.stringify({ name: "example", version, $schema: "https://example.com/v0-schema" }),
    );
    await writeFile(
      manifestPath,
      JSON.stringify({ dependencies: { "@aws/agentcore-cdk": dependency } }),
    );
    return { root, configPath, manifestPath };
  }

  test.each([
    "^0.1.0-alpha.1",
    "^0.1.0-alpha.19",
    "~0.1.0-alpha.19",
    "0.1.0-alpha.44",
    "=0.1.0-alpha.44",
    " ^0.1.0-alpha.19 ",
  ])(
    "gives v0 deploy guidance for legacy CDK dependency %s without changing files",
    async (dependency) => {
      const { root, configPath, manifestPath } = await legacyProject(dependency, 1);
      const before = await Promise.all([
        readFile(configPath, "utf8"),
        readFile(manifestPath, "utf8"),
      ]);
      const subject = manager();
      await mkdir(join(root, "app", "nested"), { recursive: true });

      const error = await subject.manager
        .resolve({ filePath: join(root, "app", "nested") })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ProjectStateError);
      expect(error).toHaveProperty(
        "message",
        "This project's CDK dependencies are older than v0.24.2. " +
          "Run `npx @aws/agentcore@0 deploy` once to update them, then try again.",
      );
      expect(
        await Promise.all([readFile(configPath, "utf8"), readFile(manifestPath, "utf8")]),
      ).toEqual(before);
      expect(subject.commands).toEqual([]);
      expect(subject.checkedTools).toEqual([]);
    },
  );

  test.each([
    "0.1.0-alpha.45",
    "0.1.0-alpha.46",
    "0.1.0",
    "^0.1.0-alpha.45",
    undefined,
    19,
    "not-semver",
    "file:../agentcore-cdk",
    "git+https://example.com/agentcore-cdk.git",
    "latest",
    "*",
    ">=0.1.0-alpha.19",
  ])("loads a valid v0 project with updated or custom dependency %s", async (dependency) => {
    const { root } = await legacyProject(dependency, 1);

    const project = await manager().manager.resolve({ filePath: root });

    expect(project).toMatchObject({
      name: "example",
      rootPath: root,
      spec: { name: "example", version: 2, managedBy: "CDK" },
      legacy: { format: "v0", v0Spec: { name: "example", version: 1 } },
    });
  });

  test.each([undefined, 0, 3, "1"])(
    "does not apply v0 dependency guidance to project version %s",
    async (version) => {
      const { root } = await legacyProject("^0.1.0-alpha.19", version);

      const error = await manager()
        .manager.resolve({ filePath: root })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(DeserializationError);
      expect(error).toHaveProperty("message", expect.not.stringContaining("npx @aws/agentcore@0"));
    },
  );

  test.each(["missing", "malformed", "invalid-shape"] as const)(
    "loads a valid v0 project when its CDK manifest is %s",
    async (state) => {
      const { root, manifestPath } = await legacyProject("^0.1.0-alpha.19", 1);
      if (state === "missing") await rm(manifestPath);
      else await writeFile(manifestPath, state === "malformed" ? "{ not valid json" : "null");

      expect(await manager().manager.resolve({ filePath: root })).toMatchObject({
        legacy: { format: "v0" },
      });
    },
  );

  test("reports v0 schema errors after the dependency gate passes", async () => {
    const { root, configPath } = await legacyProject("0.1.0-alpha.45", 1);
    await writeFile(configPath, JSON.stringify({ name: "not-valid!", version: 1 }));

    await expect(manager().manager.resolve({ filePath: root })).rejects.toThrow(
      "Project name must start with a letter and contain only alphanumeric characters",
    );
  });

  test("reads v0 deployment target names with v0 rules", async () => {
    const { root } = await legacyProject("0.1.0-alpha.45", 1);
    const subject = manager().manager;
    const project = await subject.resolve({ filePath: root });
    if (!project) throw new Error("expected project");
    await writeFile(
      join(root, "agentcore", "aws-targets.json"),
      JSON.stringify([
        { name: "prod-us", account: "111122223333", region: "us-east-1" },
        { name: "PROD-US", account: "111122223333", region: "us-west-2" },
      ]),
    );

    expect(await subject.listTargets(project)).toEqual([
      { name: "prod-us", account: "111122223333", region: "us-east-1" },
      { name: "PROD-US", account: "111122223333", region: "us-west-2" },
    ]);
  });

  test("blocks v0 builds and direct manager deploys before reaching the v1 backend", async () => {
    const { root } = await legacyProject("0.1.0-alpha.45", 1);
    const builds: Project[] = [];
    const deploys: { project: Project; input: DeployBackendInput }[] = [];
    const backend: ProjectBackend = {
      async *build(project) {
        builds.push(project);
        yield { type: "step", message: "Building" };
      },
      async *deploy(project, input) {
        deploys.push({ project, input });
        yield { type: "step", message: "Deploying" };
        return { outputs: {} };
      },
      async resolveDeployedResources() {
        return [];
      },
      async resolveProjectResources() {
        return [];
      },
    };
    const subject = new FsProjectManager({
      logger: createSilentLogger(),
      identity: new TestIdentityClient(),
      enableTransactionSearch: async () => {},
      backends: { CDK: backend },
    });
    const project = await subject.resolve({ filePath: root });
    if (!project) throw new Error("expected project");
    await writeFile(
      join(root, "agentcore", "aws-targets.json"),
      JSON.stringify([{ name: "default", account: "111122223333", region: "us-east-1" }]),
    );

    const build = subject.build(project);
    await expect(build.next()).rejects.toThrow("v0 did not expose a standalone build command");
    const deploy = subject.deploy(project, {
      target: "default",
      region: "us-east-1",
      confirmTeardown: async () => false,
      transactionSearch: false,
    });
    await expect(deploy.next()).rejects.toThrow(
      "v0 projects must be deployed by the v0 compatibility runner",
    );
    expect(builds).toEqual([]);
    expect(deploys).toEqual([]);
  });

  test("blocks v0 operations that rewrite files using the v1 shape", async () => {
    const { root } = await legacyProject("0.1.0-alpha.45", 1);
    const subject = manager().manager;
    const project = await subject.resolve({ filePath: root });
    if (!project) throw new Error("expected project");

    await expect(
      runAdd(subject, project, {
        resourceType: "memory",
        resourceConfig: getDefaultMemorySpec("memory"),
      }),
    ).rejects.toThrow("'add' isn't available for v0 projects yet");
    await expect(
      subject.removeResource(project, { resourceType: "memory", name: "memory" }),
    ).rejects.toThrow("'remove' isn't available for v0 projects yet");
    await expect(subject.removeAllResources(project)).rejects.toThrow(
      "'remove all' isn't available for v0 projects yet",
    );
    await expect(
      subject.exportHarness(project, { harnessName: "harness", targetAgentName: "agent" }).next(),
    ).rejects.toThrow("'export harness' isn't available for v0 projects yet");
  });

  async function v1Project(dependency: unknown): Promise<{ root: string; configPath: string }> {
    const { root, configPath } = await legacyProject(dependency, 2);
    await writeFile(configPath, JSON.stringify({ name: "example", version: 2 }));
    return { root, configPath };
  }

  function v1WithV0LibraryMessage(spec: string): string {
    return (
      "agentcore/agentcore.json says this is a v1 project (version 2), but its CDK library is " +
      `v0 (@aws/agentcore-cdk ${spec}). Set "version" back to 1, or run \`agentcore migrate\` ` +
      "to upgrade it."
    );
  }

  function v0WithV1LibraryMessage(spec: string): string {
    return (
      "agentcore/agentcore.json says this is a v0 project (version 1), but its CDK library is " +
      `v1 (@aws/agentcore-cdk ${spec}). Set "version" to 2, or reinstall the v0 CDK app.`
    );
  }

  test.each([
    ["^0.1.0-alpha.19", "^0.1.0-alpha.19"],
    ["0.1.0-alpha.45", "0.1.0-alpha.45"],
    ["~0.1.0-alpha.45", "~0.1.0-alpha.45"],
    ["0.1.0", "0.1.0"],
    [" ^0.1.0-alpha.45 ", "^0.1.0-alpha.45"],
  ])(
    "rejects a v1 project whose CDK library is v0 (%s) without changing files",
    async (dependency, shown) => {
      const { root, configPath } = await v1Project(dependency);
      const manifestPath = join(root, "agentcore", "cdk", "package.json");
      const before = await Promise.all([
        readFile(configPath, "utf8"),
        readFile(manifestPath, "utf8"),
      ]);
      const subject = manager();

      const error = await subject.manager
        .resolve({ filePath: root })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ProjectStateError);
      expect(error).toHaveProperty("message", v1WithV0LibraryMessage(shown));
      expect(
        await Promise.all([readFile(configPath, "utf8"), readFile(manifestPath, "utf8")]),
      ).toEqual(before);
      expect(subject.commands).toEqual([]);
      expect(subject.checkedTools).toEqual([]);
    },
  );

  test("rejects a v1 project with a v0 CDK library even when its spec is invalid", async () => {
    const { root } = await legacyProject("^0.1.0-alpha.19", 2);

    const error = await manager()
      .manager.resolve({ filePath: root })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ProjectStateError);
    expect(error).toHaveProperty("message", v1WithV0LibraryMessage("^0.1.0-alpha.19"));
    expect((error as Error).cause).toBeInstanceOf(DeserializationError);
  });

  test.each(["1.0.0-rc.5", "^1.0.0-rc.5", "~1.0.0-preview.33", "1.0.0", "2.1.0"])(
    "rejects a v0 project whose CDK library is v1 (%s)",
    async (dependency) => {
      const { root } = await legacyProject(dependency, 1);
      const subject = manager();

      const error = await subject.manager
        .resolve({ filePath: root })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ProjectStateError);
      expect(error).toHaveProperty("message", v0WithV1LibraryMessage(dependency));
      expect(subject.commands).toEqual([]);
    },
  );

  test.each(["1.0.0-rc.5", "^1.0.0-preview.33", "~1.0.0", "1.2.3"])(
    "loads a v1 project with v1 CDK library %s",
    async (dependency) => {
      const { root } = await v1Project(dependency);

      const project = await manager().manager.resolve({ filePath: root });

      expect(project?.spec.version).toBe(2);
      expect(project?.legacy).toBeUndefined();
    },
  );

  test.each([
    undefined,
    19,
    "not-semver",
    "file:../agentcore-cdk",
    "git+https://example.com/agentcore-cdk.git",
    "workspace:*",
    "latest",
    "*",
    ">=0.1.0-alpha.19",
  ])("loads a v1 project with unrecognized CDK dependency %s", async (dependency) => {
    const { root } = await v1Project(dependency);

    expect((await manager().manager.resolve({ filePath: root }))?.spec.version).toBe(2);
  });

  test.each(["missing", "malformed", "invalid-shape"] as const)(
    "loads a v1 project when its CDK manifest is %s",
    async (state) => {
      const { root } = await v1Project("^0.1.0-alpha.19");
      const manifestPath = join(root, "agentcore", "cdk", "package.json");
      if (state === "missing") await rm(manifestPath);
      else await writeFile(manifestPath, state === "malformed" ? "{ not valid json" : "null");

      expect((await manager().manager.resolve({ filePath: root }))?.spec.version).toBe(2);
    },
  );

  test("round-trips a project it just created", async () => {
    const root = await inTempDirectory();
    const subject = manager().manager;
    await runCreate(subject, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON,
    });

    // Resolve from a nested path to prove the walk-up to the project root.
    const resolved = await subject.resolve({ filePath: join(root, "example", "app") });

    expect(resolved?.name).toBe("example");
    expect(resolved?.rootPath).toBe(join(root, "example"));
    expect(resolved?.spec.managedBy).toBe("CDK");
    expect(resolved?.spec.runtimes).toHaveLength(1);
  });

  test("returns undefined when no project encloses the path", async () => {
    const root = await inTempDirectory();
    expect(await manager().manager.resolve({ filePath: root })).toBeUndefined();
  });

  test("throws on a malformed agentcore.json", async () => {
    const root = await inTempDirectory();
    await mkdir(join(root, "agentcore"), { recursive: true });
    await writeFile(join(root, "agentcore", "agentcore.json"), "{ not valid json");

    await expect(manager().manager.resolve({ filePath: root })).rejects.toBeInstanceOf(
      DeserializationError,
    );
  });

  test("names the offending field when the spec fails validation", async () => {
    const root = await inTempDirectory();
    await mkdir(join(root, "agentcore"), { recursive: true });
    // Valid JSON, invalid spec: a CodeZip runtime with no runtimeVersion.
    await writeFile(
      join(root, "agentcore", "agentcore.json"),
      JSON.stringify({
        name: "example",
        version: 2,
        runtimes: [
          {
            name: "agent_python_minimal",
            build: "CodeZip",
            entrypoint: "main.py",
            codeLocation: "app/agent_python_minimal",
          },
        ],
      }),
    );

    await expect(manager().manager.resolve({ filePath: root })).rejects.toThrow(
      "runtimeVersion is required for CodeZip builds",
    );
  });
});

describe("FsProjectManager removal", () => {
  async function createdProject(): Promise<{ subject: FsProjectManager; project: Project }> {
    await inTempDirectory();
    const subject = manager().manager;
    const { project } = await runCreate(subject, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON,
    });
    return { subject, project };
  }

  test.each(["harness", "memory", "credential", "config-bundle", "online-eval"] as const)(
    "removeResource throws ResourceNotFoundError for an unknown %s",
    async (resourceType) => {
      const { subject, project } = await createdProject();

      const removal = subject.removeResource(project, { resourceType, name: "ghost" });

      await expect(removal).rejects.toBeInstanceOf(ResourceNotFoundError);
      await expect(removal).rejects.toThrow(
        `no ${resourceType} named 'ghost' exists in this project`,
      );
    },
  );

  test("removing a credential deletes the .env.local keys it reserved", async () => {
    const { subject, project } = await createdProject();
    const envKey = credentialEnvVarName("svc-key");
    const updated = await runAdd(subject, project, {
      resourceType: "credential",
      resourceConfig: { authorizerType: "ApiKeyCredentialProvider", name: "svc-key" },
      envEntries: [{ key: envKey, value: "sekret", comment: "API key for 'svc-key'" }],
    });
    const envPath = join(project.rootPath, ENV_LOCAL_RELATIVE_PATH);
    expect(await Bun.file(envPath).text()).toContain(envKey);

    const result = await subject.removeResource(updated, {
      resourceType: "credential",
      name: "svc-key",
    });

    expect(result.removedEnvKeys).toEqual([envKey]);
    expect(result.project.spec.credentials).toEqual([]);
    expect(await Bun.file(envPath).text()).not.toContain(envKey);
  });

  test("a removal that fails spec validation rolls back the .env.local edit", async () => {
    const { subject, project } = await createdProject();
    // A payment connector references the credential, so removing the
    // credential must be rejected — and the staged env deletion undone.
    let current = await runAdd(subject, project, {
      resourceType: "credential",
      resourceConfig: {
        authorizerType: "PaymentCredentialProvider",
        name: "pay-cred",
        provider: "CoinbaseCDP",
      },
      envEntries: [
        { key: credentialEnvVarName("pay-cred", "_API_KEY_ID"), value: "id", comment: "c" },
        { key: credentialEnvVarName("pay-cred", "_API_KEY_SECRET"), value: "s", comment: "c" },
        { key: credentialEnvVarName("pay-cred", "_WALLET_SECRET"), value: "w", comment: "c" },
      ],
    });
    current = await runAdd(subject, current, {
      resourceType: "payment-manager",
      resourceConfig: { name: "payments" },
    });
    current = await runAdd(subject, current, {
      resourceType: "payment-connector",
      managerName: "payments",
      resourceConfig: { name: "conn", credentialName: "pay-cred" },
    });
    const envPath = join(project.rootPath, ENV_LOCAL_RELATIVE_PATH);
    const before = await Bun.file(envPath).text();
    const specBefore = await Bun.file(join(project.rootPath, "agentcore", "agentcore.json")).text();

    await expect(
      subject.removeResource(current, { resourceType: "credential", name: "pay-cred" }),
    ).rejects.toBeInstanceOf(InputValidationError);

    expect(await Bun.file(envPath).text()).toBe(before);
    expect(await Bun.file(join(project.rootPath, "agentcore", "agentcore.json")).text()).toBe(
      specBefore,
    );
  });

  test("removeAllResources empties every collection and cleans .env.local", async () => {
    const { subject, project } = await createdProject();
    const envKey = credentialEnvVarName("svc-key");
    let current = await runAdd(subject, project, {
      resourceType: "credential",
      resourceConfig: { authorizerType: "ApiKeyCredentialProvider", name: "svc-key" },
      envEntries: [{ key: envKey, value: "sekret", comment: "c" }],
    });
    current = await runAdd(subject, current, {
      resourceType: "memory",
      resourceConfig: { name: "recall", eventExpiryDuration: 30, strategies: [] },
    });
    current = await runAdd(subject, current, {
      resourceType: "payment-manager",
      resourceConfig: { name: "payments" },
    });
    const envPath = join(project.rootPath, ENV_LOCAL_RELATIVE_PATH);

    const result = await subject.removeAllResources(current);

    expect(result.removedEnvKeys).toEqual([envKey]);
    expect(result.project.spec.runtimes).toEqual([]);
    expect(result.project.spec.memories).toEqual([]);
    expect(result.project.spec.credentials).toEqual([]);
    expect(result.project.spec.payments).toBeUndefined();
    expect(result.project.spec.name).toBe("example");
    expect(result.project.spec.managedBy).toBe("CDK");
    expect(await Bun.file(envPath).text()).not.toContain(envKey);

    // The spec on disk matches what was returned.
    const onDisk = await Bun.file(join(project.rootPath, "agentcore", "agentcore.json")).json();
    expect(onDisk.runtimes).toEqual([]);
    expect(onDisk.payments).toBeUndefined();
  });

  test("removeAllResources is idempotent on an already-empty project", async () => {
    const { subject, project } = await createdProject();
    const once = await subject.removeAllResources(project);
    const twice = await subject.removeAllResources(once.project);

    expect(twice.removedEnvKeys).toEqual([]);
    expect(twice.project.spec.runtimes).toEqual([]);
  });
});

describe("migratedFrom", () => {
  test("survives reading and writing agentcore.json", async () => {
    await inTempDirectory();
    const setup = manager();
    const { project } = await runCreate(setup.manager, {
      name: "example",
      scaffoldRuntimeInput: AGENT_PYTHON,
      skipInstall: true,
      skipGit: true,
    });
    const specPath = join(project.rootPath, "agentcore", "agentcore.json");
    const spec = JSON.parse(await readFile(specPath, "utf8")) as Record<string, unknown>;
    await writeFile(specPath, JSON.stringify({ ...spec, migratedFrom: "v1" }, null, 2));

    const migrated = await setup.manager.resolve({ filePath: project.rootPath });
    if (!migrated) throw new Error("expected project");
    expect(migrated.spec.migratedFrom).toBe("v1");
    await runAdd(setup.manager, migrated, {
      resourceType: "memory",
      resourceConfig: getDefaultMemorySpec("extra"),
    });

    const written = JSON.parse(await readFile(specPath, "utf8")) as Record<string, unknown>;
    expect(written.migratedFrom).toBe("v1");
  });
});

describe("docs-only runtimes", () => {
  const recordingBackend = () => {
    const builds: Project[] = [];
    const backend: ProjectBackend = {
      async *build(project) {
        builds.push(project);
        yield { type: "step", message: "Building" };
      },
      async *deploy() {
        yield { type: "step", message: "Deploying" };
        return { outputs: {} };
      },
      async resolveDeployedResources() {
        return [];
      },
      async resolveProjectResources() {
        return [];
      },
    };
    return { backend, builds };
  };

  async function emptyProject(subject: FsProjectManager): Promise<Project> {
    await inTempDirectory();
    const { project } = await runCreate(subject, {
      name: "example",
      skipInstall: true,
      skipGit: true,
    });
    return project;
  }

  const docsRuntime = (overrides: Record<string, unknown> = {}): AddResourceInput => ({
    resourceType: "runtime",
    resourceConfig: { name: "search", language: "Python", protocol: "HTTP", ...overrides },
  });

  async function addFails(subject: FsProjectManager, project: Project, input: AddResourceInput) {
    // networkMode VPC without networkConfig passes the add input but fails the
    // spec commit, which is what triggers the rollback.
    await expect(runAdd(subject, project, input)).rejects.toThrow(
      "networkConfig is required when networkMode is VPC",
    );
  }

  test("writes only docs and a complete spec entry with starting values, installing nothing", async () => {
    const { manager: subject, commands, checkedTools } = manager();
    const project = await emptyProject(subject);
    commands.length = 0;
    checkedTools.length = 0;

    const updated = await runAdd(subject, project, docsRuntime({ protocol: "A2A" }));

    expect(updated.spec.runtimes).toEqual([
      {
        name: "search",
        codeLocation: "app/search" as never,
        build: "CodeZip",
        runtimeVersion: "PYTHON_3_14",
        entrypoint: "main.py",
        protocol: "A2A",
      },
    ]);
    expect((await readdir(join(project.rootPath, "app", "search"))).sort()).toEqual([
      "AGENTS.md",
      "README.md",
    ]);
    expect(commands).toEqual([]);
    expect(checkedTools).toEqual([]);
  });

  test("a failed commit removes the folder it created", async () => {
    const { manager: subject } = manager();
    const project = await emptyProject(subject);

    await addFails(subject, project, docsRuntime({ networkMode: "VPC" }));

    expect(existsSync(join(project.rootPath, "app", "search"))).toBe(false);
  });

  test("a failed commit never deletes a folder or files that were already there", async () => {
    const { manager: subject } = manager();
    const project = await emptyProject(subject);
    const appDir = join(project.rootPath, "app", "search");
    await mkdir(join(appDir, "lib"), { recursive: true });
    await writeFile(join(appDir, "main.py"), "print('mine')\n");
    await writeFile(join(appDir, "README.md"), "# mine\n");
    await writeFile(join(appDir, "lib", "tools.py"), "");

    await addFails(subject, project, docsRuntime({ networkMode: "VPC" }));

    // Only the docs this add wrote are gone; the user's README was never replaced.
    expect((await readdir(appDir, { recursive: true })).sort()).toEqual([
      "README.md",
      "lib",
      join("lib", "tools.py"),
      "main.py",
    ]);
    expect(await readFile(join(appDir, "README.md"), "utf-8")).toBe("# mine\n");
  });

  test("a failed commit leaves an existing user README.md and its folder untouched", async () => {
    const { manager: subject } = manager();
    const project = await emptyProject(subject);
    const appDir = join(project.rootPath, "app", "search");
    await mkdir(appDir, { recursive: true });
    await writeFile(join(appDir, "README.md"), "# my agent\n");

    await addFails(subject, project, docsRuntime({ networkMode: "VPC" }));

    expect(await readdir(appDir)).toEqual(["README.md"]);
    expect(await readFile(join(appDir, "README.md"), "utf-8")).toBe("# my agent\n");
  });

  test("a docs write that fails partway removes only what it wrote", async () => {
    const failing = new FsProjectManager({
      logger: createSilentLogger(),
      identity: new TestIdentityClient(),
      enableTransactionSearch: async () => {},
      source: {
        list: async (dir) => [`${dir}/AGENTS.md`, `${dir}/README.md`],
        read: async (path) => {
          if (path.endsWith("README.md")) throw new Error("disk full");
          return "doc\n";
        },
      },
    });
    const project = await emptyProject(manager().manager);

    await expect(runAdd(failing, project, docsRuntime())).rejects.toThrow("disk full");
    expect(existsSync(join(project.rootPath, "app", "search"))).toBe(false);

    const appDir = join(project.rootPath, "app", "search");
    await mkdir(appDir, { recursive: true });
    await writeFile(join(appDir, "main.py"), "");
    await expect(runAdd(failing, project, docsRuntime())).rejects.toThrow("disk full");
    expect(await readdir(appDir)).toEqual(["main.py"]);
  });

  test.each<[string, (spec: Record<string, unknown[]>) => void, string]>([
    [
      "a harness",
      (spec) => (spec.harnesses ??= []).push({ name: "assistant", path: "app/search" }),
      "harness 'assistant'",
    ],
    [
      "another runtime",
      (spec) =>
        (spec.runtimes ??= []).push({
          name: "other",
          build: "CodeZip",
          runtimeVersion: "PYTHON_3_14",
          entrypoint: "main.py",
          codeLocation: "app/search/",
          protocol: "HTTP",
        }),
      "runtime 'other'",
    ],
    [
      "a code-based evaluator",
      (spec) =>
        (spec.evaluators ??= []).push({
          name: "grader",
          level: "SESSION",
          config: { codeBased: { managed: { codeLocation: "./app/search" } } },
        }),
      "evaluator 'grader'",
    ],
    [
      "a harness nested inside it",
      (spec) => (spec.harnesses ??= []).push({ name: "inner", path: "app/search/sub" }),
      "harness 'inner'",
    ],
    [
      "a runtime whose folder contains it",
      (spec) =>
        (spec.runtimes ??= []).push({
          name: "everything",
          build: "CodeZip",
          runtimeVersion: "PYTHON_3_14",
          entrypoint: "main.py",
          codeLocation: "app",
          protocol: "HTTP",
        }),
      "runtime 'everything'",
    ],
  ])("refuses a folder that overlaps %s", async (_label, own, owner) => {
    const { manager: subject } = manager();
    const created = await emptyProject(subject);
    const specPath = join(created.rootPath, "agentcore", "agentcore.json");
    const spec = JSON.parse(await readFile(specPath, "utf-8"));
    own(spec);
    await writeFile(specPath, JSON.stringify(spec));
    const project = (await subject.resolve({ filePath: created.rootPath }))!;

    await expect(runAdd(subject, project, docsRuntime())).rejects.toThrow(
      new InputValidationError(
        `cannot add runtime 'search': 'app/search' overlaps the files of ${owner}. ` +
          "Choose a different --name.",
      ),
    );
    expect(existsSync(join(created.rootPath, "app", "search", "AGENTS.md"))).toBe(false);
  });

  test("a sibling folder with a shared prefix is not an overlap", async () => {
    const { manager: subject } = manager();
    const created = await emptyProject(subject);
    const specPath = join(created.rootPath, "agentcore", "agentcore.json");
    const spec = JSON.parse(await readFile(specPath, "utf-8"));
    spec.harnesses = [{ name: "searcher", path: "app/searcher" }];
    await writeFile(specPath, JSON.stringify(spec));
    const project = (await subject.resolve({ filePath: created.rootPath }))!;
    await expect(runAdd(subject, project, docsRuntime())).resolves.toBeDefined();
  });

  test("refuses a pre-built runtime whose folder overlaps a harness", async () => {
    const { manager: subject } = manager();
    const created = await emptyProject(subject);
    const specPath = join(created.rootPath, "agentcore", "agentcore.json");
    const spec = JSON.parse(await readFile(specPath, "utf-8"));
    spec.harnesses = [{ name: "search", path: "app/search" }];
    await writeFile(specPath, JSON.stringify(spec));
    const project = (await subject.resolve({ filePath: created.rootPath }))!;

    await expect(
      runAdd(
        subject,
        project,
        docsRuntime({
          build: "Container",
          containerUri: "123456789012.dkr.ecr.us-west-2.amazonaws.com/search:v1",
        }),
      ),
    ).rejects.toThrow(
      new InputValidationError(
        "cannot add runtime 'search': 'app/search' overlaps the files of harness 'search'. " +
          "Choose a different --name.",
      ),
    );
  });

  test("an import into an existing folder that fails partway removes only what it wrote", async () => {
    const { manager: subject } = manager();
    const project = await emptyProject(subject);
    const appDir = join(project.rootPath, "app", "agent");
    await mkdir(appDir, { recursive: true });
    // The translated plan writes main.py first, then collides with the user's pyproject.toml.
    await writeFile(join(appDir, "pyproject.toml"), "# mine\n");

    await expect(
      runAdd(subject, project, {
        resourceType: "runtime",
        resourceConfig: {
          name: "agent",
          scaffoldRuntimeInput: { ...AGENT_PYTHON, runtimeName: "agent" },
          importBedrockAgent: {
            framework: "strands",
            sourceAgentId: "A1B2C3D4E5",
            sourceAgentAliasId: "TSTALIASID",
            sourceAgentVersion: "1",
            files: { "main.py": "print('translated')\n", "pyproject.toml": "[project]\n" },
            notes: [],
          },
        },
      }),
    ).rejects.toThrow("File already exists");
    expect(await readdir(appDir)).toEqual(["pyproject.toml"]);
    expect(await readFile(join(appDir, "pyproject.toml"), "utf-8")).toBe("# mine\n");
  });

  test("a scaffold that fails to commit never deletes a folder that was already there", async () => {
    const { manager: subject } = manager();
    const project = await emptyProject(subject);
    const appDir = join(project.rootPath, "app", "agent");
    await mkdir(appDir, { recursive: true });
    await writeFile(join(appDir, "notes.txt"), "keep me\n");

    await addFails(subject, project, {
      resourceType: "runtime",
      resourceConfig: {
        name: "agent",
        networkMode: "VPC",
        scaffoldRuntimeInput: { ...AGENT_PYTHON, runtimeName: "agent" },
      },
    });

    expect(await readFile(join(appDir, "notes.txt"), "utf-8")).toBe("keep me\n");
  });

  test("build writes what the code changed to agentcore.json, then hands off to the backend", async () => {
    const { backend, builds } = recordingBackend();
    const subject = new FsProjectManager({
      logger: createSilentLogger(),
      identity: new TestIdentityClient(),
      enableTransactionSearch: async () => {},
      backends: { CDK: backend },
    });
    const project = await runAdd(subject, await emptyProject(subject), docsRuntime());
    const specPath = join(project.rootPath, "agentcore", "agentcore.json");
    // A field the schema does not know about must survive the write.
    const raw = JSON.parse(await readFile(specPath, "utf-8"));
    raw.runtimes[0].x_note = "kept";
    await writeFile(specPath, JSON.stringify(raw, null, 2));
    const appDir = join(project.rootPath, "app", "search");
    await writeFile(join(appDir, "main.py"), "");
    await writeFile(
      join(appDir, "pyproject.toml"),
      '[project]\nrequires-python = ">=3.10,<3.13"\n\n[tool.agentcore]\nentrypoint = "main.py:app"\n',
    );

    const events = [];
    for await (const event of subject.build(project)) events.push(event);

    expect(events).toEqual([
      {
        type: "step",
        message:
          'search: runtimeVersion PYTHON_3_14 -> PYTHON_3_12 (requires-python ">=3.10,<3.13" in ' +
          "app/search/pyproject.toml)",
      },
      {
        type: "step",
        message:
          "search: entrypoint main.py -> main.py:app ([tool.agentcore] entrypoint in " +
          "app/search/pyproject.toml)",
      },
      { type: "step", message: "Building" },
    ]);
    // The backend synthesizes from the updated spec, which is what is on disk.
    expect(builds[0]?.spec.runtimes[0]).toMatchObject({
      runtimeVersion: "PYTHON_3_12",
      entrypoint: "main.py:app",
    });
    const onDisk = JSON.parse(await readFile(specPath, "utf-8"));
    expect(onDisk.runtimes[0]).toEqual({
      name: "search",
      codeLocation: "app/search",
      build: "CodeZip",
      runtimeVersion: "PYTHON_3_12",
      entrypoint: "main.py:app",
      protocol: "HTTP",
      x_note: "kept",
    });

    // A second build finds nothing to change and writes nothing.
    const before = await readFile(specPath, "utf-8");
    const again = [];
    for await (const event of subject.build((await subject.resolve({ filePath: appDir }))!)) {
      again.push(event);
    }
    expect(again).toEqual([{ type: "step", message: "Building" }]);
    expect(await readFile(specPath, "utf-8")).toBe(before);
  });

  test("a deploy with target overrides leaves agentcore.json byte-identical", async () => {
    const deployed: Project[] = [];
    const { backend } = recordingBackend();
    backend.deploy = async function* (configured) {
      deployed.push(configured);
      yield { type: "step", message: "Deploying" };
      return { outputs: {} };
    };
    const subject = new FsProjectManager({
      logger: createSilentLogger(),
      identity: new TestIdentityClient(),
      enableTransactionSearch: async () => {},
      backends: { CDK: backend },
      resolveAccount: async () => "111122223333",
    });
    const project = await runAdd(subject, await emptyProject(subject), docsRuntime());
    await writeFile(join(project.rootPath, "app", "search", "Dockerfile"), "FROM scratch\n");
    const run = async () => {
      const fresh = (await subject.resolve({ filePath: project.rootPath }))!;
      for await (const _ of subject.deploy(fresh, {
        target: "default",
        region: "us-east-1",
        confirmTeardown: async () => false,
        transactionSearch: false,
      }));
    };
    // The first deploy writes the switch to a Container build, which the next one keeps.
    await run();
    const specPath = join(project.rootPath, "agentcore", "agentcore.json");
    const raw = JSON.parse(await readFile(specPath, "utf-8"));
    raw.targetOverrides = {
      default: {
        tags: { env: "default" },
        runtimes: {
          search: {
            networkMode: "VPC",
            networkConfig: {
              subnets: ["subnet-12345678"],
              securityGroups: ["sg-12345678"],
              vpcId: "vpc-12345678",
            },
            envVars: [{ name: "STAGE", value: "default" }],
          },
        },
      },
    };
    await writeFile(specPath, `${JSON.stringify(raw, null, 2)}\n`);
    const before = await readFile(specPath, "utf-8");

    await run();

    expect(await readFile(specPath, "utf-8")).toBe(before);
    expect(deployed.at(-1)!.spec.runtimes[0]).not.toHaveProperty("networkMode");
    expect(deployed.at(-1)!.spec.targetOverrides).toEqual(raw.targetOverrides);
  });

  test("a deploy whose sync rewrites agentcore.json writes no override value into the base", async () => {
    const { backend } = recordingBackend();
    const subject = new FsProjectManager({
      logger: createSilentLogger(),
      identity: new TestIdentityClient(),
      enableTransactionSearch: async () => {},
      backends: { CDK: backend },
      resolveAccount: async () => "111122223333",
    });
    const project = await runAdd(subject, await emptyProject(subject), docsRuntime());
    const specPath = join(project.rootPath, "agentcore", "agentcore.json");
    const raw = JSON.parse(await readFile(specPath, "utf-8"));
    const targetOverrides = {
      default: {
        tags: { stage: "override-stage" },
        runtimes: {
          search: {
            networkMode: "VPC",
            networkConfig: {
              subnets: ["subnet-12345678"],
              securityGroups: ["sg-12345678"],
              vpcId: "vpc-12345678",
            },
            envVars: [{ name: "OVERRIDE_ONLY", value: "override-value" }],
          },
        },
      },
    };
    raw.targetOverrides = targetOverrides;
    await writeFile(specPath, JSON.stringify(raw, null, 2));
    // The sync switches the runtime to a Container build, so this deploy rewrites the file.
    await writeFile(join(project.rootPath, "app", "search", "Dockerfile"), "FROM scratch\n");

    const fresh = (await subject.resolve({ filePath: project.rootPath }))!;
    for await (const _ of subject.deploy(fresh, {
      target: "default",
      region: "us-east-1",
      confirmTeardown: async () => false,
      transactionSearch: false,
    }));

    const after = JSON.parse(await readFile(specPath, "utf-8"));
    expect(after.runtimes[0].build).toBe("Container");
    expect(after.runtimes[0]).not.toHaveProperty("networkMode");
    expect(after.runtimes[0]).not.toHaveProperty("networkConfig");
    expect(after.runtimes[0]).not.toHaveProperty("envVars");
    expect(after).not.toHaveProperty("tags");
    expect(after.targetOverrides).toEqual(targetOverrides);
  });

  test("deploy switches to a Container build when a Dockerfile appears, before synth", async () => {
    const deployed: Project[] = [];
    const { backend } = recordingBackend();
    backend.deploy = async function* (configured) {
      deployed.push(configured);
      yield { type: "step", message: "Deploying" };
      return { outputs: {} };
    };
    const subject = new FsProjectManager({
      logger: createSilentLogger(),
      identity: new TestIdentityClient(),
      enableTransactionSearch: async () => {},
      backends: { CDK: backend },
      resolveAccount: async () => "111122223333",
    });
    const project = await runAdd(subject, await emptyProject(subject), docsRuntime());
    await writeFile(join(project.rootPath, "app", "search", "Dockerfile"), "FROM scratch\n");

    const events = [];
    for await (const event of subject.deploy(project, {
      target: "default",
      region: "us-east-1",
      confirmTeardown: async () => false,
      transactionSearch: false,
    })) {
      events.push(event);
    }

    expect(
      events.filter((event) => event.type === "step" && event.message.startsWith("search:")),
    ).toEqual([
      {
        type: "step",
        message: expect.stringContaining(
          "search: build CodeZip -> Container (Dockerfile in app/search). It now builds",
        ),
      },
      {
        type: "step",
        message: "search: dockerfile (unset) -> Dockerfile (Dockerfile in app/search)",
      },
      {
        type: "step",
        message: "search: runtimeVersion PYTHON_3_14 -> (removed) (Container build)",
      },
    ]);
    expect(deployed[0]?.spec.runtimes[0]).toMatchObject({ build: "Container" });
    const onDisk = JSON.parse(
      await readFile(join(project.rootPath, "agentcore", "agentcore.json"), "utf-8"),
    ).runtimes[0];
    expect(onDisk).toMatchObject({ build: "Container", dockerfile: "Dockerfile" });
    expect(onDisk.runtimeVersion).toBeUndefined();
  });

  test("write-back changes only the patched field, keeping unknown runtime keys and key order", async () => {
    const { manager: subject } = manager();
    const project = await runAdd(subject, await emptyProject(subject), docsRuntime());
    const specPath = join(project.rootPath, "agentcore", "agentcore.json");
    const raw = JSON.parse(await readFile(specPath, "utf-8"));
    // The top level is strict, so its unusual key order is what must survive there.
    const { name, ...rest } = raw;
    const edited = { ...rest, name };
    edited.runtimes[0] = { x_first: 1, ...raw.runtimes[0], x_last: "kept" };
    await writeFile(specPath, JSON.stringify(edited, null, 2));
    const appDir = join(project.rootPath, "app", "search");
    await writeFile(join(appDir, "main.py"), "");
    await writeFile(join(appDir, "pyproject.toml"), '[project]\nrequires-python = "<3.13"\n');

    const resolved = (await subject.resolve({ filePath: appDir }))!;
    const result = await subject.syncRuntimeBuilds(resolved, { purpose: "dev" });

    expect(result.written).toBe(true);
    const expected = structuredClone(edited);
    expected.runtimes[0].runtimeVersion = "PYTHON_3_12";
    expect(await readFile(specPath, "utf-8")).toBe(JSON.stringify(expected, null, 2));
  });

  test("a v0 project is never rewritten", async () => {
    const { manager: subject } = manager();
    const project = await runAdd(subject, await emptyProject(subject), docsRuntime());
    await writeFile(join(project.rootPath, "app", "search", "Dockerfile"), "FROM scratch\n");
    const specPath = join(project.rootPath, "agentcore", "agentcore.json");
    const before = await readFile(specPath, "utf-8");

    const result = await subject.syncRuntimeBuilds(
      { ...project, legacy: { format: "v0", v0Spec: {} as never } },
      { purpose: "deploy" },
    );

    expect(result).toMatchObject({ messages: [], written: false });
    expect(await readFile(specPath, "utf-8")).toBe(before);
  });

  test("a requires-python-free manifest keeps a version pinned in agentcore.json", async () => {
    const { backend } = recordingBackend();
    const subject = new FsProjectManager({
      logger: createSilentLogger(),
      identity: new TestIdentityClient(),
      enableTransactionSearch: async () => {},
      backends: { CDK: backend },
    });
    const project = await runAdd(subject, await emptyProject(subject), docsRuntime());
    const specPath = join(project.rootPath, "agentcore", "agentcore.json");
    const raw = JSON.parse(await readFile(specPath, "utf-8"));
    raw.runtimes[0].runtimeVersion = "PYTHON_3_11";
    await writeFile(specPath, JSON.stringify(raw, null, 2));
    const appDir = join(project.rootPath, "app", "search");
    await writeFile(join(appDir, "main.py"), "");
    await writeFile(join(appDir, "pyproject.toml"), '[project]\nname = "search"\n');

    const resolved = (await subject.resolve({ filePath: appDir }))!;
    for await (const _event of subject.build(resolved));

    expect(JSON.parse(await readFile(specPath, "utf-8")).runtimes[0].runtimeVersion).toBe(
      "PYTHON_3_11",
    );
  });

  test("build and deploy fail before the backend when the runtime has no code yet", async () => {
    const { backend, builds } = recordingBackend();
    const subject = new FsProjectManager({
      logger: createSilentLogger(),
      identity: new TestIdentityClient(),
      enableTransactionSearch: async () => {},
      backends: { CDK: backend },
      resolveAccount: async () => "111122223333",
    });
    const project = await runAdd(subject, await emptyProject(subject), docsRuntime());

    const message =
      'runtime "search": no pyproject.toml in app/search/. See app/search/README.md.\n' +
      'runtime "search": no main.py in app/search/. See app/search/README.md.';
    await expect(subject.build(project).next()).rejects.toThrow(new ProjectStateError(message));
    const deploy = async () => {
      for await (const _event of subject.deploy(project, {
        target: "default",
        region: "us-east-1",
        confirmTeardown: async () => false,
        transactionSearch: false,
      }));
    };
    await expect(deploy()).rejects.toThrow(new ProjectStateError(message));
    expect(builds).toEqual([]);
  });

  test("deploy to a target that does not exist leaves agentcore.json alone", async () => {
    const { backend } = recordingBackend();
    const subject = new FsProjectManager({
      logger: createSilentLogger(),
      identity: new TestIdentityClient(),
      enableTransactionSearch: async () => {},
      backends: { CDK: backend },
    });
    const project = await runAdd(subject, await emptyProject(subject), docsRuntime());
    await writeFile(join(project.rootPath, "app", "search", "Dockerfile"), "FROM scratch\n");
    const specPath = join(project.rootPath, "agentcore", "agentcore.json");
    const before = await readFile(specPath, "utf-8");

    const deploy = async () => {
      for await (const _event of subject.deploy(project, {
        target: "typo",
        region: "us-east-1",
        confirmTeardown: async () => false,
        transactionSearch: false,
      }));
    };
    await expect(deploy()).rejects.toThrow("No deployment targets are configured");
    expect(await readFile(specPath, "utf-8")).toBe(before);
  });
});
