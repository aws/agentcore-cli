import { createInterface } from "node:readline/promises";
import z from "zod";
import { enclosingProjectRoot, isV0Project } from "../../../core/project/fsUtils";
import { declaresNothingDeployable } from "../../../core/project/spec";
import { runV0Deploy, type V0DeployRunner } from "../../../core/project/legacy/deploy";
import { assertNoPendingMigration } from "../../../core/project/migrate/journal";
import { overridesSomething, targetOverrideOf } from "../../../core/project/targetOverrides";
import {
  LegacyDeployError,
  LegacyDeployWarningExit,
  ProjectStateError,
  UserCancellationError,
} from "../../../errors";
import type { AppIO } from "../../../io";
import { DEFAULT_TARGET_NAME } from "../../../projectSchemas/aws-targets";
import {
  CommandRunMetricEventKey,
  createHandler,
  flag,
  GlobalConfigAccessorKey,
  ProjectKey,
  type Context,
  type Middleware,
} from "../../../router";
import { JsonRendererKey } from "../../../tui";
import { runWithProgress } from "../../../tui/progress";
import { JsonKey, RegionExplicitKey, RegionKey } from "../../keys";
import { renderJsonError } from "../../utils";
import type {
  DeployResult,
  Project,
  ProjectManager,
  TeardownConfirmationHandler,
  WorkloadBuildMode,
  WorkloadBuilds,
} from "../types";

export type DeployProjectHandlerConfig = {
  projectManager: ProjectManager;
  io: AppIO;
  middlewares?: Middleware[];
  runV0Deploy?: V0DeployRunner;
};

/** The command both entry points suggest once a deploy succeeds. */
export const DEPLOY_NEXT_STEP = "agentcore invoke";

/** The line both entry points print once a deploy finishes. */
export function deployedMessage(
  project: Project,
  targetName: string,
  result: DeployResult,
): string {
  return result.tornDown
    ? `removed project '${project.name}' from target '${targetName}'`
    : `deployed project '${project.name}' to target '${targetName}'`;
}

/**
 * The teardown question both entry points ask. Asked before synthesis, so the
 * target coordinates stand in for the stack name.
 */
export function teardownQuestion(
  projectName: string,
  target: { name: string; account: string; region: string },
): string {
  return (
    `Project '${projectName}' declares no resources to deploy. ` +
    `Deploying will delete everything deployed to target ` +
    `'${target.name}' (${target.account}/${target.region}). Continue?`
  );
}

export const createDeployProjectHandler = (config: DeployProjectHandlerConfig) =>
  createHandler({
    name: "deploy",
    description: "build and deploy project resources to an AWS target",
    middlewares: [withV0Deploy(config), ...(config.middlewares ?? [])],
    flags: [
      flag(
        "target",
        "name of the aws-targets.json entry to deploy; the default target is created " +
          "automatically from your AWS account and region on first deploy",
        z.string().default(DEFAULT_TARGET_NAME),
      ),
      flag(
        "yes",
        "confirm removing the target's stack when the project declares nothing to deploy",
        z.boolean().default(false),
      ),
      flag(
        "skip-bootstrap",
        "do not check or create the CDK bootstrap stack; use when the target's account " +
          "is bootstrapped by someone else (e.g. CloudFormation StackSets)",
        z.boolean().default(false),
      ),
    ],
    handle: async (ctx, flags) => {
      // withProject has already resolved the enclosing project.
      const project = ctx.require(ProjectKey);
      recordProjectResourceCounts(ctx, project);
      const jsonOutput = ctx.require(JsonKey);
      if (project.legacy) {
        await delegateV0Deploy(
          config,
          ctx,
          {
            projectRoot: project.rootPath,
            target: flags.target,
            yes: flags.yes,
            json: jsonOutput,
          },
          flags["skip-bootstrap"],
        );
        return;
      }
      const canPrompt =
        !flags.yes &&
        !jsonOutput &&
        config.io.stdin.isTTY &&
        config.io.stdout.isTTY &&
        config.io.stderr.isTTY;

      // The teardown question is settled here, before the generator starts:
      // once the progress UI is mounted, nothing downstream may block on
      // interactive input.
      const confirmTeardown = await resolveTeardownDecision(
        config,
        project,
        flags.target,
        flags.yes,
        canPrompt === true,
      );

      const globalConfig = await ctx.require(GlobalConfigAccessorKey).get();
      const deployment = config.projectManager.deploy(project, {
        target: flags.target,
        region: ctx.require(RegionKey),
        confirmTeardown,
        transactionSearch: globalConfig.transactionSearch,
        disableDependencyManagement: globalConfig.disableDependencyManagement,
        skipBootstrap: flags["skip-bootstrap"],
        onWorkloadBuilds: (builds) => recordBuildTypeCounts(ctx, builds),
        onTargetResolved: (target, targetCount) =>
          recordTargetOverrideUsage(ctx, project, target.name, targetCount),
      });
      // Progress goes to stderr, keeping stdout for machine output. --json
      // forces the plain path so no ANSI reaches a scripted caller's stderr.
      let result: DeployResult;
      try {
        result = await runWithProgress(deployment, {
          io: config.io,
          interactive: jsonOutput ? false : undefined,
        });
      } catch (error) {
        if (jsonOutput) renderJsonError(ctx, error);
        throw error;
      }

      const message = deployedMessage(project, flags.target, result);
      config.io.stderr.write(`${message}\n`);
      if (jsonOutput) {
        ctx.require(JsonRendererKey).renderJson({ message, ...result });
        return;
      }
      if (!result.tornDown) config.io.stderr.write(`next step:\n  ${DEPLOY_NEXT_STEP}\n`);
    },
  });

