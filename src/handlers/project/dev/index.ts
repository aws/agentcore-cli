import { join } from "node:path";
import z from "zod";
import { createInspectorHandler } from "../../../core/dev/inspector/server";
import type {
  InspectorDeps,
  InspectorMemory,
  InspectorMemoryRecord,
} from "../../../core/dev/inspector/types";
import { serviceIdFromArn } from "../../../core/arn";
import type { MemoryRecordSummary } from "@aws-sdk/client-bedrock-agentcore";
import { readYamlFile } from "../../../io/fileRead";
import { HarnessYamlSchema } from "../../../projectSchemas/harness";
import { rewriteOtelEndpointForContainer } from "../../../core/dev/otel/collector";
import { findFreePort, resolveDevPort, resolveDevPorts } from "../../../core/dev/port";
import { boxWorkloadPort, runsInBox } from "../../../core/project/templates/boxProfile";
import { projectSpecPath } from "../../../core/project/fsUtils";
import type { V0DeployRunner } from "../../../core/project/legacy/deploy";
import { DevSupervisor, type SupervisorConfig } from "../../../core/dev/supervisor";
import {
  HookPortReserver,
  hooksConfigurationWarning,
  type HttpFetch,
  planWarmup,
  sharedHookPortError,
  waitUntilReady,
} from "../../../core/dev/readiness";
import type { ProjectRuntime } from "../../../projectSchemas/runtime";
import {
  AgentCoreCLIError,
  ERROR_SOURCE,
  InputValidationError,
  DeserializationError,
  LegacyDeployWarningExit,
  NotImplementedError,
  ResourceNotFoundError,
  SilentCLIError,
} from "../../../errors";
import type { AppIO, BrowserOpener, FileWatcher, PortChecker, startHttpServer } from "../../../io";
import { waitForPort } from "../../../io";
import { createHandler, flag, ProjectKey, type Context, type Middleware } from "../../../router";
import { withUserCancellation } from "../../../runnable";
import { JsonRendererKey, type JsonRenderer } from "../../../tui";
import { JsonKey, RegionKey } from "../../keys";
import { coreOptsFromCtx } from "../../utils";
import type { CoreHarnessClient } from "../../harness/types";
import type { CoreMemoryClient } from "../../memory/types";
import { DEFAULT_TARGET_NAME } from "../../../projectSchemas/aws-targets";
import { isBoxProject } from "../../../projectSchemas/project";
import { createDeployProjectHandler, DEPLOY_NEXT_STEP } from "../deploy";
import type { Project, ProjectManager } from "../types";
import { BMA_TEMPLATE_NAME, isBmaRuntime } from "../bma";
import type { DevEnvironmentLoader } from "./environment";
import type { DevEvent, DevRunner, DevTraceCollector, DevTraceCollectorStarter } from "./types";
import { isContainerBuild } from "../../../projectSchemas/constants";

/** The Inspector UI binds 8081 or, when that is taken, the next free port. */
const UI_DEFAULT_PORT = 8081;
const RUNTIME_OPTIONS_GROUP = "Runtime Options:";
const HARNESS_OPTIONS_GROUP = "Harness Options:";

export type DevProjectHandlerConfig = {
  io: AppIO;
  middlewares?: Middleware[];
  runners: { CodeZip: DevRunner; Container: DevRunner };
  loadDevEnvironment: DevEnvironmentLoader;
  checkPort: PortChecker;
  startTraceCollector: DevTraceCollectorStarter;
  startServer: typeof startHttpServer;
  openBrowser: BrowserOpener;
  inspectorAssets: InspectorDeps["assets"];
  /** Whether the command runs on an interactive terminal (gates browser auto-open). */
  isInteractive: () => boolean;
  /** Watches agentcore.json so the Inspector reflects config edits live. */
  watchFile: FileWatcher;
  /** Re-resolves the project after a config change to pick up runtime edits. */
  projectManager: ProjectManager;
  harness: Pick<CoreHarnessClient, "getHarness" | "invokeHarness">;
  memory: Pick<CoreMemoryClient, "getMemory" | "listMemoryRecords" | "retrieveMemoryRecords">;
  /** Overrides how the supervisor decides an agent is ready (defaults to a real TCP poll). */
  waitReady?: SupervisorConfig["waitReady"];
  /** HTTP client for the `/ping` check and warmup hook calls; defaults to the global fetch. */
  fetch?: HttpFetch;
  /** Runs the final v0 deployer when harness dev is opened from a v0 project. */
  runV0Deploy?: V0DeployRunner;
};

