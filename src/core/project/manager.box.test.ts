import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { InputValidationError, ResourceNotFoundError } from "../../errors/errors";
import { FsReadWriteJson, type ReadWriteJson } from "../../io";
import type { AddResourceInput, Project } from "../../handlers/project/types";
import { resolveRuntimeTemplateShortcut } from "../../handlers/project/shortcuts";
import { createSilentLogger, TestIdentityClient } from "../../testing";
import { BOX_RELEASE } from "./backends/boxRelease";
import type { RecordFiles } from "./boxGatewayTargets";
import { boxGatewayLogsNotice, FsProjectManager } from "./manager";
import { newProjectSpec } from "./templates/project";
import { defaultLogTargetNotice } from "./runtimeProfile/rules/additions";
import { boxStartFolder, renderAwsMetadataPolicy } from "./templates/boxProfile";
import {
  boxGatewayTargetNotice,
  customJwtGatewayNotice,
  httpTargetsNotice,
} from "./boxNetwork/projectGateways";
import { boxGatewaySpec, ProjectSpecSchema } from "../../projectSchemas/project";

/**
 * `"projectType": "box"` is written by `agentcore create` from a Box template only. A Box project
 * keeps one Box gateway for each runtime: a gateway with `boundRuntime` set to the runtime, written
 * by the CLI. It is created with the runtime, removed with the runtime, refused by `remove gateway`,
 * and takes every target type. The CDK library binds it from its `boundRuntime` and
 * `discoveryPrefix`. A project without the field behaves as before.
 */

const tempDirectories: string[] = [];
const originalCwd = process.cwd();

afterEach(async () => {
  process.chdir(originalCwd);
  await Promise.all(
    tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function subject(json?: ReadWriteJson, recordFiles?: RecordFiles): FsProjectManager {
  return new FsProjectManager({
    logger: createSilentLogger(),
    identity: new TestIdentityClient(),
    enableTransactionSearch: async () => {},
    runner: async () => {},
    checkTool: async () => {},
    ...(json && { json }),
    ...(recordFiles && { recordFiles }),
  });
}

/** A writer of the record of build's targets that refuses each write and each removal. */
const refusingRecordWrites: RecordFiles = {
  write: (path) => {
    throw new Error(`the test refuses the write of ${path}`);
  },
  remove: (path) => {
    throw new Error(`the test refuses the removal of ${path}`);
  },
};

/** A JSON reader and writer that refuses each write of `specFile`, for each user, root too. */
function refusingSpecWrites(specFile: string): ReadWriteJson {
  const files = new FsReadWriteJson({ logger: createSilentLogger() });
  return {
    read: (path, schema) => files.read(path, schema),
    write: async (path, data) => {
      if (path === specFile) throw new Error(`the test refuses the write of ${path}`);
      return files.write(path, data);
    },
  };
}

async function drain<T>(generator: AsyncGenerator<unknown, T>): Promise<T> {
  while (true) {
    const next = await generator.next();
    if (next.done) return next.value;
  }
}

/**
 * A Box project with the given box runtimes, as `newProjectSpec` writes one for a Box template:
 * `projectType: "box"`, `box.version` on each runtime, and the gateway `<runtime>-box-egress` for
 * each. The runtimes are written here, so a test can make a project with two. They check that
 * each gateway stays bound to its own runtime. Its runtimes carry no tags, unlike a runtime a Box
 * template makes, so each Box gateway gets the fallback `strands-box`.
 */
async function createdProject(
  manager: FsProjectManager,
  runtimes: string[] = ["agent"],
): Promise<Project> {
  const directory = await mkdtemp(join(tmpdir(), "agentcore-box-"));
  tempDirectories.push(directory);
  process.chdir(directory);
  const created = await drain(
    manager.create({ name: "example", skipInstall: true, skipGit: true }),
  );
  const path = join(created.rootPath, "agentcore", "agentcore.json");
  const spec = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  const boxRuntimes = runtimes.map((name) => ({
    name,
    build: "CodeZip",
    entrypoint: "start.py",
    codeLocation: `app/${name}`,
    runtimeVersion: "PYTHON_3_14",
    protocol: "HTTP",
    box: { version: BOX_RELEASE.version },
    platformVersion: "V2" as const,
  }));
  for (const name of runtimes)
    await mkdir(join(created.rootPath, "app", name), { recursive: true });
  await writeFile(
    path,
    JSON.stringify(
      {
        ...spec,
        ...newProjectSpec("example", [{ projectType: "box", runtimes: boxRuntimes as never }]),
      },
      null,
      2,
    ),
  );
  return (await manager.resolve({ filePath: created.rootPath }))!;
}

/** `count` tags named `<prefix>0`, `<prefix>1`, ..., each with the value `v`. */
const numberedTags = (prefix: string, count: number): Record<string, string> =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}${i}`, "v"]));

/** `project` with the project-level `tags` written into its agentcore.json, resolved again. */
async function withProjectTags(
  manager: FsProjectManager,
  project: Project,
  tags: Record<string, string>,
): Promise<Project> {
  const path = join(project.rootPath, "agentcore", "agentcore.json");
  await writeFile(path, JSON.stringify({ ...(await specOnDisk(project)), tags }, null, 2));
  return (await manager.resolve({ filePath: project.rootPath }))!;
}

/** The agentcore.json of MyTemp3, a project made with CLI 1.0.0, as that CLI wrote it. */
const EXISTING_PROJECT_JSON = `${JSON.stringify(
  {
    name: "MyTemp3",
    version: 2,
    managedBy: "CDK",
    runtimes: [
      {
        name: "agent",
        modelProvider: "Bedrock",
        build: "CodeZip",
        entrypoint: "main.py",
        codeLocation: "app/agent",
        runtimeVersion: "PYTHON_3_14",
        protocol: "HTTP",
      },
    ],
    memories: [
      {
        name: "agentMemory",
        eventExpiryDuration: 30,
        strategies: [{ type: "SEMANTIC", namespaceTemplates: ["/users/{actorId}/facts"] }],
      },
    ],
    knowledgeBases: [],
    credentials: [],
    evaluators: [],
    onlineEvalConfigs: [],
    agentCoreGateways: [],
    policyEngines: [],
    configBundles: [],
    harnesses: [],
  },
  null,
  2,
)}`;

async function existingProject(manager: FsProjectManager): Promise<Project> {
  const root = await mkdtemp(join(tmpdir(), "agentcore-box-existing-"));
  tempDirectories.push(root);
  await mkdir(join(root, "agentcore"), { recursive: true });
  await mkdir(join(root, "app", "agent"), { recursive: true });
  await writeFile(join(root, "agentcore", "agentcore.json"), EXISTING_PROJECT_JSON);
  await writeFile(join(root, "agentcore", "aws-targets.json"), "[]\n");
  const project = await manager.resolve({ filePath: root });
  if (!project) throw new Error("expected the fixture project to resolve");
  return project;
}

/** The record of the gateway targets that build writes, `agentcore/box-gateway-targets.json`. */
const recordOf = (project: Project) =>
  join(project.rootPath, "agentcore", "box-gateway-targets.json");
const specText = (project: Project) =>
  readFile(join(project.rootPath, "agentcore", "agentcore.json"), "utf8");
/** The spec on disk, parsed, for a test that reads runtimes or gateway bindings. */
const parsedSpec = async (project: Project) =>
  ProjectSpecSchema.parse(JSON.parse(await specText(project)));
const specOnDisk = async (project: Project) =>
  JSON.parse(await specText(project)) as Record<string, unknown> & {
    agentCoreGateways: { name: string; targets: { name: string }[] }[];
  };

const boxTarget = (name: string, gatewayName = "agent-box-egress"): AddResourceInput => ({
  resourceType: "gateway-target",
  gatewayName,
  resourceConfig: {
    name,
    targetType: "passthrough",
    passthrough: { endpoint: `https://${name}.example.com` },
    outboundAuth: { type: "GATEWAY_IAM_ROLE", service: "execute-api" },
  } as never,
});