/**
 * Records how many runtimes and harnesses deploy with each build type. Deploy
 * reports the effective build modes, after Dockerfile auto-detection, through
 * DeployProjectInput.onWorkloadBuilds; pass this as that callback.
 */
export function recordBuildTypeCounts(ctx: Context, builds: WorkloadBuilds): void {
  const entries = Object.entries(builds);
  const count = (kind: "runtime" | "harness", build: WorkloadBuildMode) =>
    entries.filter(([key, value]) => key.startsWith(`${kind}/`) && value === build).length;
  ctx.value(CommandRunMetricEventKey)?.setAttributes({
    project_runtime_codezip_count: count("runtime", "CodeZip"),
    project_runtime_container_count: count("runtime", "Container"),
    project_runtime_container_local_count: count("runtime", "ContainerLocal"),
    project_runtime_container_uri_count: count("runtime", "ContainerUri"),
    project_harness_container_count: count("harness", "Container"),
    project_harness_container_local_count: count("harness", "ContainerLocal"),
  });
}

/**
 * Records which kinds of field the deployed target overrides, and how many targets the project
 * has. Flags and counts only: an override's values can be account details. Deploy reports the
 * target once it resolves through DeployProjectInput.onTargetResolved; pass this as that callback.
 */
export function recordTargetOverrideUsage(
  ctx: Context,
  project: Project,
  targetName: string,
  targetCount: number,
): void {
  const override = targetOverrideOf(project.spec, targetName);
  const runtimes = Object.values(override?.runtimes ?? {}).filter(overridesSomething);
  const projectTags = Object.keys(override?.tags ?? {}).length > 0;
  ctx.value(CommandRunMetricEventKey)?.setAttributes({
    deploy_target_count: targetCount,
    target_overrides_used: projectTags || runtimes.length > 0,
    target_override_runtime_count: runtimes.length,
    target_override_network: runtimes.some(
      (runtime) =>
        runtime.networkMode !== undefined || Object.keys(runtime.networkConfig ?? {}).length > 0,
    ),
    target_override_env_vars: runtimes.some((runtime) => (runtime.envVars?.length ?? 0) > 0),
    target_override_tags:
      projectTags || runtimes.some((runtime) => Object.keys(runtime.tags ?? {}).length > 0),
  });
}

export function recordProjectResourceCounts(ctx: Context, project: Project): void {
  const { spec } = project;
  ctx.value(CommandRunMetricEventKey)?.setAttributes({
    project_runtime_count: spec.runtimes.length,
    project_memory_count: spec.memories.length,
    project_knowledge_base_count: spec.knowledgeBases.length,
    project_credential_count: spec.credentials.length,
    project_evaluator_count: spec.evaluators.length,
    project_online_eval_config_count: spec.onlineEvalConfigs.length,
    project_gateway_count: spec.agentCoreGateways.length,
    project_tool_runtime_count: spec.toolRuntimes?.length ?? 0,
    project_policy_engine_count: spec.policyEngines.length,
    project_config_bundle_count: spec.configBundles.length,
    project_harness_count: spec.harnesses.length,
    project_payment_manager_count: spec.payments?.length ?? 0,
    project_gateway_target_count: spec.agentCoreGateways.reduce(
      (count, gateway) => count + gateway.targets.length,
      0,
    ),
    project_policy_count: spec.policyEngines.reduce(
      (count, engine) => count + engine.policies.length,
      0,
    ),
    project_runtime_endpoint_count: spec.runtimes.reduce(
      (count, runtime) => count + Object.keys(runtime.endpoints ?? {}).length,
      0,
    ),
    project_payment_connector_count:
      spec.payments?.reduce((count, manager) => count + manager.connectors.length, 0) ?? 0,
    project_memory_strategy_count: spec.memories.reduce(
      (count, memory) => count + memory.strategies.length,
      0,
    ),
    project_knowledge_base_data_source_count: spec.knowledgeBases.reduce(
      (count, knowledgeBase) => count + knowledgeBase.dataSources.length,
      0,
    ),
  });
}