/** Env for a spawned agent so its OTEL SDK reports to the collector as this runtime. */
function otelEnvForRuntime(
  collector: DevTraceCollector,
  runtime: ProjectRuntime,
): Record<string, string> {
  const env = { ...collector.envVars, OTEL_SERVICE_NAME: runtime.name };
  return isContainerBuild(runtime) ? rewriteOtelEndpointForContainer(env) : env;
}

function supportsLocalDev(runtime: ProjectRuntime): boolean {
  return !isBmaRuntime(runtime) && runtime.containerUri === undefined;
}

const PREBUILT_DEV_GUIDANCE = "Deploy it with agentcore deploy, then use agentcore invoke.";

/** An agent's own output, always tagged with the agent that produced it. */
function renderAgentEvent({
  io,
  event,
  agent,
  json,
}: {
  io: AppIO;
  event: DevEvent;
  agent: string;
  json?: JsonRenderer;
}): void {
  if (json) {
    json.renderJsonLine({ agent, ...event });
    return;
  }

  const output = event.type === "stdout" ? io.stdout : io.stderr;
  const line = event.type === "status" ? event.message : event.line;
  output.write(`[${agent}] ${line}\n`);
}

/** A command-level status line, not attributed to any agent. */
function renderStatus({
  io,
  message,
  json,
}: {
  io: AppIO;
  message: string;
  json?: JsonRenderer;
}): void {
  if (json) {
    json.renderJsonLine({ type: "status", message });
    return;
  }
  io.stderr.write(`${message}\n`);
}

export const createDevProjectHandler = (config: DevProjectHandlerConfig) =>
  createHandler({
    name: "dev",
    description: "develop and test project agents",
    middlewares: config.middlewares,
    flags: [
      flag("agent", "runtime or harness to run", z.string().min(1).optional()),
      flag(
        "ui-port",
        "port for the Agent Inspector web UI (browser mode)",
        z.coerce.number().int().min(1).max(65535).optional(),
      ),
      flag(
        "mode",
        "how to run: browser (Agent Inspector web UI) or headless (runtime output or harness invoke guidance)",
        z.enum(["browser", "headless"]).default("headless"),
      ),
      flag(
        "port",
        "port for the development server",
        z.coerce.number().int().min(1).max(65535).optional(),
        { group: RUNTIME_OPTIONS_GROUP },
      ),
      flag("traces", "disable local OTEL trace collection", z.boolean().default(true), {
        group: RUNTIME_OPTIONS_GROUP,
      }),
      flag(
        "target",
        'name of the aws-targets.json entry to deploy; the default target is created automatically from your AWS account and region on first deploy (default: "default")',
        z.string().min(1).optional(),
        { group: HARNESS_OPTIONS_GROUP },
      ),
      flag(
        "yes",
        "confirm removing the target's stack when the project declares nothing to deploy",
        z.boolean().default(false),
        { group: HARNESS_OPTIONS_GROUP },
      ),
      flag(
        "skip-bootstrap",
        "use the target's existing CDK bootstrap when deploying a harness",
        z.boolean().default(false),
        { group: HARNESS_OPTIONS_GROUP },
      ),
      flag(
        "skip-deploy",
        "skip deployment and use the deployed harnesses",
        z.boolean().default(false),
        { group: HARNESS_OPTIONS_GROUP },
      ),
    ],
    handle: async (ctx, flags) => {
      const selection = resolveAgentSelection(ctx.require(ProjectKey), flags.agent);
      if (selection.type === "harness") {
        const unsupportedFlags = [
          flags.port !== undefined && "--port",
          !flags.traces && "--no-traces",
        ].filter(Boolean);
        if (unsupportedFlags.length) {
          throw new InputValidationError(
            `${unsupportedFlags.join(", ")} does not apply to harness dev.`,
          );
        }
        await runHarnessDev({
          config,
          ctx,
          input: {
            harnesses: selection.harnesses,
            mode: flags.mode,
            uiPort: flags["ui-port"],
            deploymentTarget: flags.target ?? DEFAULT_TARGET_NAME,
            yes: flags.yes,
            skipDeploy: flags["skip-deploy"],
            skipBootstrap: flags["skip-bootstrap"],
          },
        });
      } else {
        const unsupportedFlags = (
          ["target", "yes", "skip-deploy", "skip-bootstrap"] as const
        ).filter((name) => flags[name]);
        if (unsupportedFlags.length) {
          throw new InputValidationError(
            `${unsupportedFlags.map((name) => `--${name}`).join(", ")} does not apply to runtime dev.`,
          );
        }
        await runRuntimeDev({
          config,
          ctx,
          input: {
            runtimes: selection.runtimes,
            agent: flags.agent,
            port: flags.port,
            traces: flags.traces,
            mode: flags.mode,
            uiPort: flags["ui-port"],
          },
        });
      }
    },
  });