const mcpTarget = (name: string, gatewayName = "agent-box-egress"): AddResourceInput => ({
  resourceType: "gateway-target",
  gatewayName,
  resourceConfig: {
    name,
    targetType: "mcpServer",
    endpoint: `https://${name}.example.com/mcp`,
  },
});

describe("agentcore create", () => {
  test("writes no projectType and no Box gateway without a Box template", async () => {
    const manager = subject();
    const directory = await mkdtemp(join(tmpdir(), "agentcore-box-"));
    tempDirectories.push(directory);
    process.chdir(directory);

    const project = await drain(
      manager.create({ name: "example", skipInstall: true, skipGit: true }),
    );

    const spec = await specOnDisk(project);
    expect("projectType" in spec).toBe(false);
    expect(spec.agentCoreGateways ?? []).toEqual([]);
  });

  test.each([
    ["agent-python-strands-box", "box"],
    ["agent-python-strands-box-container", "box"],
    ["agent-python-strands", undefined],
    ["agent-python-strands-container", undefined],
    ["agent-python-minimal", undefined],
  ] as const)("create --template %s writes projectType %p", async (template, projectType) => {
    const manager = subject();
    const directory = await mkdtemp(join(tmpdir(), "agentcore-box-"));
    tempDirectories.push(directory);
    process.chdir(directory);

    const warnings: string[] = [];
    const generator = manager.create({
      name: "example",
      skipInstall: true,
      skipGit: true,
      scaffoldRuntimeInput: resolveRuntimeTemplateShortcut(template, { runtimeName: "agent" }),
    });
    let next = await generator.next();
    for (; !next.done; next = await generator.next()) {
      if (next.value.type === "warning") warnings.push(next.value.message);
    }
    const project = next.value;

    // Only a box template runs its agent in a box, so only it makes a Box project.
    const spec = await specOnDisk(project);
    expect(spec.projectType).toBe(projectType);
    expect((spec.agentCoreGateways ?? []).map(({ name }) => name)).toEqual(
      projectType ? ["agent-box-egress"] : [],
    );
    // Box runs only on AgentCore Runtime V2, so only a box runtime pins it.
    const [runtime] = spec.runtimes as { platformVersion?: string }[];
    expect(runtime?.platformVersion).toBe(projectType ? "V2" : undefined);
    expect(warnings.includes(boxGatewayLogsNotice("agent-box-egress"))).toBe(projectType === "box");
  });

  const DEFAULT_MODEL = "global.anthropic.claude-sonnet-5-5";
  test.each([
    ["agent-python-strands-box", undefined, DEFAULT_MODEL],
    ["agent-python-strands-box", "us.amazon.nova-pro-v1:0", "us.amazon.nova-pro-v1:0"],
    ["agent-python-langchain-box", "us.amazon.nova-pro-v1:0", "us.amazon.nova-pro-v1:0"],
    ["agent-python-strands-box-container", undefined, DEFAULT_MODEL],
    ["a2a-python-strands-box", undefined, DEFAULT_MODEL],
    ["agui-python-strands-box", undefined, DEFAULT_MODEL],
    ["agent-python-minimal-box", undefined, undefined],
    ["agent-python-strands", undefined, undefined],
  ] as const)(
    "create --template %s with model %p records modelId %p, the model its code calls",
    async (template, inputModelId, modelId) => {
      const directory = await mkdtemp(join(tmpdir(), "agentcore-box-"));
      tempDirectories.push(directory);
      process.chdir(directory);
      const generator = subject().create({
        name: "example",
        skipInstall: true,
        skipGit: true,
        scaffoldRuntimeInput: resolveRuntimeTemplateShortcut(template, {
          runtimeName: "agent",
          ...(inputModelId && { modelId: inputModelId }),
        }),
      });
      let next = await generator.next();
      while (!next.done) next = await generator.next();

      const [runtime] = (await specOnDisk(next.value)).runtimes as { modelId?: string }[];
      expect(runtime?.modelId).toBe(modelId);
      if (modelId !== undefined && template.endsWith("-box") && !template.includes("container")) {
        // The code calls the same model that agentcore.json records.
        const load = await readFile(
          join(directory, "example", "app", "agent", "model", "load.py"),
          "utf8",
        );
        expect(load).toContain(`"${modelId}"`);
      }
    },
  );

  test.each([
    "agent-python-strands-box",
    "agent-python-langchain-box",
    "a2a-python-strands-box",
    "agui-python-strands-box",
  ] as const)(
    "create --template %s writes a README that ties the model to modelId",
    async (template) => {
      const directory = await mkdtemp(join(tmpdir(), "agentcore-box-"));
      tempDirectories.push(directory);
      process.chdir(directory);
      const generator = subject().create({
        name: "example",
        skipInstall: true,
        skipGit: true,
        scaffoldRuntimeInput: resolveRuntimeTemplateShortcut(template, { runtimeName: "agent" }),
      });
      let next = await generator.next();
      while (!next.done) next = await generator.next();

      const readme = await readFile(
        join(directory, "example", "app", "agent", "README.md"),
        "utf8",
      );
      expect(readme).toContain(
        "the Box gateway may call only the Bedrock model in this runtime's `modelId`",
      );
    },
  );

  test('a Box template writes "projectType": "box" and a Box gateway for each runtime', () => {
    const runtime = (name: string) =>
      ({ name, build: "CodeZip", entrypoint: "main.py", codeLocation: `app/${name}` }) as never;

    const spec = newProjectSpec("example", [
      { projectType: "box", runtimes: [runtime("agent")] },
      { runtimes: [runtime("my_agent")] },
    ]);

    expect(spec.projectType).toBe("box");
    expect(spec.agentCoreGateways).toEqual([
      boxGatewaySpec("agent", "strands-box"),
      boxGatewaySpec("my_agent", "strands-box"),
    ]);
    expect(boxGatewaySpec("my_agent", "strands-box")).toMatchObject({
      name: "my-agent-box-egress",
      authorizerType: "AWS_IAM",
      protocolType: "None",
      boundRuntime: "my_agent",
      discoveryPrefix: "AGENTCORE_GATEWAY_BOX",
      enableApplicationLogs: true,
      targets: [],
    });
  });

  test.each([
    ["no containment", undefined, undefined, undefined],
    ["contained", "contained" as const, undefined, undefined],
    ["private-vpc", "private-vpc" as const, "PRIVATE_VPC", { mode: "CONTAINED" }],
  ])("with %s writes containment %p on the runtime", async (_name, containment, value, network) => {
    const directory = await mkdtemp(join(tmpdir(), "agentcore-box-"));
    tempDirectories.push(directory);
    process.chdir(directory);
    const project = await drain(
      subject().create({
        name: "example",
        skipInstall: true,
        skipGit: true,
        containment,
        scaffoldRuntimeInput: resolveRuntimeTemplateShortcut("agent-python-strands-box", {
          runtimeName: "agent",
        }),
      }),
    );

    const [runtime] = (await specOnDisk(project)).runtimes as {
      containment?: string;
      network?: unknown;
    }[];
    expect(runtime?.containment).toBe(value);
    expect(runtime?.network).toEqual(network);
  });

  test("a Box template writes an empty entry for each Box gateway in the record of build's targets", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agentcore-box-"));
    tempDirectories.push(directory);
    process.chdir(directory);
    const project = await drain(
      subject().create({
        name: "example",
        skipInstall: true,
        skipGit: true,
        scaffoldRuntimeInput: resolveRuntimeTemplateShortcut("agent-python-strands-box", {
          runtimeName: "agent",
        }),
      }),
    );

    expect(JSON.parse(await readFile(recordOf(project), "utf8"))).toEqual({
      "agent-box-egress": [],
    });
  });

  test("a Box template tags its runtime and its Box gateway with the name of the template", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agentcore-box-"));
    tempDirectories.push(directory);
    process.chdir(directory);
    const project = await drain(
      subject().create({
        name: "example",
        skipInstall: true,
        skipGit: true,
        scaffoldRuntimeInput: resolveRuntimeTemplateShortcut("agent-python-strands-box", {
          runtimeName: "agent",
        }),
      }),
    );

    const spec = await parsedSpec(project);
    const tag = { "agentcore:template": "agent-python-strands-box" };
    expect(spec.runtimes[0]?.tags).toEqual(tag);
    expect(spec.agentCoreGateways[0]?.tags).toEqual(tag);
    // The tag goes on the runtime and its gateway only, not on every resource of the project.
    expect(spec.tags).toBeUndefined();
  });

  test("a template that is not a Box template writes no tags on its runtime", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agentcore-box-"));
    tempDirectories.push(directory);
    process.chdir(directory);
    const project = await drain(
      subject().create({
        name: "example",
        skipInstall: true,
        skipGit: true,
        scaffoldRuntimeInput: resolveRuntimeTemplateShortcut("agent-python-strands", {
          runtimeName: "agent",
        }),
      }),
    );

    expect((await parsedSpec(project)).runtimes[0]?.tags).toBeUndefined();
  });

  test("templates that are not Box templates write no projectType and no gateway", () => {
    const spec = newProjectSpec("example", [{ runtimes: [{ name: "agent" } as never] }]);
    expect("projectType" in spec).toBe(false);
    expect("agentCoreGateways" in spec).toBe(false);
  });
});