/**
 * Direct deploy must detect v0 before withProject parses it. This lets the v0
 * deployer repair projects whose CDK dependency predates the translated view.
 */
function withV0Deploy(config: DeployProjectHandlerConfig): Middleware {
  return (handler) => ({
    name: () => handler.name(),
    description: () => handler.description(),
    flags: () => handler.flags(),
    arguments: () => handler.arguments(),
    doesSupportTui: () => handler.doesSupportTui(),
    children: () => handler.children(),
    handle: async (ctx, flags, args) => {
      const projectRoot = enclosingProjectRoot(process.cwd());
      if (projectRoot && (await isV0Project(projectRoot))) {
        await delegateV0Deploy(
          config,
          ctx,
          {
            projectRoot,
            target: flags.target as string,
            yes: flags.yes as boolean,
            json: ctx.require(JsonKey),
          },
          flags["skip-bootstrap"] as boolean,
        );
        return;
      }
      await handler.handle(ctx, flags, args);
    },
  });
}

async function delegateV0Deploy(
  config: DeployProjectHandlerConfig,
  ctx: Context,
  input: Parameters<V0DeployRunner>[0],
  skipBootstrap: boolean,
): Promise<void> {
  // Unlike --region, this can't be dropped with a warning: v0 has no such option
  // and auto-bootstraps under --yes, the very mutation the flag forbids.
  if (skipBootstrap) {
    throw new ProjectStateError(
      "--skip-bootstrap isn't available for v0 projects. " +
        "Run `agentcore migrate` to use it with the v1 deploy.",
    );
  }
  // A migration stopped while writing the files leaves a v0 spec beside a v1 CDK
  // app; the v0 deployer mustn't deploy that.
  await assertNoPendingMigration(input.projectRoot, input.target);
  // --region is a v1 global flag that still resolves (and defaults) for every
  // command, but v0 deploys have no such flag -- they resolve region entirely
  // from aws-targets.json's saved target, falling back to AWS_REGION or the AWS
  // profile. An explicitly passed --region is otherwise silently discarded on
  // this path, trading what used to be a loud "unknown option" failure for an
  // invisible no-op; warn regardless of --json since stderr is informational,
  // not part of the JSON contract.
  if (ctx.value(RegionExplicitKey)) {
    config.io.stderr.write(
      "--region is ignored for v0 projects; v0 uses the target's region from " +
        "aws-targets.json, or AWS_REGION / your AWS profile.\n",
    );
  }
  if (!input.json) {
    config.io.stderr.write(
      "This is a v0 project; running the latest v0 AgentCore CLI deploy in compatibility mode.\n",
    );
  }
  const exitCode = await (config.runV0Deploy ?? runV0Deploy)(input);
  ctx.value(CommandRunMetricEventKey)?.setAttributes({ legacy_deploy_exit_code: exitCode });
  if (exitCode === 2) throw new LegacyDeployWarningExit();
  if (exitCode !== 0) throw new LegacyDeployError(exitCode);
}

/**
 * Resolves the teardown question before the deploy generator starts. The
 * returned handler never blocks on input: it is a pre-answered decision the
 * backend consults if synthesis confirms the deploy would remove the stack.
 */
async function resolveTeardownDecision(
  config: DeployProjectHandlerConfig,
  project: Project,
  targetName: string,
  confirmed: boolean,
  canPrompt: boolean,
): Promise<TeardownConfirmationHandler> {
  if (confirmed) return async () => true;

  if (canPrompt && declaresNothingDeployable(project)) {
    // An undefined target cannot have a stack to tear down: deploy either
    // rejects the name or provisions a fresh default, and the backend then
    // fails with "no stack ... to remove" before consulting the decision.
    const target = await config.projectManager.resolveTarget(project, { target: targetName });
    if (target) {
      if (!(await promptForTeardown(config.io, project.name, target))) {
        throw new UserCancellationError();
      }
      return async () => true;
    }
  }

  // Non-interactive, --json, or the spec-level check missed (see
  // declaresNothingDeployable): the backend's own zero-resource check throws
  // the "re-run with --yes" ProjectStateError when this declines.
  return async () => false;
}

async function promptForTeardown(
  io: AppIO,
  projectName: string,
  target: { name: string; account: string; region: string },
): Promise<boolean> {
  const readline = createInterface({ input: io.stdin, output: io.stderr });
  try {
    const cancelled = new Promise<never>((_resolve, reject) => {
      const cancel = () => reject(new UserCancellationError());
      readline.once("SIGINT", cancel);
      readline.once("close", cancel);
    });
    const answer = await Promise.race([
      readline.question(`${teardownQuestion(projectName, target)} (y/N) `),
      cancelled,
    ]);
    return /^(?:y|yes)$/i.test(answer.trim());
  } finally {
    readline.close();
  }
}