type AgentSelection =
  | { type: "harness"; harnesses: Project["spec"]["harnesses"] }
  | { type: "runtime"; runtimes: ProjectRuntime[] };

function resolveAgentSelection(project: Project, agent?: string): AgentSelection {
  const { runtimes, harnesses } = project.spec;
  if (runtimes.length === 0 && harnesses.length === 0) {
    throw new InputValidationError("This project has no runtimes or harnesses.");
  }
  const selectedRuntimes = agent ? runtimes.filter(({ name }) => name === agent) : runtimes;
  const selectedHarnesses = agent ? harnesses.filter(({ name }) => name === agent) : harnesses;
  if (selectedRuntimes.length > 0 && selectedHarnesses.length > 0) {
    const message = agent
      ? `Agent '${agent}' names both a runtime and a harness. Give them distinct names in agentcore.json.`
      : "This project has both runtimes and harnesses. Pass --agent <name> to choose which to run.";
    throw new InputValidationError(message);
  }
  if (selectedHarnesses.length) return { type: "harness", harnesses: selectedHarnesses };
  if (!selectedRuntimes.length) {
    throw new ResourceNotFoundError(
      `Agent '${agent}' was not found. Available agents: ${[...runtimes, ...harnesses].map(({ name }) => name).join(", ")}.`,
    );
  }
  const supportedRuntimes = selectedRuntimes.filter(supportsLocalDev);
  const prebuilt = selectedRuntimes.find((runtime) => runtime.containerUri !== undefined);
  if (!supportedRuntimes.length && prebuilt) {
    throw new InputValidationError(
      `Runtime '${prebuilt.name}' uses a pre-built containerUri. ${PREBUILT_DEV_GUIDANCE} ` +
        "For local dev, select a runtime with local source using --agent <name>.",
    );
  }
  if (!supportedRuntimes.length) {
    throw new NotImplementedError(
      `Local dev is not supported for runtime '${selectedRuntimes[0]!.name}' (${BMA_TEMPLATE_NAME}). ` +
        "Run agentcore deploy, then use client.py to connect through Bedrock Managed Agents.",
      { source: ERROR_SOURCE.USER },
    );
  }
  return { type: "runtime", runtimes: supportedRuntimes };
}