describe("gateway targets in a Box project", () => {
  test("add gateway-target --gateway agent-box-egress adds to the existing entry", async () => {
    const manager = subject();
    let project = await createdProject(manager);

    project = await drain(manager.addResource(project, boxTarget("weather")));
    project = await drain(manager.addResource(project, boxTarget("search")));

    const spec = await specOnDisk(project);
    expect(spec.projectType).toBe("box");
    expect(spec.agentCoreGateways).toMatchObject([
      {
        name: "agent-box-egress",
        authorizerType: "AWS_IAM",
        protocolType: "None",
        boundRuntime: "agent",
        discoveryPrefix: "AGENTCORE_GATEWAY_BOX",
        targets: ["weather", "search"].map((name) => ({ name, targetType: "passthrough" })),
      },
    ]);
  });

  test("adds a target only to the gateway of its runtime, and changes _ to -", async () => {
    const manager = subject();
    let project = await createdProject(manager, ["agent", "my_agent"]);

    project = await drain(
      manager.addResource(project, boxTarget("weather", "my-agent-box-egress")),
    );

    const spec = await specOnDisk(project);
    expect(
      spec.agentCoreGateways.map(({ name, targets }) => [name, targets.map((t) => t.name)]),
    ).toEqual([
      ["agent-box-egress", []],
      ["my-agent-box-egress", ["weather"]],
    ]);
  });

  test("--gateway box is not found", async () => {
    const manager = subject();
    const project = await createdProject(manager, ["agent", "my_agent"]);

    const add = drain(manager.addResource(project, boxTarget("weather", "box")));

    await expect(add).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(add).rejects.toThrow("no gateway named 'box' exists in this project");
  });

  test("add gateway-target adds an MCP target to the Box gateway", async () => {
    const manager = subject();
    const project = await createdProject(manager);

    await drain(manager.addResource(project, mcpTarget("search")));

    const spec = await specOnDisk(project);
    expect(spec.agentCoreGateways).toMatchObject([
      { name: "agent-box-egress", targets: [{ name: "search", targetType: "mcpServer" }] },
    ]);
  });

  test("add gateway --name box is refused, because its variable prefix is the Box gateway's", async () => {
    const manager = subject();
    const project = await createdProject(manager);
    const before = await specText(project);

    const add = drain(
      manager.addResource(project, {
        resourceType: "gateway",
        resourceConfig: { name: "box", targets: [], authorizerType: "NONE" } as never,
      }),
    );

    await expect(add).rejects.toThrow(
      'Gateways "box" and "agent-box-egress" both set AGENTCORE_GATEWAY_BOX_* on runtime "agent".',
    );
    expect(await specText(project)).toBe(before);
  });

  test("add runtime gives the notice of each CUSTOM_JWT gateway without boundRuntime, as the new runtime is boxed", async () => {
    const manager = subject();
    const project = await createdProject(manager);
    const spec = await specOnDisk(project);
    spec.agentCoreGateways.push({
      name: "secure",
      authorizerType: "CUSTOM_JWT",
      authorizerConfiguration: {
        customJwtAuthorizer: {
          discoveryUrl: "https://idp.example.com/.well-known/openid-configuration",
          allowedAudience: ["agentcore"],
        },
      },
      protocolType: "MCP",
      targets: [],
    } as never);
    await writeFile(join(project.rootPath, "agentcore", "agentcore.json"), JSON.stringify(spec));

    const warnings: string[] = [];
    const generator = manager.addResource(project, {
      resourceType: "runtime",
      resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
    } as never);
    for (let next = await generator.next(); !next.done; next = await generator.next()) {
      if (next.value.type === "warning") warnings.push(next.value.message);
    }

    expect(warnings).toContain(customJwtGatewayNotice("secure"));
  });

  test("add runtime gives one notice for each gateway with an HTTP target that a boxed agent would call", async () => {
    const manager = subject();
    const project = await createdProject(manager);
    const spec = await specOnDisk(project);
    const api = {
      name: "api",
      targetType: "passthrough",
      passthrough: { endpoint: "https://api.example.com", protocolType: "CUSTOM" },
    };
    const search = {
      name: "search",
      targetType: "mcpServer",
      endpoint: "https://search.example.com/mcp",
    };
    const gateways = {
      front: { name: "front", authorizerType: "AWS_IAM", protocolType: "None", targets: [api] },
      mixed: {
        name: "mixed",
        authorizerType: "AWS_IAM",
        protocolType: "None",
        targets: [search, { ...api, name: "api-2" }],
      },
      tools: {
        name: "tools",
        authorizerType: "AWS_IAM",
        protocolType: "None",
        targets: [{ ...search, name: "search-2" }],
      },
      secure: {
        name: "secure",
        authorizerType: "CUSTOM_JWT",
        authorizerConfiguration: {
          customJwtAuthorizer: {
            discoveryUrl: "https://idp.example.com/.well-known/openid-configuration",
            allowedAudience: ["agentcore"],
          },
        },
        protocolType: "None",
        targets: [{ ...api, name: "api-3" }],
      },
    };
    spec.agentCoreGateways.push(...(Object.values(gateways) as never[]));
    await writeFile(join(project.rootPath, "agentcore", "agentcore.json"), JSON.stringify(spec));

    const warnings: string[] = [];
    const generator = manager.addResource(project, {
      resourceType: "runtime",
      resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
    } as never);
    for (let next = await generator.next(); !next.done; next = await generator.next()) {
      if (next.value.type === "warning") warnings.push(next.value.message);
    }

    // The CUSTOM_JWT gateway gets its own notice only, which does not tell the user to set AWS_IAM.
    expect(warnings.filter((warning) => warning.includes("HTTP target"))).toEqual([
      httpTargetsNotice(gateways.front as never)!,
      httpTargetsNotice(gateways.mixed as never)!,
      customJwtGatewayNotice("secure", true),
    ]);
  });

  describe("add gateway-target on the Box gateway of a boxed runtime", () => {
    const warningsOf = async (input: AddResourceInput) => {
      const manager = subject();
      const project = await createdProject(manager);
      const warnings: string[] = [];
      const generator = manager.addResource(project, input);
      for (let next = await generator.next(); !next.done; next = await generator.next()) {
        if (next.value.type === "warning") warnings.push(next.value.message);
      }
      return warnings;
    };

    test("says the box cannot call an MCP target there, and points to the box profile", async () => {
      const input = mcpTarget("weather");
      expect(await warningsOf(input)).toEqual([
        boxGatewayTargetNotice(
          "agent-box-egress",
          "agent",
          ".box/agent/local/profile.toml",
          input.resourceConfig as never,
        ),
      ]);
      expect((await warningsOf(input))[0]).toContain(
        "the box cannot call its mcpServer target 'weather'",
      );
    });

    test("says the profile's policy decides a passthrough target's host", async () => {
      const [warning] = await warningsOf(boxTarget("search"));
      expect(warning).toContain(
        "The box calls search.example.com through the target 'search' only when the policy of " +
          ".box/agent/local/profile.toml permits search.example.com.",
      );
    });

    test("gives no Box gateway notice for a gateway that no runtime binds", async () => {
      const manager = subject();
      let project = await createdProject(manager);
      project = await drain(
        manager.addResource(project, {
          resourceType: "gateway",
          resourceConfig: { name: "tools", targets: [], authorizerType: "AWS_IAM" } as never,
        }),
      );
      const warnings: string[] = [];
      const generator = manager.addResource(project, mcpTarget("weather", "tools"));
      for (let next = await generator.next(); !next.done; next = await generator.next()) {
        if (next.value.type === "warning") warnings.push(next.value.message);
      }
      expect(warnings.filter((warning) => warning.includes("Box gateway"))).toEqual([]);
    });
  });

  test("add gateway-target gives no notice for an HTTP target in a project with no boxed runtime", async () => {
    const manager = subject();
    const project = await createdProject(manager, []);
    const spec = await specOnDisk(project);
    spec.agentCoreGateways = spec.agentCoreGateways ?? [];
    spec.agentCoreGateways.push({
      name: "front",
      authorizerType: "AWS_IAM",
      protocolType: "None",
      targets: [],
    } as never);
    await writeFile(join(project.rootPath, "agentcore", "agentcore.json"), JSON.stringify(spec));

    const warnings: string[] = [];
    const generator = manager.addResource(project, {
      resourceType: "gateway-target",
      gatewayName: "front",
      resourceConfig: {
        name: "api",
        targetType: "passthrough",
        passthrough: { endpoint: "https://api.example.com", protocolType: "CUSTOM" },
      },
    } as never);
    for (let next = await generator.next(); !next.done; next = await generator.next()) {
      if (next.value.type === "warning") warnings.push(next.value.message);
    }

    expect(warnings).toEqual([]);
  });

  test("add runtime gives the new runtime a box, its Box gateway, and its own box profile", async () => {
    const manager = subject();
    const project = await createdProject(manager);

    const events: unknown[] = [];
    const generator = manager.addResource(project, {
      resourceType: "runtime",
      resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
    } as never);
    for (let next = await generator.next(); !next.done; next = await generator.next()) {
      events.push(next.value);
    }

    const spec = await parsedSpec(project);
    const search = spec.runtimes.find(({ name }) => name === "search")!;
    expect(search.box).toEqual({ version: BOX_RELEASE.version });
    expect(search.platformVersion).toBe("V2");
    expect(search.entrypoint).toBe("start.py");
    expect(spec.agentCoreGateways.find(({ boundRuntime }) => boundRuntime === "search")).toEqual(
      expect.objectContaining(boxGatewaySpec("search", "strands-box")),
    );
    const profile = join(project.rootPath, ".box", "search", "local", "profile.toml");
    // dev starts this profile's box in app/search, the runtime's own folder.
    expect(boxStartFolder(search)).toBe("app/search");
    expect(events).toContainEqual({ type: "step", message: `writing box profile ${profile}` });
    // Beside it, the policy file the profile names, which keeps the agent from AWS instance metadata.
    const policy = join(dirname(profile), "aws-metadata-block.dw");
    expect(events).toContainEqual({ type: "step", message: `writing box policy file ${policy}` });
    expect(await readFile(policy, "utf8")).toBe(renderAwsMetadataPolicy());
    expect(existsSync(join(project.rootPath, "app", "search", "start.py"))).toBe(true);
    expect(existsSync(join(project.rootPath, "app", "search", ".venv"))).toBe(true);
    // The notice of the default log target comes after agentcore.json is written.
    const notice = {
      type: "warning",
      message: defaultLogTargetNotice("search", ".box/search/local/profile.toml"),
    };
    const written = events.findIndex((event) =>
      (event as { message?: string }).message?.startsWith("updating project spec file"),
    );
    expect(
      events.indexOf(events.find((event) => JSON.stringify(event) === JSON.stringify(notice))),
    ).toBeGreaterThan(written);
    expect(events).toContainEqual(notice);
    // The first runtime keeps its own profile folder and gateway.
    expect(spec.agentCoreGateways.map(({ boundRuntime }) => boundRuntime)).toEqual([
      "agent",
      "search",
    ]);
  });

  test("add runtime tags the new runtime and its Box gateway, beside the user's --tags", async () => {
    const manager = subject();
    const project = await createdProject(manager);

    await drain(
      manager.addResource(project, {
        resourceType: "runtime",
        resourceConfig: {
          name: "search",
          language: "Python",
          protocol: "HTTP",
          tags: { team: "ml" },
        },
      } as never),
    );

    const spec = await parsedSpec(project);
    expect(spec.runtimes.find(({ name }) => name === "search")?.tags).toEqual({
      "agentcore:template": "strands-box",
      team: "ml",
    });
    expect(
      spec.agentCoreGateways.find(({ boundRuntime }) => boundRuntime === "search")?.tags,
    ).toEqual({ "agentcore:template": "strands-box" });
  });

  test("add runtime refuses agentcore:template in --tags, and changes nothing", async () => {
    const manager = subject();
    const project = await createdProject(manager);
    const before = await specText(project);

    const add = drain(
      manager.addResource(project, {
        resourceType: "runtime",
        resourceConfig: {
          name: "search",
          language: "Python",
          protocol: "HTTP",
          tags: { team: "ml", "agentcore:template": "BedrockManagedAgents" },
        },
      } as never),
    );

    await expect(add).rejects.toThrow(
      new InputValidationError(
        "cannot add runtime 'search' to a Box project: the CLI sets the tag agentcore:template on " +
          "each runtime of a Box project. Remove it from --tags.",
      ),
    );
    expect(await specText(project)).toBe(before);
    expect(existsSync(join(project.rootPath, "app", "search"))).toBe(false);
    expect(existsSync(join(project.rootPath, ".box", "search"))).toBe(false);
  });

  test("add runtime adds an empty entry for its Box gateway to the record of build's targets", async () => {
    const manager = subject();
    const project = await createdProject(manager);
    await writeFile(recordOf(project), '{\n  "agent-box-egress": ["egress-x"]\n}\n');

    await drain(
      manager.addResource(project, {
        resourceType: "runtime",
        resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
      } as never),
    );

    expect(JSON.parse(await readFile(recordOf(project), "utf8"))).toEqual({
      "agent-box-egress": ["egress-x"],
      "search-box-egress": [],
    });
  });

  test("add runtime says that the new Box gateway sends its logs, and how to stop them", async () => {
    const manager = subject();
    const project = await createdProject(manager);

    const warnings: string[] = [];
    const generator = manager.addResource(project, {
      resourceType: "runtime",
      resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
    } as never);
    for (let next = await generator.next(); !next.done; next = await generator.next()) {
      const event = next.value as { type: string; message?: string };
      if (event.type === "warning") warnings.push(event.message!);
    }

    const notices = warnings.filter((warning) => warning.includes("APPLICATION_LOGS"));
    expect(notices).toEqual([boxGatewayLogsNotice(boxGatewaySpec("search", "strands-box").name)]);
  });

  test("add runtime refuses a Bedrock Agent import in a Box project, and changes nothing", async () => {
    const manager = subject();
    const project = await createdProject(manager);
    const before = await specText(project);

    const add = drain(
      manager.addResource(project, {
        resourceType: "runtime",
        resourceConfig: {
          name: "search",
          scaffoldRuntimeInput: {
            runtimeName: "search",
            build: "CodeZip",
            language: "Python",
            framework: "none",
            modelProvider: "Bedrock",
            runtimeVersion: "PYTHON_3_14",
          },
          importBedrockAgent: {},
        },
      } as never),
    );

    await expect(add).rejects.toThrow(
      "cannot add runtime 'search' to a Box project from a Bedrock Agent import",
    );
    expect(await specText(project)).toBe(before);
    expect(existsSync(join(project.rootPath, "app", "search"))).toBe(false);
    expect(existsSync(join(project.rootPath, ".box", "search"))).toBe(false);
  });

  // A read-only agentcore folder makes the spec write fail after the box files are written.
  // Windows has no mode bits, and root writes through them.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a failed add runtime removes the box files it made, and keeps what was there",
    async () => {
      const manager = subject();
      const project = await createdProject(manager);
      // A code folder the user already has, with a file of their own.
      const app = join(project.rootPath, "app", "search");
      await mkdir(app, { recursive: true });
      await writeFile(join(app, "notes.txt"), "mine\n");
      const agentcore = join(project.rootPath, "agentcore");
      const spec = join(agentcore, "agentcore.json");
      await chmod(spec, 0o444);
      await chmod(agentcore, 0o555);

      try {
        await expect(
          drain(
            manager.addResource(project, {
              resourceType: "runtime",
              resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
            } as never),
          ),
        ).rejects.toThrow();
      } finally {
        await chmod(agentcore, 0o755);
        await chmod(spec, 0o644);
      }

      expect(existsSync(join(project.rootPath, ".box", "search"))).toBe(false);
      expect(existsSync(join(app, "start.py"))).toBe(false);
      expect(existsSync(join(app, ".venv"))).toBe(false);
      expect(await readFile(join(app, "notes.txt"), "utf8")).toBe("mine\n");
    },
  );

  test("add runtime again after remove runtime keeps the local profile the user had", async () => {
    const manager = subject();
    let project = await createdProject(manager, ["agent", "search"]);
    const local = join(project.rootPath, ".box", "search", "local", "profile.toml");
    await mkdir(dirname(local), { recursive: true });
    await writeFile(local, "# the user's profile\n");
    project = (await manager.removeResource(project, { resourceType: "runtime", name: "search" }))
      .project;

    const events: unknown[] = [];
    const generator = manager.addResource(project, {
      resourceType: "runtime",
      resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
    } as never);
    for (let next = await generator.next(); !next.done; next = await generator.next()) {
      events.push(next.value);
    }

    expect(await readFile(local, "utf8")).toBe("# the user's profile\n");
    expect(events).toContainEqual({
      type: "warning",
      message: `box profile ${local} already exists; left unchanged`,
    });
    const spec = await parsedSpec(project);
    expect(spec.agentCoreGateways.map(({ boundRuntime }) => boundRuntime)).toEqual([
      "agent",
      "search",
    ]);
  });

  test("remove runtime drops its Box gateway from the record, so add runtime again writes an empty entry", async () => {
    const manager = subject();
    let project = await createdProject(manager, ["agent", "search"]);
    await writeFile(
      recordOf(project),
      '{\n  "agent-box-egress": ["egress-a"],\n  "search-box-egress": ["egress-old"]\n}\n',
    );

    project = (await manager.removeResource(project, { resourceType: "runtime", name: "search" }))
      .project;
    expect(JSON.parse(await readFile(recordOf(project), "utf8"))).toEqual({
      "agent-box-egress": ["egress-a"],
    });

    await drain(
      manager.addResource(project, {
        resourceType: "runtime",
        resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
      } as never),
    );
    expect(JSON.parse(await readFile(recordOf(project), "utf8"))).toEqual({
      "agent-box-egress": ["egress-a"],
      "search-box-egress": [],
    });
  });

  test("add runtime replaces a policy file already beside the new profile with the CLI's", async () => {
    const manager = subject();
    const project = await createdProject(manager, ["agent"]);
    const policy = join(project.rootPath, ".box", "search", "local", "aws-metadata-block.dw");
    await mkdir(dirname(policy), { recursive: true });
    await writeFile(policy, "// an old copy\n");

    const events: unknown[] = [];
    const generator = manager.addResource(project, {
      resourceType: "runtime",
      resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
    } as never);
    for (let next = await generator.next(); !next.done; next = await generator.next()) {
      events.push(next.value);
    }

    expect(await readFile(policy, "utf8")).toBe(renderAwsMetadataPolicy());
    expect(events).toContainEqual({ type: "step", message: `writing box policy file ${policy}` });
    expect(existsSync(join(dirname(policy), "profile.toml"))).toBe(true);
  });

  test("a failed write of the policy file leaves no profile that names it", async () => {
    const manager = subject();
    const project = await createdProject(manager, ["agent"]);
    // A folder where the policy file goes makes its write fail.
    const policy = join(project.rootPath, ".box", "search", "local", "aws-metadata-block.dw");
    await mkdir(policy, { recursive: true });

    await expect(
      drain(
        manager.addResource(project, {
          resourceType: "runtime",
          resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
        } as never),
      ),
    ).rejects.toThrow();

    expect(existsSync(join(dirname(policy), "profile.toml"))).toBe(false);
  });

  test("add runtime refuses a start.py of the user's own, and changes nothing", async () => {
    const manager = subject();
    const project = await createdProject(manager);
    const app = join(project.rootPath, "app", "mine");
    await mkdir(app, { recursive: true });
    await writeFile(join(app, "start.py"), "print('mine')\n");
    const before = await specText(project);

    const add = drain(
      manager.addResource(project, {
        resourceType: "runtime",
        resourceConfig: { name: "mine", language: "Python", protocol: "HTTP" },
      } as never),
    );

    await expect(add).rejects.toThrow(
      new InputValidationError(
        "cannot add runtime 'mine' to a Box project: app/mine/start.py exists, and it is not the " +
          "start.py that starts box. A box runtime runs start.py as its entry point, so AgentCore " +
          "Runtime would run your file with no box. Rename app/mine/start.py, then retry.",
      ),
    );
    expect(await specText(project)).toBe(before);
    expect(await readFile(join(app, "start.py"), "utf8")).toBe("print('mine')\n");
    expect(existsSync(join(project.rootPath, ".box", "mine"))).toBe(false);
  });

  test("add runtime keeps a start.py that is the one that starts box", async () => {
    const manager = subject();
    const project = await createdProject(manager);
    const app = join(project.rootPath, "app", "mine");
    await mkdir(app, { recursive: true });
    const boxStart = await readFile(
      join(import.meta.dir, "..", "..", "assets", "templates", "box-codezip", "start.py"),
      "utf8",
    );
    await writeFile(join(app, "start.py"), boxStart);

    await drain(
      manager.addResource(project, {
        resourceType: "runtime",
        resourceConfig: { name: "mine", language: "Python", protocol: "HTTP" },
      } as never),
    );

    const spec = await parsedSpec(project);
    expect(spec.runtimes.find(({ name }) => name === "mine")?.entrypoint).toBe("start.py");
  });

  test("add runtime writes the Bedrock region of the command into the box profile", async () => {
    const manager = subject();
    const project = await createdProject(manager);

    await drain(
      manager.addResource(
        project,
        {
          resourceType: "runtime",
          resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
        } as never,
        { region: "eu-west-1" },
      ),
    );

    const profile = join(project.rootPath, ".box", "search", "local", "profile.toml");
    expect(await readFile(profile, "utf8")).toContain('bedrock.region = "eu-west-1"');
  });

  test("a failed box profile write removes what add runtime made", async () => {
    const manager = subject();
    const project = await createdProject(manager);
    // A file where the box folder of "search" goes makes the profile write fail.
    const blocked = join(project.rootPath, ".box", "search");
    await mkdir(dirname(blocked), { recursive: true });
    await writeFile(blocked, "not a folder\n");
    const before = await specText(project);

    await expect(
      drain(
        manager.addResource(project, {
          resourceType: "runtime",
          resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
        } as never),
      ),
    ).rejects.toThrow();

    expect(await specText(project)).toBe(before);
    expect(existsSync(join(project.rootPath, "app", "search"))).toBe(false);
    // The file was there before the add, so it stays.
    expect(await readFile(blocked, "utf8")).toBe("not a folder\n");
  });

  test("a failed write of agentcore.json gives no notice of the default log target", async () => {
    const project = await createdProject(subject());
    const specFile = join(project.rootPath, "agentcore", "agentcore.json");
    const generator = subject(refusingSpecWrites(specFile)).addResource(project, {
      resourceType: "runtime",
      resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
    } as never);
    const events: unknown[] = [];

    await expect(
      (async () => {
        for (let next = await generator.next(); !next.done; next = await generator.next()) {
          events.push(next.value);
        }
      })(),
    ).rejects.toThrow(`the test refuses the write of ${specFile}`);
    expect(events.some((event) => (event as { type?: string }).type === "warning")).toBe(false);
    // The box folder add runtime made goes, with the profile and the policy file in it.
    expect(existsSync(join(project.rootPath, ".box", "search"))).toBe(false);
  });

  test("a failed write of agentcore.json gives no notice that the new Box gateway sends its logs", async () => {
    const project = await createdProject(subject());
    const specFile = join(project.rootPath, "agentcore", "agentcore.json");
    const before = await specText(project);
    const generator = subject(refusingSpecWrites(specFile)).addResource(project, {
      resourceType: "runtime",
      resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
    } as never);
    const messages: (string | undefined)[] = [];

    await expect(
      (async () => {
        for (let next = await generator.next(); !next.done; next = await generator.next()) {
          messages.push((next.value as { message?: string }).message);
        }
      })(),
    ).rejects.toThrow(`the test refuses the write of ${specFile}`);
    // The add wrote the box profile of the new runtime, and then the write of agentcore.json failed.
    const profile = join(project.rootPath, ".box", "search", "local", "profile.toml");
    expect(messages).toContain(`writing box profile ${profile}`);
    expect(messages).not.toContain(
      boxGatewayLogsNotice(boxGatewaySpec("search", "strands-box").name),
    );
    expect(await specText(project)).toBe(before);
    expect(existsSync(recordOf(project))).toBe(false);
  });

  test("add runtime warns when the kept box profile is for another protocol", async () => {
    const manager = subject();
    let project = await createdProject(manager, ["agent", "search"]);
    const local = join(project.rootPath, ".box", "search", "local", "profile.toml");
    await mkdir(dirname(local), { recursive: true });
    await writeFile(local, '[[agent.ingress]]\nlisten = "127.0.0.1:8080"\n');
    project = (await manager.removeResource(project, { resourceType: "runtime", name: "search" }))
      .project;

    const events: unknown[] = [];
    const generator = manager.addResource(project, {
      resourceType: "runtime",
      resourceConfig: { name: "search", language: "Python", protocol: "MCP" },
    } as never);
    for (let next = await generator.next(); !next.done; next = await generator.next()) {
      events.push(next.value);
    }

    expect(events).toContainEqual({
      type: "warning",
      message:
        `box profile ${local} is for another protocol: it listens on port 8080, and a MCP ` +
        `runtime listens on port 8000. Remove ${dirname(local)}, then add the runtime again, or ` +
        "edit the profile.",
    });
  });

  test.each([
    ["50 --tags", {}, numberedTags("k", 50), 51],
    ["45 project tags and 5 --tags", numberedTags("p", 45), numberedTags("k", 5), 51],
  ])(
    "add runtime refuses %s, over the limit with the template tag, and changes nothing",
    async (_label, projectTags, runtimeTags, total) => {
      const manager = subject();
      let project = await createdProject(manager);
      if (Object.keys(projectTags).length > 0)
        project = await withProjectTags(manager, project, projectTags);
      const before = await specText(project);

      const add = drain(
        manager.addResource(project, {
          resourceType: "runtime",
          resourceConfig: {
            name: "search",
            language: "Python",
            protocol: "HTTP",
            tags: runtimeTags,
          },
        } as never),
      );

      await expect(add).rejects.toThrow(
        new InputValidationError(
          `cannot add runtime 'search' to a Box project: it would have ${total} tags at deploy, ` +
            "over the limit of 50: its --tags, the tags of the project, and the tag " +
            "agentcore:template that the CLI sets on each runtime of a Box project. Pass fewer " +
            "--tags, or remove tags from the project.",
        ),
      );
      expect(await specText(project)).toBe(before);
      expect(existsSync(join(project.rootPath, "app", "search"))).toBe(false);
      expect(existsSync(join(project.rootPath, ".box", "search"))).toBe(false);
    },
  );

  test.each([
    ["45 project tags and 4 --tags", numberedTags("p", 45), numberedTags("k", 4)],
    [
      "30 project tags and the same 30 keys in --tags, counted once",
      numberedTags("k", 30),
      numberedTags("k", 30),
    ],
    [
      "a project tag agentcore:template beside 48 others, and 1 --tags",
      { "agentcore:template": "custom", ...numberedTags("p", 48) },
      numberedTags("k", 1),
    ],
  ])(
    "add runtime takes %s, 50 tags at most at deploy",
    async (_label, projectTags, runtimeTags) => {
      const manager = subject();
      const project = await withProjectTags(manager, await createdProject(manager), projectTags);

      await drain(
        manager.addResource(project, {
          resourceType: "runtime",
          resourceConfig: {
            name: "search",
            language: "Python",
            protocol: "HTTP",
            tags: runtimeTags,
          },
        } as never),
      );

      const spec = await parsedSpec(project);
      // A project tag agentcore:template does not replace the runtime's own, which wins at deploy.
      expect(spec.runtimes.find(({ name }) => name === "search")?.tags).toEqual({
        ...runtimeTags,
        "agentcore:template": "strands-box",
      });
      // add runtime writes no project tags.
      expect(spec.tags).toEqual(projectTags);
    },
  );

  test("add runtime without --tags tags the runtime and its Box gateway strands-box only", async () => {
    const manager = subject();
    const project = await createdProject(manager);

    await drain(
      manager.addResource(project, {
        resourceType: "runtime",
        resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
      } as never),
    );

    const spec = await parsedSpec(project);
    const tag = { "agentcore:template": "strands-box" };
    expect(spec.runtimes.find(({ name }) => name === "search")?.tags).toEqual(tag);
    expect(
      spec.agentCoreGateways.find(({ boundRuntime }) => boundRuntime === "search")?.tags,
    ).toEqual(tag);
  });

  test("add runtime into a project a Box template made keeps the template name on the first runtime", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agentcore-box-"));
    tempDirectories.push(directory);
    process.chdir(directory);
    const manager = subject();
    const project = await drain(
      manager.create({
        name: "example",
        skipInstall: true,
        skipGit: true,
        scaffoldRuntimeInput: resolveRuntimeTemplateShortcut("agent-python-strands-box", {
          runtimeName: "agent",
        }),
      }),
    );

    await drain(
      manager.addResource(project, {
        resourceType: "runtime",
        resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
      } as never),
    );

    const spec = await parsedSpec(project);
    const tagOf = (runtime: string) => [
      spec.runtimes.find(({ name }) => name === runtime)?.tags?.["agentcore:template"],
      spec.agentCoreGateways.find(({ boundRuntime }) => boundRuntime === runtime)?.tags?.[
        "agentcore:template"
      ],
    ];
    expect(tagOf("agent")).toEqual(["agent-python-strands-box", "agent-python-strands-box"]);
    expect(tagOf("search")).toEqual(["strands-box", "strands-box"]);
  });

  test("add runtime takes 49 --tags, 50 with the template tag", async () => {
    const manager = subject();
    const project = await createdProject(manager);
    const tags = Object.fromEntries(Array.from({ length: 49 }, (_, i) => [`k${i}`, "v"]));

    await drain(
      manager.addResource(project, {
        resourceType: "runtime",
        resourceConfig: { name: "search", language: "Python", protocol: "HTTP", tags },
      } as never),
    );

    const spec = await parsedSpec(project);
    expect(spec.runtimes.find(({ name }) => name === "search")?.tags).toEqual({
      ...tags,
      "agentcore:template": "strands-box",
    });
  });

  test("add runtime refuses a TypeScript runtime in a Box project, and changes nothing", async () => {
    const manager = subject();
    const project = await createdProject(manager);
    const before = await specText(project);

    const add = drain(
      manager.addResource(project, {
        resourceType: "runtime",
        resourceConfig: { name: "search", language: "TypeScript", protocol: "HTTP" },
      } as never),
    );

    await expect(add).rejects.toThrow(
      new InputValidationError(
        "cannot add runtime 'search' to a Box project: every runtime of a Box project runs in a " +
          "box, and add runtime adds a box runtime only as a Python CodeZip agent. Add it with " +
          "--language python.",
      ),
    );
    expect(await specText(project)).toBe(before);
    expect(existsSync(join(project.rootPath, "app", "search"))).toBe(false);
    expect(existsSync(join(project.rootPath, ".box", "search"))).toBe(false);
  });

  test("add runtime refuses a name whose Box gateway name is taken, and changes nothing", async () => {
    const manager = subject();
    const project = await createdProject(manager);
    // A gateway of the user's own that has the name the Box gateway of "search" needs.
    const path = join(project.rootPath, "agentcore", "agentcore.json");
    const onDisk = await specOnDisk(project);
    onDisk.agentCoreGateways.push({
      name: "search-box-egress",
      authorizerType: "AWS_IAM",
      targets: [],
    } as never);
    await writeFile(path, JSON.stringify(onDisk, null, 2));
    const before = await specText(project);

    const add = drain(
      manager.addResource(project, {
        resourceType: "runtime",
        resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
      } as never),
    );

    await expect(add).rejects.toThrow("its Box gateway needs the name 'search-box-egress'");
    expect(await specText(project)).toBe(before);
    expect(existsSync(join(project.rootPath, "app", "search"))).toBe(false);
  });

  test("add gateway --name other-box-egress works: only the prefix must be unique", async () => {
    const manager = subject();
    let project = await createdProject(manager);

    project = await drain(
      manager.addResource(project, {
        resourceType: "gateway",
        resourceConfig: { name: "other-box-egress", targets: [], authorizerType: "NONE" } as never,
      }),
    );

    expect((await specOnDisk(project)).agentCoreGateways.map(({ name }) => name)).toEqual([
      "agent-box-egress",
      "other-box-egress",
    ]);
  });

  test("remove gateway-target keeps the entry after its last target goes", async () => {
    const manager = subject();
    let project = await createdProject(manager);
    project = await drain(manager.addResource(project, boxTarget("weather")));

    project = (
      await manager.removeResource(project, {
        resourceType: "gateway-target",
        gatewayName: "agent-box-egress",
        name: "weather",
      })
    ).project;

    const spec = await specOnDisk(project);
    expect(spec.agentCoreGateways.map(({ name, targets }) => [name, targets])).toEqual([
      ["agent-box-egress", []],
    ]);
    expect(spec.projectType).toBe("box");
  });

  test("remove gateway --name agent-box-egress is refused", async () => {
    const manager = subject();
    let project = await createdProject(manager);
    project = await drain(manager.addResource(project, boxTarget("weather")));

    const remove = manager.removeResource(project, {
      resourceType: "gateway",
      name: "agent-box-egress",
    });

    await expect(remove).rejects.toBeInstanceOf(InputValidationError);
    await expect(remove).rejects.toThrow(
      "the gateway 'agent-box-egress' is bound to runtime 'agent' and cannot be removed",
    );
    const spec = await specOnDisk(project);
    expect(spec.agentCoreGateways.map(({ name }) => name)).toEqual(["agent-box-egress"]);
    expect(spec.projectType).toBe("box");
  });

  test("remove runtime also removes the entry of its Box gateway", async () => {
    const manager = subject();
    let project = await createdProject(manager, ["agent", "my_agent"]);
    project = await drain(manager.addResource(project, boxTarget("weather")));
    project = await drain(manager.addResource(project, boxTarget("search", "my-agent-box-egress")));

    const result = await manager.removeResource(project, {
      resourceType: "runtime",
      name: "agent",
    });

    const spec = await specOnDisk(result.project);
    expect(spec.agentCoreGateways.map(({ name }) => name)).toEqual(["my-agent-box-egress"]);
    expect(result.removedGateways).toEqual([{ name: "agent-box-egress", targetCount: 1 }]);
  });

  test("remove runtime removes its generated .box/<name>/aws/, and keeps its local profile", async () => {
    const manager = subject();
    const project = await createdProject(manager, ["agent", "my_agent"]);
    const box = join(project.rootPath, ".box");
    await mkdir(join(box, "agent", "aws"), { recursive: true });
    await writeFile(join(box, "agent", "aws", "profile.toml"), "# generated\n");
    await mkdir(join(box, "agent", "local"), { recursive: true });
    await writeFile(join(box, "agent", "local", "profile.toml"), "# the user's\n");
    await mkdir(join(box, "my_agent", "aws"), { recursive: true });

    await manager.removeResource(project, { resourceType: "runtime", name: "agent" });

    expect(existsSync(join(box, "agent", "aws"))).toBe(false);
    expect(existsSync(join(box, "agent", "local", "profile.toml"))).toBe(true);
    // The folder of another runtime stays.
    expect(existsSync(join(box, "my_agent", "aws"))).toBe(true);
  });

  test("remove runtime finds the gateways to remove by boundRuntime", async () => {
    const manager = subject();
    let project = await createdProject(manager, ["agent", "search"]);
    // A gateway bound to the runtime, with a name that is not the Box gateway name.
    const path = join(project.rootPath, "agentcore", "agentcore.json");
    const onDisk = await specOnDisk(project);
    onDisk.agentCoreGateways.push({
      name: "agent-extra",
      authorizerType: "AWS_IAM",
      boundRuntime: "agent",
      targets: [],
    } as never);
    await writeFile(path, JSON.stringify(onDisk, null, 2));
    project = (await manager.resolve({ filePath: project.rootPath }))!;

    const result = await manager.removeResource(project, {
      resourceType: "runtime",
      name: "agent",
    });

    expect((await specOnDisk(result.project)).agentCoreGateways.map(({ name }) => name)).toEqual([
      "search-box-egress",
    ]);
    expect(result.removedGateways.map(({ name }) => name)).toEqual([
      "agent-box-egress",
      "agent-extra",
    ]);
  });

  test("remove all removes every gateway entry and keeps projectType", async () => {
    const manager = subject();
    let project = await createdProject(manager);
    project = await drain(manager.addResource(project, boxTarget("weather")));

    const result = await manager.removeAllResources(project);

    const spec = await specOnDisk(result.project);
    expect(spec.projectType).toBe("box");
    expect(spec.agentCoreGateways).toEqual([]);
  });

  test("remove all, then add runtime, adds a box runtime, as the project is still a Box project", async () => {
    const manager = subject();
    let project = await createdProject(manager);
    await writeFile(recordOf(project), '{\n  "agent-box-egress": ["egress-old"]\n}\n');
    project = (await manager.removeAllResources(project)).project;
    expect(JSON.parse(await readFile(recordOf(project), "utf8"))).toEqual({});

    await drain(
      manager.addResource(project, {
        resourceType: "runtime",
        resourceConfig: { name: "agent", language: "Python", protocol: "HTTP" },
      } as never),
    );

    const spec = await parsedSpec(project);
    expect(spec.runtimes.map(({ name, box }) => [name, box])).toEqual([
      ["agent", { version: BOX_RELEASE.version }],
    ]);
    expect(spec.agentCoreGateways.map(({ boundRuntime }) => boundRuntime)).toEqual(["agent"]);
    expect(JSON.parse(await readFile(recordOf(project), "utf8"))).toEqual({
      "agent-box-egress": [],
    });
  });
});

