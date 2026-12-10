import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeMigrationState } from "../../core/project/migrate/journal";
import type { DeployBackendInput, ProjectBackend } from "../../core/project";
import { DEFAULT_GLOBAL_CONFIG } from "../../globalConfig";
import { CommandRunMetricEventKey, GlobalConfigAccessorKey, type Context } from "../../router";
import {
  assertMetricEmitted,
  cleanupScreens,
  flatFrame,
  getTestTelemetryClient,
  initProject,
  inProjectContext,
  inTempDirectory,
  renderScreen,
  TestCoreClient,
  TestGlobalConfigAccessor,
  waitFor,
  waitForFlatText,
  waitForText,
} from "../../testing";
import type { DeployResult, Project, ProjectEvent } from "./types";
import { ProjectKey } from "../../router";
import { RegionKey } from "../keys";
import { TuiHandoffKey } from "../../tui/handoff";

// The build and deploy screens run the same ProjectManager generators the
// commands run, so these tests stub the backend exactly as the handler tests
// do and assert the same steps come out — through the TaskList this time.

const EVENTS: ProjectEvent[] = [
  { type: "step", message: "synthesizing CloudFormation templates" },
  { type: "output", line: "cdk synth: 3 stacks" },
  { type: "step", message: "Deploying stack" },
  { type: "output", line: "CREATE_IN_PROGRESS | AWS::IAM::Role" },
];

type FakeBackendOptions = {
  events?: ProjectEvent[];
  failure?: Error;
  result?: DeployResult;
};

function fakeBackend(options: FakeBackendOptions = {}) {
  const deploys: { project: Project; input: DeployBackendInput; confirmed?: boolean }[] = [];
  const builds: Parameters<ProjectBackend["build"]>[1][] = [];
  const backend: ProjectBackend = {
    async *build(_project, input) {
      builds.push(input);
      yield* options.events ?? EVENTS;
      if (options.failure) throw options.failure;
    },
    async *deploy(project, input) {
      const call: (typeof deploys)[number] = { project, input };
      deploys.push(call);
      call.confirmed = await input.confirmTeardown({
        projectName: project.name,
        targetName: input.target.name,
        resourceDescription: "the stack",
        account: input.target.account,
        region: input.target.region,
      });
      yield* options.events ?? EVENTS;
      if (options.failure) throw options.failure;
      return options.result ?? { outputs: { RuntimeArn: "arn:runtime" } };
    },
    async resolveProjectResources() {
      return [];
    },
    async resolveDeployedResources() {
      return [];
    },
  };
  return { backend, deploys, builds };
}