async function runHarnessDev({
  config,
  ctx,
  input,
}: {
  config: DevProjectHandlerConfig;
  ctx: Context;
  input: {
    harnesses: Project["spec"]["harnesses"];
    mode: "browser" | "headless";
    uiPort?: number;
    deploymentTarget: string;
    yes: boolean;
    skipDeploy: boolean;
    skipBootstrap: boolean;
  };
}): Promise<void> {
  const { harnesses, deploymentTarget } = input;
  if (!input.skipDeploy) {
    try {
      await createDeployProjectHandler(config).handle(
        ctx,
        { target: deploymentTarget, yes: input.yes, "skip-bootstrap": input.skipBootstrap },
        {},
      );
    } catch (error) {
      // v0 deploy completed; its post-deploy warnings must not prevent harness dev from starting.
      if (!(error instanceof LegacyDeployWarningExit)) throw error;
    }
  }
  if (input.mode === "headless" && (input.skipDeploy || ctx.require(JsonKey))) {
    config.io.stderr.write(`next step:\n  ${DEPLOY_NEXT_STEP}\n`);
  }
  if (input.mode === "headless") return;
  const project = ctx.require(ProjectKey);

  const inspectorProject = {
    ...project,
    spec: {
      ...project.spec,
      runtimes: [],
      harnesses,
    },
  };
  const { memories, optionsByMemoryId } = await resolveHarnessMemories({
    config,
    ctx,
    project,
    harnesses,
    deploymentTarget,
  });
  const memoryRecords = {
    list: async ({ memoryId, namespace }: { memoryId: string; namespace: string }) => {
      const options = optionsByMemoryId.get(memoryId);
      if (!options) throw new ResourceNotFoundError("Memory is not available for this target.");
      const result = await config.memory.listMemoryRecords(
        { memoryId, namespace, maxResults: 50 },
        options,
      );
      return (result.memoryRecordSummaries ?? []).map(toInspectorMemoryRecord);
    },
    search: async ({
      memoryId,
      namespace,
      searchQuery,
    }: {
      memoryId: string;
      namespace: string;
      searchQuery: string;
    }) => {
      const options = optionsByMemoryId.get(memoryId);
      if (!options) throw new ResourceNotFoundError("Memory is not available for this target.");
      const result = await config.memory.retrieveMemoryRecords(
        { memoryId, namespace, searchCriteria: { searchQuery, topK: 50 }, maxResults: 50 },
        options,
      );
      return (result.memoryRecordSummaries ?? []).map(toInspectorMemoryRecord);
    },
  };
  await withUserCancellation(
    async (signal) => {
      let server: Awaited<ReturnType<typeof config.startServer>> | undefined;
      try {
        const uiPort = (await findFreePort(UI_DEFAULT_PORT, input.uiPort, config.checkPort, signal))
          .port;
        server = await config.startServer(
          createInspectorHandler({
            supervisor: {
              snapshot: () => [],
              running: () => undefined,
              start: async (name) => {
                throw new ResourceNotFoundError(`Runtime '${name}' was not found.`);
              },
            },
            project: inspectorProject,
            assets: config.inspectorAssets,
            memories,
            memoryRecords,
            invokeHarness: async (name, input, requestSignal) => {
              const deployed = await config.projectManager.resolveDeployedResource(project, {
                target: deploymentTarget,
                resourceType: "harness",
                name,
              });
              const options = {
                ...coreOptsFromCtx(ctx),
                region: deployed.target.region,
                credentials: deployed.credentialProvider,
              };
              const detail = await config.harness.getHarness(deployed.id, options);
              if (!detail.harness?.arn)
                throw new ResourceNotFoundError(`Harness '${name}' has no deployed ARN.`);
              return config.harness.invokeHarness(
                { ...input, harnessArn: detail.harness.arn },
                options,
                AbortSignal.any([requestSignal, signal]),
              );
            },
          }),
          { port: uiPort, signal },
        );
        const json = ctx.require(JsonKey) ? ctx.require(JsonRendererKey) : undefined;
        const url = `http://127.0.0.1:${server.port}`;
        renderStatus({ io: config.io, message: `Agent Inspector running at ${url}`, json });
        if (config.isInteractive() && !json) await config.openBrowser(url);
        signal.throwIfAborted();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      } finally {
        await server?.close();
      }
    },
    () => config.io.stderr.write("Shutting down…\n"),
  );
}