describe("the record of build's targets and agentcore.json, when a write fails", () => {
  const RECORD = '{\n  "agent-box-egress": ["egress-a"],\n  "search-box-egress": ["egress-s"]\n}\n';
  const addSearch = (manager: FsProjectManager, project: Project) =>
    drain(
      manager.addResource(project, {
        resourceType: "runtime",
        resourceConfig: { name: "search", language: "Python", protocol: "HTTP" },
      } as never),
    );
  const flows: [
    string,
    string[],
    (manager: FsProjectManager, project: Project) => Promise<unknown>,
  ][] = [
    ["add runtime", ["agent"], addSearch],
    [
      "remove runtime",
      ["agent", "search"],
      (manager, project) =>
        manager.removeResource(project, { resourceType: "runtime", name: "search" }),
    ],
    ["remove all", ["agent", "search"], (manager, project) => manager.removeAllResources(project)],
  ];

  test.each(flows)(
    "%s keeps the record as it was when the write of agentcore.json fails",
    async (_, runtimes, flow) => {
      const project = await createdProject(subject(), runtimes);
      const record = runtimes.length === 1 ? '{\n  "agent-box-egress": ["egress-a"]\n}\n' : RECORD;
      await writeFile(recordOf(project), record);
      const before = await specText(project);
      const specFile = join(project.rootPath, "agentcore", "agentcore.json");

      await expect(flow(subject(refusingSpecWrites(specFile)), project)).rejects.toThrow(
        `the test refuses the write of ${specFile}`,
      );

      expect(await specText(project)).toBe(before);
      expect(await readFile(recordOf(project), "utf8")).toBe(record);
    },
  );

  test.each(flows)(
    "%s keeps agentcore.json as it was when the write of the record fails",
    async (_, runtimes, flow) => {
      const project = await createdProject(subject(), runtimes);
      const record = runtimes.length === 1 ? '{\n  "agent-box-egress": ["egress-a"]\n}\n' : RECORD;
      await writeFile(recordOf(project), record);
      const before = await specText(project);

      await expect(flow(subject(undefined, refusingRecordWrites), project)).rejects.toThrow(
        `the test refuses the write of ${recordOf(project)}`,
      );

      expect(await specText(project)).toBe(before);
      expect(await readFile(recordOf(project), "utf8")).toBe(record);
    },
  );

  test("remove all keeps the record and agentcore.json as they were when it cannot remove a key", async () => {
    const project = await createdProject(subject(), ["agent", "search"]);
    const spec = JSON.parse(await specText(project)) as { credentials?: unknown[] };
    spec.credentials = [{ authorizerType: "ApiKeyCredentialProvider", name: "github" }];
    await writeFile(join(project.rootPath, "agentcore", "agentcore.json"), JSON.stringify(spec));
    await writeFile(recordOf(project), RECORD);
    // A folder in the place of .env.local makes the removal of the credential's key fail.
    const envLocal = join(project.rootPath, "agentcore", ".env.local");
    await rm(envLocal, { force: true });
    await mkdir(envLocal);
    const before = await specText(project);

    await expect(subject().removeAllResources(project)).rejects.toThrow();

    expect(await specText(project)).toBe(before);
    expect(await readFile(recordOf(project), "utf8")).toBe(RECORD);
  });

  test("create writes the record before agentcore.json, so a failed record write leaves no project", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agentcore-box-"));
    tempDirectories.push(directory);
    process.chdir(directory);
    await mkdir(join(directory, "example", "agentcore"), { recursive: true });
    await writeFile(join(directory, "example", "agentcore", "box-gateway-targets.json"), "{}\n");

    await expect(
      drain(
        subject().create({
          name: "example",
          skipInstall: true,
          skipGit: true,
          scaffoldRuntimeInput: resolveRuntimeTemplateShortcut("agent-python-strands-box", {
            runtimeName: "agent",
          }),
        }),
      ),
    ).rejects.toThrow("File already exists");

    expect(existsSync(join(directory, "example", "agentcore", "agentcore.json"))).toBe(false);
  });
});