/** The global config accessor the TUI's command context carries, with dependency management off. */
function optedOut(ctx: Context): Context {
  return ctx.withValue(
    GlobalConfigAccessorKey,
    new TestGlobalConfigAccessor({
      initialConfigData: { ...DEFAULT_GLOBAL_CONFIG, disableDependencyManagement: true },
    }),
  );
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(cleanupScreens);
afterEach(() => Promise.all(cleanups.splice(0).map((cleanup) => cleanup())));

/** Scaffolds project 'orders' with a default target and cds into it. */
const STAGING = { name: "staging", account: "444455556666", region: "eu-west-1" } as const;

async function inProject(
  core: TestCoreClient,
  options: { empty?: boolean; targets?: boolean; staging?: boolean } = {},
): Promise<string> {
  const { projectRoot, cleanup } = await initProject({
    name: "orders",
    flags: ["--template", "agent-python-minimal"],
    core,
  });
  cleanups.push(cleanup);
  if (options.targets !== false) {
    await writeFile(
      join(projectRoot, "agentcore", "aws-targets.json"),
      JSON.stringify([
        { name: "default", account: "111122223333", region: "us-east-1" },
        ...(options.staging ? [STAGING] : []),
      ]),
    );
  }
  if (options.empty) {
    // What `remove --all` leaves: the up-front signal the deploy asks about.
    await writeFile(
      join(projectRoot, "agentcore", "agentcore.json"),
      JSON.stringify({ name: "orders", version: 2 }),
    );
  }
  return projectRoot;
}

test.each(["build", "deploy"])(
  "the %s screen shows legacy dependency guidance without starting backend work",
  async (command) => {
    const { backend, deploys } = fakeBackend();
    const core = new TestCoreClient({ backends: { CDK: backend } });
    const projectRoot = await inProject(core);
    await writeFile(
      join(projectRoot, "agentcore", "agentcore.json"),
      JSON.stringify({ name: "orders", version: 1 }),
    );
    await writeFile(
      join(projectRoot, "agentcore", "cdk", "package.json"),
      JSON.stringify({ dependencies: { "@aws/agentcore-cdk": "^0.1.0-alpha.19" } }),
    );
    const r = renderScreen(`/agentcore/${command}`, { core });

    await waitForFlatText(r.lastFrame, "npx @aws/agentcore@0 deploy");

    expect(flatFrame(r.lastFrame)).toContain("CDK dependencies are older than v0.24.2");
    expect(r.frames.some((frame) => frame.includes("synthesizing CloudFormation templates"))).toBe(
      false,
    );
    expect(deploys).toEqual([]);
    expect(core.projectCommands).toEqual([]);
    r.unmount();
  },
);

describe("project build screen", () => {
  test("starts at once, renders the backend's steps as the CLI does, then the CLI's own success line", async () => {
    const { backend } = fakeBackend();
    const core = new TestCoreClient({ backends: { CDK: backend } });
    await inProject(core);
    const r = renderScreen("/agentcore/build", { core });

    // Both steps settle to ✓, as the inline TaskList leaves them on the
    // command line; the finished steps' output tails collapse.
    await waitForText(r.lastFrame, "✔ built project 'orders'");
    const frame = r.lastFrame()!;
    expect(frame).toContain("agentcore → build");
    // No frame — not even the first — advertised a question.
    expect(r.frames.some((painted) => painted.includes("(y/N)") || painted.includes("y/n"))).toBe(
      false,
    );
    expect(frame).toContain("✓ synthesizing CloudFormation templates");
    expect(frame).toContain("✓ Deploying stack");
    expect(frame).not.toContain("cdk synth");
    expect(frame).toContain("agentcore deploy");

    // Enter stays in the TUI: back to the root menu.
    await r.press("return");
    await waitForText(r.lastFrame, "the platform for production AI agents");
    r.unmount();
  });

  test("builds for the region the launch context resolved, as the command does", async () => {
    const { backend } = fakeBackend();
    const core = new TestCoreClient({ backends: { CDK: backend } });
    await inProject(core);
    const build = core.projectManager.build.bind(core.projectManager);
    const regions: (string | undefined)[] = [];
    core.projectManager.build = (project, options) => {
      regions.push(options?.region);
      return build(project, options);
    };
    const r = renderScreen("/agentcore/build", {
      core,
      withContext: (ctx) => ctx.withValue(RegionKey, "eu-west-1"),
    });

    await waitForText(r.lastFrame, "✔ built project 'orders'");
    expect(regions).toEqual(["eu-west-1"]);
  });

  test("passes the global config's disableDependencyManagement flag into the build", async () => {
    const { backend, builds } = fakeBackend();
    const core = new TestCoreClient({ backends: { CDK: backend } });
    await inProject(core);
    const r = renderScreen("/agentcore/build", {
      core,
      withContext: optedOut,
    });

    await waitForText(r.lastFrame, "✔ built project 'orders'");
    expect(builds).toEqual([{ disableDependencyManagement: true, boxNetworks: [] }]);
    r.unmount();
  });

  test("a failing step is marked ✕ with its output kept, above the error", async () => {
    const { backend } = fakeBackend({ failure: new Error("synth exploded") });
    const core = new TestCoreClient({ backends: { CDK: backend } });
    await inProject(core);
    const r = renderScreen("/agentcore/build", { core });

    await waitForText(r.lastFrame, "✗ synth exploded");
    const frame = r.lastFrame()!;
    expect(frame).toContain("✓ synthesizing CloudFormation templates");
    expect(frame).toContain("✕ Deploying stack");
    expect(frame).toContain("CREATE_IN_PROGRESS | AWS::IAM::Role");
    // With no confirmation to return to, esc leaves for the root menu
    // rather than running the build again.
    await r.press("escape");
    await waitForText(r.lastFrame, "the platform for production AI agents");
    r.unmount();
  });

  test("reports the CLI's own guidance outside a project", async () => {
    cleanups.push((await inTempDirectory()).cleanup);
    const r = renderScreen("/agentcore/build");

    await waitForFlatText(r.lastFrame, "No AgentCore project found");
    expect(flatFrame(r.lastFrame)).toContain("agentcore create");
    // esc is a way off the error, not just ctrl+c.
    await r.press("escape");
    await waitForText(r.lastFrame, "the platform for production AI agents");
    r.unmount();
  });
});

describe("project deploy screen", () => {
  test("uses the selected target's external bootstrap policy", async () => {
    const { backend, deploys } = fakeBackend();
    const core = new TestCoreClient({ backends: { CDK: backend } });
    const root = await inProject(core);
    await writeFile(
      join(root, "agentcore", "aws-targets.json"),
      JSON.stringify([{ ...STAGING, name: "default", skipBootstrap: true }]),
    );
    const r = renderScreen("/agentcore/deploy", { core });
    await waitForText(r.lastFrame, "✔ deployed project 'orders' to target 'default'");
    expect(deploys[0]?.input.skipBootstrap).toBe(true);
    r.unmount();
  });

  test("a translated v0 project hands the selected target to the deploy command", async () => {
    const core = new TestCoreClient();
    const project = {
      name: "orders",
      rootPath: "/workspace/orders",
      spec: {
        name: "orders",
        version: 2,
        managedBy: "CDK",
        runtimes: [],
        memories: [],
        knowledgeBases: [],
        credentials: [],
        evaluators: [],
        onlineEvalConfigs: [],
        agentCoreGateways: [],
        policyEngines: [],
        configBundles: [],
        harnesses: [],
      },
      legacy: {
        format: "v0",
        v0Spec: {} as never,
      },
    } as Project;
    core.projectManager.listTargets = async () => [
      { name: "default", account: "111122223333", region: "us-east-1" },
    ];
    let handoff: string[] | undefined;
    const r = renderScreen("/agentcore/deploy", {
      core,
      withContext: (ctx) =>
        ctx.withValue(ProjectKey, project).withValue(TuiHandoffKey, (args) => {
          handoff = args;
        }),
    });

    await waitFor(() => handoff !== undefined);

    expect(handoff).toEqual(["deploy", "--target", "default"]);
    expect(core.projectCommands).toEqual([]);
    r.unmount();
  });

  test("one target: deploys to it at once, then the CLI's own success line", async () => {
    const { backend, deploys } = fakeBackend();
    const core = new TestCoreClient({ backends: { CDK: backend } });
    await inProject(core);
    const { client, filePath, cleanup } = await getTestTelemetryClient();
    cleanups.push(cleanup);
    const event = client.createMetricEvent("cli.command_run", {
      exit_reason: "success",
      command_path: "/agentcore/deploy",
      is_tui: true,
    });
    const r = renderScreen("/agentcore/deploy", {
      core,
      withContext: (ctx) => ctx.withValue(CommandRunMetricEventKey, event),
    });

    // A project with resources is not asked anything, as on the command line.
    await waitForText(r.lastFrame, "✔ deployed project 'orders' to target 'default'");
    const frame = flatFrame(r.lastFrame);
    expect(frame).not.toContain("(y/N)");
    expect(frame).toContain("project orders");
    expect(frame).toContain("target default");
    expect(frame).toContain("✓ synthesizing CloudFormation templates");
    expect(frame).toContain("✓ Deploying stack");
    // Stack outputs are not listed, as the command prints them only with --json.
    expect(frame).not.toContain("RuntimeArn");
    // The next step, as the command prints it.
    expect(frame).toContain("agentcore invoke");
    expect(frame).toContain("[enter] go back");

    // …and never confirms a teardown.
    expect(deploys).toHaveLength(1);
    expect(deploys[0]!.confirmed).toBe(false);
    expect(deploys[0]!.input.target.name).toBe("default");
    await event.emit(100);
    await client.shutdown();
    await assertMetricEmitted(filePath, "cli.command_run", {
      command_path: "/agentcore/deploy",
      is_tui: true,
      project_runtime_count: 1,
      project_memory_count: 0,
      // agent-python-minimal is not a box template, so the project has no Box gateway.
      project_gateway_count: 0,
      project_harness_count: 0,
    });
    r.unmount();
  });

  test("passes the global config's disableDependencyManagement flag into the deploy", async () => {
    const { backend, deploys } = fakeBackend();
    const core = new TestCoreClient({ backends: { CDK: backend } });
    await inProject(core);
    const r = renderScreen("/agentcore/deploy", {
      core,
      withContext: optedOut,
    });

    await waitForText(r.lastFrame, "✔ deployed project 'orders' to target 'default'");
    expect(deploys[0]!.input.disableDependencyManagement).toBe(true);
    r.unmount();
  });

  test("a target-loading failure offers esc back and r to retry", async () => {
    const { backend } = fakeBackend();
    const core = new TestCoreClient({ backends: { CDK: backend } });
    await inProject(core);
    let attempts = 0;
    const listTargets = core.projectManager.listTargets.bind(core.projectManager);
    core.projectManager.listTargets = async (project) => {
      attempts += 1;
      if (attempts === 1) throw new Error("aws-targets.json is unreadable");
      return listTargets(project);
    };
    const r = renderScreen("/agentcore/deploy", { core });

    await waitForText(r.lastFrame, "✗ aws-targets.json is unreadable");
    expect(r.lastFrame()).toContain("[r] retry");
    expect(r.lastFrame()).toContain("[esc] back");

    await r.write("r");
    await waitForText(r.lastFrame, "✔ deployed project 'orders' to target 'default'");
    // Loading retries once, then deploy itself re-reads through listTargets.
    expect(attempts).toBe(3);
    r.unmount();
  });

  test("esc leaves a target-loading failure for the root menu", async () => {
    const core = new TestCoreClient({ backends: { CDK: fakeBackend().backend } });
    await inProject(core);
    core.projectManager.listTargets = async () => {
      throw new Error("aws-targets.json is unreadable");
    };
    const r = renderScreen("/agentcore/deploy", { core });

    await waitForText(r.lastFrame, "✗ aws-targets.json is unreadable");
    await r.press("escape");
    await waitForText(r.lastFrame, "the platform for production AI agents");
    r.unmount();
  });

  test("several targets: asks which, and deploys to the chosen one", async () => {
    const { backend, deploys } = fakeBackend();
    const core = new TestCoreClient({ backends: { CDK: backend } });
    await inProject(core, { staging: true });
    const r = renderScreen("/agentcore/deploy", { core });

    await waitForText(r.lastFrame, "choose a deployment target");
    const picker = flatFrame(r.lastFrame);
    expect(picker).toContain("default 111122223333 us-east-1");
    expect(picker).toContain("staging 444455556666 eu-west-1");
    await r.press("down");
    await r.press("return");

    await waitForText(r.lastFrame, "✔ deployed project 'orders' to target 'staging'");
    expect(flatFrame(r.lastFrame)).toContain("target staging");
    expect(deploys[0]!.input.target).toEqual(STAGING);
    r.unmount();
  });

  test("revisiting reads targets afresh before starting another deploy", async () => {
    const { backend, deploys } = fakeBackend();
    const core = new TestCoreClient({ backends: { CDK: backend } });
    const projectRoot = await inProject(core);
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: Infinity, staleTime: 0 },
      },
    });
    const r = renderScreen("/agentcore/deploy", {
      core,
      queryClient,
      withContext: inProjectContext,
    });

    await waitForText(r.lastFrame, "✔ deployed project 'orders' to target 'default'");
    expect(deploys).toHaveLength(1);
    await r.press("return");
    await waitForText(r.lastFrame, "the platform for production AI agents");

    await writeFile(
      join(projectRoot, "agentcore", "aws-targets.json"),
      JSON.stringify([{ name: "default", account: "111122223333", region: "us-east-1" }, STAGING]),
    );
    await r.write("deploy");
    await r.press("return");

    await waitForText(r.lastFrame, "choose a deployment target");
    expect(deploys).toHaveLength(1);
    r.unmount();
  });

  test("revisiting resolves the project afresh before deciding whether to confirm teardown", async () => {
    const { backend, deploys } = fakeBackend();
    const core = new TestCoreClient({ backends: { CDK: backend } });
    const projectRoot = await inProject(core);
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: Infinity, staleTime: 0 },
      },
    });
    const r = renderScreen("/agentcore/deploy", {
      core,
      queryClient,
      withContext: inProjectContext,
    });

    await waitForText(r.lastFrame, "✔ deployed project 'orders' to target 'default'");
    expect(deploys).toHaveLength(1);
    await r.press("return");
    await waitForText(r.lastFrame, "the platform for production AI agents");

    await writeFile(
      join(projectRoot, "agentcore", "agentcore.json"),
      JSON.stringify({ name: "orders", version: 2 }),
    );
    await r.write("deploy");
    await r.press("return");

    await waitForFlatText(r.lastFrame, "declares no resources to deploy");
    expect(deploys).toHaveLength(1);
    r.unmount();
  });

  test("a fresh project with no aws-targets.json deploys, provisioning the default target as the CLI does", async () => {
    const { backend, deploys } = fakeBackend();
    const core = new TestCoreClient({
      backends: { CDK: backend },
      resolveAccount: async () => "887863153624",
    });
    await inProject(core, { targets: false });
    const r = renderScreen("/agentcore/deploy", { core });

    await waitForText(r.lastFrame, "✔ deployed project 'orders' to target 'default'");
    const frame = flatFrame(r.lastFrame);
    // The manager's own provisioning step streams through like any other.
    expect(frame).toContain("✓ created default deployment target: account 887863153624");
    expect(deploys[0]!.input.target).toMatchObject({ name: "default", account: "887863153624" });
    r.unmount();
  });

  test("an empty project asks the CLI's teardown question and confirms it on yes", async () => {
    const { backend, deploys } = fakeBackend({ result: { outputs: {}, tornDown: true } });
    const core = new TestCoreClient({ backends: { CDK: backend } });
    await inProject(core, { empty: true });
    const { client, filePath, cleanup } = await getTestTelemetryClient();
    cleanups.push(cleanup);
    const event = client.createMetricEvent("cli.command_run", {
      exit_reason: "success",
      command_path: "/agentcore/deploy",
      is_tui: true,
    });
    const r = renderScreen("/agentcore/deploy", {
      core,
      withContext: (ctx) => ctx.withValue(CommandRunMetricEventKey, event),
    });

    await waitForFlatText(r.lastFrame, "declares no resources to deploy");
    // Confirm lays its (y/N) inline, so the question wraps around it.
    expect(flatFrame(r.lastFrame)).toContain(
      "deployed to target 'default' (111122223333/us-east-1). Continue?",
    );
    await r.write("y");

    await waitForText(r.lastFrame, "✔ removed project 'orders' from target 'default'");
    expect(deploys[0]!.confirmed).toBe(true);
    await event.emit(100);
    await client.shutdown();
    await assertMetricEmitted(filePath, "cli.command_run", {
      command_path: "/agentcore/deploy",
      is_tui: true,
      project_runtime_count: 0,
      project_memory_count: 0,
      project_gateway_count: 0,
      project_harness_count: 0,
    });
    // Nothing is left to invoke.
    expect(r.lastFrame()).not.toContain("agentcore invoke");
    r.unmount();
  });

  test("the outcome follows the result, not the preflight heuristic", async () => {
    // The spec declares resources, so no teardown is asked — yet the backend
    // reports it tore the stack down (nothing synthesized). The title must say
    // what happened, as the command's own line does.
    const { backend } = fakeBackend({ result: { outputs: {}, tornDown: true } });
    const core = new TestCoreClient({ backends: { CDK: backend } });
    await inProject(core);
    const r = renderScreen("/agentcore/deploy", { core });

    await waitForText(r.lastFrame, "✔ removed project 'orders' from target 'default'");
    expect(r.lastFrame()).not.toContain("deployed project");
    // Nothing is left to invoke, so the invoke next step follows the result too.
    expect(r.lastFrame()).not.toContain("agentcore invoke");
    r.unmount();
  });

  test("refuses a target a migration hasn't finished, before any backend work", async () => {
    const { backend, deploys } = fakeBackend();
    const core = new TestCoreClient({ backends: { CDK: backend } });
    const projectRoot = await inProject(core);
    await writeMigrationState(projectRoot, {
      version: 2,
      startedAt: "2026-10-13T00:00:00.000Z",
      files: { status: "installed", backup: "agentcore/.cli/migrate-backup", changes: [] },
      refactored: [],
      targets: [
        {
          name: "default",
          account: "111122223333",
          region: "us-east-1",
          stackName: "AgentCore-orders-default",
          status: "pending",
        },
      ],
    });
    const r = renderScreen("/agentcore/deploy", { core });

    await waitForFlatText(r.lastFrame, "agentcore migrate --target default");
    expect(flatFrame(r.lastFrame)).toContain(
      "Target 'default' (AWS account 111122223333, us-east-1) hasn't been migrated yet",
    );
    expect(deploys).toEqual([]);
    r.unmount();
  });

  test("a failing deploy keeps the completed steps above the error", async () => {
    const { backend } = fakeBackend({ failure: new Error("stack rolled back") });
    const core = new TestCoreClient({ backends: { CDK: backend } });
    await inProject(core);
    const r = renderScreen("/agentcore/deploy", { core });

    await waitForText(r.lastFrame, "✗ stack rolled back");
    expect(r.lastFrame()).toContain("✕ Deploying stack");
    r.unmount();
  });
});