async function resolveHarnessMemories({
  config,
  ctx,
  project,
  harnesses,
  deploymentTarget,
}: {
  config: DevProjectHandlerConfig;
  ctx: Context;
  project: Project;
  harnesses: Project["spec"]["harnesses"];
  deploymentTarget: string;
}): Promise<{
  memories: InspectorMemory[];
  optionsByMemoryId: Map<string, ReturnType<typeof coreOptsFromCtx>>;
}> {
  const memoriesById = new Map<string, InspectorMemory>();
  const optionsByMemoryId = new Map<string, ReturnType<typeof coreOptsFromCtx>>();

  await Promise.all(
    harnesses.map(async ({ name }) => {
      try {
        const entry = project.spec.harnesses.find((harness) => harness.name === name);
        if (!entry) return;
        const harnessSpec = HarnessYamlSchema.safeParse(
          await readYamlFile(join(project.rootPath, entry.path, "harness.yaml")),
        );
        if (
          !harnessSpec.success ||
          !harnessSpec.data.memory ||
          harnessSpec.data.memory.mode === "disabled"
        ) {
          return;
        }

        const deployed = await config.projectManager.resolveDeployedResource(project, {
          target: deploymentTarget,
          resourceType: "harness",
          name,
        });
        const options = {
          ...coreOptsFromCtx(ctx),
          region: deployed.target.region,
          credentials: deployed.credentialProvider,
        };
        const response = await config.harness.getHarness(deployed.id, options);
        const memoryArn =
          response.harness?.memory?.managedMemoryConfiguration?.arn ??
          response.harness?.memory?.agentCoreMemoryConfiguration?.arn;
        if (!memoryArn) return;

        const memoryId = serviceIdFromArn(memoryArn);
        // The harness already proves the Memory exists. Keep it visible even if
        // GetMemory is temporarily unavailable or the caller lacks read details.
        const memoryResponse = await config.memory
          .getMemory(memoryId, "full", options)
          .catch(() => undefined);
        const memory = memoryResponse?.memory;
        const id = memory?.id ?? memoryId;
        memoriesById.set(id, {
          name: memory?.name ?? memoryId,
          id,
          arn: memory?.arn ?? memoryArn,
          deploymentStatus: "deployed",
          strategies: (memory?.strategies ?? []).flatMap((strategy) =>
            strategy.type
              ? [
                  {
                    type: strategy.type,
                    namespaceTemplates: strategy.namespaceTemplates ?? strategy.namespaces ?? [],
                  },
                ]
              : [],
          ),
          ...(memory?.eventExpiryDuration !== undefined && {
            expiryDays: memory.eventExpiryDuration,
          }),
        });
        optionsByMemoryId.set(id, options);
      } catch {
        // A harness can be undeployed or temporarily unavailable; that must not stop local dev.
      }
    }),
  );

  return { memories: [...memoriesById.values()], optionsByMemoryId };
}

function toInspectorMemoryRecord(record: MemoryRecordSummary): InspectorMemoryRecord {
  return {
    memoryRecordId: record.memoryRecordId ?? "",
    content: record.content?.text ?? "",
    memoryStrategyId: record.memoryStrategyId ?? "",
    namespaces: record.namespaces ?? [],
    createdAt: record.createdAt?.toISOString() ?? "",
    ...(record.score !== undefined && { score: record.score }),
    ...(record.metadata && {
      metadata: Object.fromEntries(
        Object.entries(record.metadata).map(([key, value]) => [
          key,
          value.stringValue ??
            value.stringListValue ??
            value.numberValue ??
            value.dateTimeValue?.toISOString() ??
            "",
        ]),
      ),
    }),
  };
}