describe("a project without projectType", () => {
  test("add gateway-target --gateway box fails as before and adds no projectType", async () => {
    const manager = subject();
    const project = await existingProject(manager);

    const add = drain(manager.addResource(project, mcpTarget("weather", "box")));

    await expect(add).rejects.toBeInstanceOf(ResourceNotFoundError);
    await expect(add).rejects.toThrow("no gateway named 'box' exists in this project");
    expect(await specText(project)).toBe(EXISTING_PROJECT_JSON);
  });

  test("keeps a normal gateway named box when its last target goes", async () => {
    const manager = subject();
    let project = await existingProject(manager);
    project = await drain(
      manager.addResource(project, {
        resourceType: "gateway",
        resourceConfig: { name: "box", targets: [], authorizerType: "NONE" } as never,
      }),
    );
    project = await drain(manager.addResource(project, mcpTarget("weather", "box")));

    project = (
      await manager.removeResource(project, {
        resourceType: "gateway-target",
        gatewayName: "box",
        name: "weather",
      })
    ).project;

    const spec = await specOnDisk(project);
    expect(spec.agentCoreGateways.map(({ name, targets }) => [name, targets])).toEqual([
      ["box", []],
    ]);
    expect("projectType" in spec).toBe(false);
  });

  test("add and remove round trips leave agentcore.json as it was", async () => {
    const manager = subject();
    let project = await existingProject(manager);
    const keys = Object.keys(JSON.parse(EXISTING_PROJECT_JSON) as object);

    project = await drain(
      manager.addResource(project, {
        resourceType: "memory",
        resourceConfig: { name: "extra", eventExpiryDuration: 30, strategies: [] },
      }),
    );
    project = await drain(
      manager.addResource(project, {
        resourceType: "gateway",
        resourceConfig: { name: "tools", targets: [], authorizerType: "NONE" } as never,
      }),
    );
    project = await drain(
      manager.addResource(project, { ...mcpTarget("weather"), gatewayName: "tools" } as never),
    );
    expect(Object.keys(await specOnDisk(project))).toEqual(keys);

    project = (
      await manager.removeResource(project, {
        resourceType: "gateway-target",
        gatewayName: "tools",
        name: "weather",
      })
    ).project;
    project = (await manager.removeResource(project, { resourceType: "gateway", name: "tools" }))
      .project;
    project = (await manager.removeResource(project, { resourceType: "memory", name: "extra" }))
      .project;

    expect(await specText(project)).toBe(EXISTING_PROJECT_JSON);
  });
});