async function runRuntimeDev({
  config,
  ctx,
  input,
}: {
  config: DevProjectHandlerConfig;
  ctx: Context;
  input: {
    runtimes: ProjectRuntime[];
    agent?: string;
    port?: number;
    traces: boolean;
    mode: "browser" | "headless";
    uiPort?: number;
  };
}): Promise<void> {
  await withUserCancellation(
    async (signal) => {
      const json = ctx.require(JsonKey) ? ctx.require(JsonRendererKey) : undefined;
      let collector: DevTraceCollector | undefined;
      try {
        const project = ctx.require(ProjectKey);
        const region = ctx.require(RegionKey);
        if (input.runtimes.length > 1 && input.port !== undefined) {
          throw new InputValidationError(
            "--port applies to a single runtime. Use --agent to select one.",
          );
        }
        if (!input.agent) {
          for (const runtime of project.spec.runtimes.filter(
            (runtime) => !supportsLocalDev(runtime),
          )) {
            renderStatus({
              io: config.io,
              message:
                runtime.containerUri !== undefined
                  ? `Skipping runtime '${runtime.name}': it deploys a pre-built image. ${PREBUILT_DEV_GUIDANCE}`
                  : `Skipping runtime '${runtime.name}': local dev is not supported for ${BMA_TEMPLATE_NAME}.`,
              json,
            });
          }
        }

        // Brings agentcore.json up to date with the code (build, runtimeVersion,
        // entrypoint), and stops before anything runs when a runtime's folder is
        // missing what its build needs.
        const runtimeNames = input.runtimes.map(({ name }) => name);
        const synced = await config.projectManager.syncRuntimeBuilds(project, {
          purpose: "dev",
          runtimeNames,
        });
        for (const message of synced.messages) renderStatus({ io: config.io, message, json });
        const runtimes = synced.project.spec.runtimes.filter(({ name }) =>
          runtimeNames.includes(name),
        );
        for (const runtime of runtimes) {
          const warning = hooksConfigurationWarning(runtime);
          if (warning) renderStatus({ io: config.io, message: `Warning: ${warning}`, json });
        }
        const sharedHookPort = runtimes.length > 1 ? sharedHookPortError(runtimes) : undefined;
        // Headless starts every agent at once; the Inspector starts them one by one on request.
        if (sharedHookPort && input.mode === "headless" && !input.agent) {
          throw new InputValidationError(sharedHookPort);
        }
        if (sharedHookPort) {
          renderStatus({ io: config.io, message: `Warning: ${sharedHookPort}`, json });
        }

        collector = input.traces
          ? await startRuntimeTraceCollector({ config, project, runtimes, json })
          : undefined;
        signal.throwIfAborted();

        const getDevEnvVarsForRuntime = async (
          runtime: ProjectRuntime,
        ): Promise<Record<string, string>> => {
          const { env } = await config.loadDevEnvironment({
            projectRoot: project.rootPath,
            runtime,
            region,
          });
          const otel =
            collector && (runtime.instrumentation?.enableOtel ?? true)
              ? otelEnvForRuntime(collector, runtime)
              : {};
          return { ...env, ...otel };
        };

        if (input.mode === "headless" && input.agent) {
          await runWithoutUi({
            config,
            runtime: runtimes[0]!,
            project,
            options: { port: input.port, environment: getDevEnvVarsForRuntime },
            signal,
            json,
          });
          return;
        }

        const assignedPorts =
          input.mode === "headless"
            ? await resolveDevPorts(runtimes, input.port, config.checkPort, signal)
            : undefined;
        // Container warmup hooks on their own port get host ports that can't collide with a dev
        // port or each other, including agents the Inspector starts later.
        const hookPorts = new HookPortReserver(config.checkPort, signal, assignedPorts?.values());
        const supervisor = new DevSupervisor({
          runtimes,
          projectRoot: project.rootPath,
          boxProject: isBoxProject(project.spec),
          runners: config.runners,
          getDevEnvVarsForRuntime,
          // The --port guard above rejects an explicit port with more than one
          // runtime, so passing input.port here only ever applies to a lone one.
          resolvePort: async (runtime) => {
            if (assignedPorts) {
              const assignedPort = assignedPorts.get(runtime.name);
              if (assignedPort === undefined) {
                throw new AgentCoreCLIError(`No port was assigned to runtime '${runtime.name}'.`);
              }
              return assignedPort;
            }
            const { port } = await resolveDevPort(
              runtime.protocol,
              input.port,
              async (candidate, checkSignal) =>
                !hookPorts.isReserved(candidate) && config.checkPort(candidate, checkSignal),
              signal,
            );
            hookPorts.add(port);
            return port;
          },
          reserveHookPort: (_runtime, hookPort) => hookPorts.reserve(hookPort),
          waitReady: config.waitReady,
          fetch: config.fetch,
          signal,
        });

        if (input.mode === "headless") {
          void Promise.allSettled(runtimes.map((runtime) => supervisor.start(runtime.name)));
          for await (const { agentName, event } of supervisor.events()) {
            renderAgentEvent({ io: config.io, event, agent: agentName, json });
            const phases = supervisor.snapshot();
            if (phases.every(({ phase }) => phase !== "starting" && phase !== "running")) {
              if (phases.some(({ phase }) => phase === "failed")) throw new SilentCLIError();
              break;
            }
          }
          signal.throwIfAborted();
          return;
        }

        // On macOS the box refuses to start when another process listens on its agent's port.
        const boxPorts = new Set(
          runtimes
            .filter(
              (runtime) =>
                runtime.build === "CodeZip" && runsInBox(isBoxProject(project.spec), runtime),
            )
            .map(({ protocol }) => boxWorkloadPort(protocol)),
        );
        const uiPort = (
          await findFreePort(
            UI_DEFAULT_PORT,
            input.uiPort,
            async (candidate, checkSignal) =>
              !boxPorts.has(candidate) && config.checkPort(candidate, checkSignal),
            signal,
          )
        ).port;
        const server = await config.startServer(
          createInspectorHandler({
            supervisor,
            traces: collector?.traces,
            assets: config.inspectorAssets,
            project: { ...synced.project, spec: { ...synced.project.spec, harnesses: [] } },
            selectedAgent: input.agent,
          }),
          { port: uiPort, signal },
        );

        // A reload that rewrites agentcore.json triggers one more change event
        // for the CLI's own write; that pass finds nothing to change and stays quiet.
        let ownWritePending = false;
        const onConfigChange = async () => {
          let reloaded: Project | undefined;
          try {
            reloaded = await config.projectManager.resolve({ filePath: project.rootPath });
          } catch (error) {
            // A half-saved config parses on the next change event.
            if (error instanceof DeserializationError) return;
            renderReloadError(error);
            return;
          }
          if (!reloaded) return;
          const runtimeNames = reloaded.spec.runtimes
            .filter(supportsLocalDev)
            .map(({ name }) => name)
            .filter((name) => !input.agent || name === input.agent);
          let synced: Awaited<ReturnType<typeof config.projectManager.syncRuntimeBuilds>>;
          try {
            synced = await config.projectManager.syncRuntimeBuilds(reloaded, {
              purpose: "dev",
              runtimeNames,
            });
          } catch (error) {
            // A runtime that no longer resolves keeps its previous definition; say why.
            renderReloadError(error);
            return;
          }
          for (const message of synced.messages) renderStatus({ io: config.io, message, json });
          supervisor.setRuntimes(
            synced.project.spec.runtimes.filter(({ name }) => runtimeNames.includes(name)),
          );
          const quiet = ownWritePending && !synced.written && synced.messages.length === 0;
          ownWritePending = synced.written;
          if (!quiet) {
            renderStatus({ io: config.io, message: "Reloaded agents from agentcore.json.", json });
          }
        };
        const renderReloadError = (error: unknown) =>
          renderStatus({
            io: config.io,
            message: `Could not reload agents from agentcore.json:\n${AgentCoreCLIError.fromError(error).message}`,
            json,
          });
        config.watchFile(
          projectSpecPath(project.rootPath),
          () => void onConfigChange().catch(() => {}),
          signal,
        );

        const url = `http://127.0.0.1:${server.port}`;
        renderStatus({ io: config.io, message: `Agent Inspector running at ${url}`, json });
        if (config.isInteractive() && !json) await config.openBrowser(url);

        for await (const { agentName, event } of supervisor.events()) {
          renderAgentEvent({ io: config.io, event, agent: agentName, json });
        }
        signal.throwIfAborted();
      } finally {
        // Close only after the runner returns, which is after the child's own
        // shutdown grace, so the agent's final spans still reach the collector.
        await collector?.close();
      }
    },
    () => config.io.stderr.write("Shutting down…\n"),
  );
}

async function startRuntimeTraceCollector({
  config,
  project,
  runtimes,
  json,
}: {
  config: DevProjectHandlerConfig;
  project: Project;
  runtimes: ProjectRuntime[];
  json?: JsonRenderer;
}): Promise<DevTraceCollector | undefined> {
  if (!runtimes.some((runtime) => runtime.instrumentation?.enableOtel ?? true)) return;
  const tracesDirectory = join(project.rootPath, "agentcore", ".cli", "traces", "otlp");
  let tracePersistErrorReported = false;
  const collector = await config.startTraceCollector({
    tracesDirectory,
    // A container reaches the collector over the host bridge, which a loopback bind refuses.
    host: runtimes.some((runtime) => isContainerBuild(runtime)) ? "0.0.0.0" : "127.0.0.1",
    onError: (error) => {
      if (tracePersistErrorReported) return;
      tracePersistErrorReported = true;
      const detail = error instanceof Error ? error.message : String(error);
      renderStatus({
        io: config.io,
        message: `Warning: failed to persist traces to ${tracesDirectory} (${detail}); collected traces may be incomplete.`,
        json,
      });
    },
  });
  try {
    renderStatus({
      io: config.io,
      message: `OTEL collector listening on port ${collector.port}; traces persist to ${tracesDirectory}.`,
      json,
    });
    return collector;
  } catch (error) {
    await collector.close();
    throw error;
  }
}

/**
 * Run one runtime directly. Unlike the supervised Inspector path, a crash here
 * fails the command (scripts and CI rely on the non-zero exit).
 */
async function runWithoutUi({
  config,
  runtime,
  project,
  options,
  signal,
  json,
}: {
  config: DevProjectHandlerConfig;
  runtime: ProjectRuntime;
  project: Project;
  options: {
    port?: number;
    environment: (runtime: ProjectRuntime) => Promise<Record<string, string>>;
  };
  signal: AbortSignal;
  json?: JsonRenderer;
}): Promise<void> {
  const devPort = await resolveDevPort(runtime.protocol, options.port, config.checkPort, signal);
  if (devPort.port !== devPort.requestedPort) {
    renderStatus({
      io: config.io,
      message: `Port ${devPort.requestedPort} is in use; using ${devPort.port}.`,
      json,
    });
  }

  // Resolved before the agent starts, so an unreachable hook fails without launching it.
  const { hookPort, target: warmup } = await planWarmup(runtime, devPort.port, (preferred) =>
    new HookPortReserver(config.checkPort, signal, [devPort.port]).reserve(preferred),
  );
  const env = await options.environment(runtime);
  signal.throwIfAborted();

  // A failed warmup stops the agent and fails the command, the way it fails a V2 deploy.
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", onParentAbort, { once: true });
  let lastActivityAt = Date.now();
  let warmupError: Error | undefined;
  if (warmup) {
    void waitUntilReady({
      name: runtime.name,
      devPort: devPort.port,
      warmup,
      waitForPort: () =>
        (config.waitReady ?? waitForPort)(devPort.port, controller.signal, () => lastActivityAt),
      signal: controller.signal,
      fetchImpl: config.fetch ?? fetch,
      onStatus: (message) => renderStatus({ io: config.io, message, json }),
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      warmupError = error instanceof Error ? error : new Error(String(error));
      controller.abort(warmupError);
    });
  }

  const runner = config.runners[isContainerBuild(runtime) ? "Container" : "CodeZip"];
  try {
    for await (const event of runner.run({
      runtime,
      projectRoot: project.rootPath,
      boxProject: isBoxProject(project.spec),
      port: devPort.port,
      ...(hookPort !== undefined && { hookPort }),
      env,
      signal: controller.signal,
    })) {
      lastActivityAt = Date.now();
      renderAgentEvent({ io: config.io, event, agent: runtime.name, json });
    }
  } catch (error) {
    if (warmupError)
      throw new AgentCoreCLIError(
        `Agent '${runtime.name}' failed to start: ${warmupError.message}`,
      );
    throw error;
  } finally {
    signal.removeEventListener("abort", onParentAbort);
  }
  if (warmupError)
    throw new AgentCoreCLIError(`Agent '${runtime.name}' failed to start: ${warmupError.message}`);
}
