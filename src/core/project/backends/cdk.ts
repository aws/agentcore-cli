import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  GetTemplateCommand,
  ListStackResourcesCommand,
  type Stack,
} from "@aws-sdk/client-cloudformation";
import { parse as parseYaml } from "yaml";
import { MalformedServiceResponseError, ProjectStateError } from "../../../errors/errors";
import type {
  BuildProjectInput,
  DeployResult,
  Project,
  ProjectEvent,
  DeployableResource,
  ResolvedDeployedResource,
  ResolvedProjectResource,
  LocalWorkloadSources,
  WorkloadBuilds,
  WorkloadKey,
} from "../../../handlers/project/types";
import { stageBoxCodeZip } from "./boxCodeZip";
import { awsCliWarnings, stageBoxContainers } from "./boxContainer";
import { boxLocalProfileFile, otelOn, runtimeRunsInBox } from "../templates/boxProfile";
import { agentStartsUnderOtel } from "../runtimeProfile/rules/additions";
import { BOX_RELEASE, boxDownloadMessage, resolveBoxLinuxBuild } from "./boxRelease";
import {
  assertCdkFeatureSupport,
  cdkCompatibilityWarning,
  cdkFeaturesFor,
} from "./cdk/compatibility";
import {
  assertSupportedBuildTransitions,
  byoExecutionRoleWarning,
  hasLocalContainerBuilds,
  resolveWorkloads,
  type DeployedTemplate,
  type ManagedRepository,
} from "./cdk/localContainers";
import { buildxDriverWarning, checkArm64Builder, selectBuildxBuilder } from "./cdk/arm64Builder";
import { checkAmd64Builder } from "./cdk/amd64Builder";
import type { ProjectRuntime } from "../../../projectSchemas/runtime";
import { localImageBuilds } from "./cdk/localImages";
import { resolveCdkDockerExecutable } from "../../dev/containerTool";
import { syncCdkDependencies } from "./cdk/dependencies";
import { declaresNothingDeployable } from "../spec";
import { prepareTargetSettings } from "./cdk/targetSettings";
import { defaultSource, type AssetSource } from "../source";
import {
  createLineSplitter,
  FsReadWriteJson,
  ProcessFailedError,
  requireTool,
  runProcess,
  type ProcessRunner,
  type ReadWriteJson,
} from "../../../io";
import { withEvents, withOutputEvents } from "../events";
import type { Logger } from "../../../logging";
import type { AwsDeploymentTarget } from "../../../projectSchemas/aws-targets";
import type {
  BuildBackendInput,
  DeployBackendInput,
  ProjectBackend,
  ResolveDeployedResourcesBackendInput,
  ResolveProjectResourcesBackendInput,
} from "./types";
import { createCloudFormationClient, createSecretsManagerClient } from "../../factories";
import type {
  AwsCredentials,
  CreateCloudFormationClient,
  CreateSecretsManagerClient,
} from "../../types";
import { boxTelemetrySecrets } from "../boxTelemetrySecrets";
import {
  assertPaymentConnectorCredentials,
  createCredentialProvisioner,
  createCredentialRemover,
  orphanedCredentials,
  providerRefFromRecorded,
  type CredentialProviderCalls,
  type CredentialProviderRef,
  type CredentialProvisioner,
  type CredentialRemover,
  type DeployedCredentials,
} from "./cdk/credentials";
import {
  assertPlatformVersions,
  runtimePlatformVersions,
  assertPrivateVpcs,
  countDeployableResources,
  stackArtifactForTarget,
  synthCommand,
  type StackArtifact,
} from "./cdk/assembly";
import {
  boundStackName,
  readDeployedState,
  removeTargetState,
  stackReferenceOf,
  updateTargetState,
} from "./cdk/deployedState";
import {
  orphanedTelemetrySecrets,
  provisionTelemetrySecrets,
  pruneTelemetrySecrets,
  removeTelemetrySecrets,
  secretsManagerCalls,
  telemetrySecretFieldsOfOtherTargets,
  telemetrySecretRecords,
  telemetrySecretsOfOtherTargets,
  type DeployedTelemetrySecrets,
  type TelemetrySecretCalls,
} from "./cdk/telemetrySecrets";
import {
  bootstrapStackReader,
  createCloudFormationStackReader,
  probeBootstrap,
  resolveAwsAccount,
  type AccountResolver,
  type BootstrapProbe,
} from "./cdk/environment";
import {
  createCdkCredentialResolver,
  createCdkRunner,
  loadBootstrapTemplate,
  type BootstrapTemplateLoader,
  type CdkCredentialResolver,
  type CdkOperation,
  type CdkRunner,
  type CdkRunOptions,
  type CdkRunResult,
  type CdkCredentialProvider,
} from "./cdk/toolkit";
import {
  createPaymentConnectorAuthorizationUrlReporter,
  type PaymentConnectorAuthorizationUrlReporter,
} from "./cdk/paymentConnectorAuthorizationUrls";
import { describeStack } from "./cdk/stackReader";

type StackDescriber = typeof describeStack;

/** The telemetry secrets of one deployment target, and how deploy reaches them. */
interface TelemetrySecretsOfTarget {
  readonly calls: TelemetrySecretCalls;
  /** The secrets the target records, by name. */
  readonly recorded: DeployedTelemetrySecrets;
  /** The ARNs another deployment target records, which deploy never deletes. */
  readonly kept: ReadonlySet<string>;
}

/**
 * How many trailing Toolkit lines an operation keeps for error context. Matches
 * the cap streamProcess uses for a failed subprocess's captured output.
 */
const MAX_ERROR_OUTPUT_LINES = 20;

function unresolvedCredentialName(error: unknown): string | undefined {
  if (!(error instanceof ProcessFailedError)) return undefined;

  return (
    error.message.match(
      /Credential "([^"]+)" (?:not found|has no clientSecretArn) in deployed state/,
    )?.[1] ??
    error.message.match(
      /references credential "([^"]+)", but no deployed credential provider(?: ARN)? was found/,
    )?.[1]
  );
}

// Payment output keys drop underscores the same way AgentCorePayments' toCdkId does.
function cdkId(name: string): string {
  return name.replace(/_/g, "");
}

function stackExportName(stackName: string, ...parts: string[]): string {
  return [stackName, ...parts]
    .map((part) => part.replace(/_/g, "-").replace(/[^a-zA-Z0-9:-]/g, ""))
    .join("-");
}

function findDeployedResourceId(
  stack: Stack,
  input: Pick<ResolvedDeployedResource, "resourceType" | "name">,
): string | undefined {
  if (!stack.StackName) return undefined;
  const exportResourceName = input.name.replaceAll("_", "-");
  const exportName = {
    runtime: `${stack.StackName}-${exportResourceName}-RuntimeId`,
    harness: `${stack.StackName}-Harness-${exportResourceName}-Id`,
    gateway: `${stack.StackName}-Gateway-${exportResourceName}-Id`,
  }[input.resourceType];
  return stack.Outputs?.find((output) => output.ExportName === exportName)?.OutputValue;
}

export type TransactionSearchEnabler = (
  target: AwsDeploymentTarget,
  credentials: AwsCredentials,
) => Promise<void>;

export type CdkBackendConfig = {
  logger: Logger;
  runner?: ProcessRunner;
  checkTool?: typeof requireTool;
  json?: ReadWriteJson;
  /** Where the CDK package.json this CLI vends is read from, as the pins to sync to. */
  source?: AssetSource;
  createCloudFormationClient?: CreateCloudFormationClient;
  /** The Secrets Manager client deploy writes the box profiles' telemetry secrets with. */
  createSecretsManagerClient?: CreateSecretsManagerClient;
  /** Identity client used to provision the project's credential providers. */
  identity: CredentialProviderCalls;
  cdk?: CdkRunner;
  resolveCredentials?: CdkCredentialResolver;
  bootstrap?: BootstrapProbe;
  enableTransactionSearch: TransactionSearchEnabler;
  resolveAccount?: AccountResolver;
  loadBootstrapTemplate?: BootstrapTemplateLoader;
  provisionCredentials?: CredentialProvisioner;
  removeCredentials?: CredentialRemover;
  describeStack?: StackDescriber;
  reportPaymentConnectorAuthorizationUrls?: PaymentConnectorAuthorizationUrlReporter;
  /** The environment box downloads read (HOME for the box cache); process.env by default. */
  processEnv?: NodeJS.ProcessEnv;
  checkLocalBuilder?: typeof checkArm64Builder;
  resolveContainerExecutable?: () => Promise<string>;
  assertCdkFeatures?: typeof assertCdkFeatureSupport;
};

/**
 * A warning for each runtime of `spec` that runs its agent in a box with OTEL on, and whose
 * AgentCore Runtime profile in `boxNetworks` does not start the agent under opentelemetry-instrument:
 * build starts only a command of the venv's Python under it, and the agent then sends no traces.
 */
export function boxOtelWarnings(
  spec: Project["spec"],
  boxNetworks: BuildBackendInput["boxNetworks"],
): string[] {
  return spec.runtimes
    .filter((runtime) => runtimeRunsInBox(spec, runtime) && otelOn(runtime))
    .filter((runtime) => {
      const profile = boxNetworks.find(
        (network) => network.runtime === runtime.name,
      )?.runtimeProfile;
      return profile !== undefined && !agentStartsUnderOtel(profile);
    })
    .map(
      (runtime) =>
        `Runtime '${runtime.name}' runs its agent in a box, and [agent] command in ` +
        `${boxLocalProfileFile(runtime.name)} does not run the venv's Python, so on AgentCore ` +
        "Runtime the agent does not start under opentelemetry-instrument and sends no traces. Run " +
        "the agent with the venv's Python, or set instrumentation.enableOtel to false.",
    );
}

// Stacks in these states hold no deployed workloads: deleted, rolled back after a
// failed first create, or a change set created but never executed.
const NOT_DEPLOYED_STACK_STATUSES = new Set([
  "DELETE_COMPLETE",
  "ROLLBACK_COMPLETE",
  "REVIEW_IN_PROGRESS",
]);

function isAuthorizationError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  return (
    status === 403 ||
    ["AccessDenied", "AccessDeniedException", "UnauthorizedOperation"].includes(error.name)
  );
}

/** Which CPU architectures the project's ContainerLocal workloads need. */
function localContainerArchitectures(
  runtimes: readonly ProjectRuntime[],
  builds: WorkloadBuilds,
): { needsArm64: boolean; needsAmd64: boolean } {
  let needsArm64 = false;
  let needsAmd64 = false;
  for (const runtime of runtimes) {
    const key: WorkloadKey = `runtime/${runtime.name}`;
    if (builds[key] !== "ContainerLocal") continue;
    const isX86 =
      (runtime.cpuConfigurations?.length ?? 0) > 0 &&
      runtime.cpuConfigurations!.some((c) => c.architecture === "X86_64");
    if (isX86) needsAmd64 = true;
    else needsArm64 = true;
  }
  for (const [key, build] of Object.entries(builds)) {
    if (key.startsWith("harness/") && build === "ContainerLocal") needsArm64 = true;
  }
  return { needsArm64, needsAmd64 };
}

/** Builds and deploys projects through the scaffolded CDK app. */
export class CdkBackend implements ProjectBackend {
  private readonly logger: Logger;
  private readonly runner: ProcessRunner;
  private readonly checkTool: typeof requireTool;
  private readonly json: ReadWriteJson;
  private readonly source: AssetSource;
  private readonly cdk: CdkRunner;
  private readonly resolveCredentials: CdkCredentialResolver;
  private readonly bootstrap: BootstrapProbe;
  private readonly enableTransactionSearch: TransactionSearchEnabler;
  private readonly resolveAccount: AccountResolver;
  private readonly loadBootstrapTemplate: BootstrapTemplateLoader;
  private readonly provisionCredentials: CredentialProvisioner;
  private readonly removeCredentials: CredentialRemover;
  private readonly describeStack: StackDescriber;
  private readonly reportPaymentConnectorAuthorizationUrls: PaymentConnectorAuthorizationUrlReporter;
  private readonly processEnv: NodeJS.ProcessEnv;
  private readonly checkLocalBuilder: typeof checkArm64Builder;
  private readonly resolveContainerExecutable: () => Promise<string>;
  private readonly assertCdkFeatures: typeof assertCdkFeatureSupport;
  private readonly createCloudFormationClient: CreateCloudFormationClient;
  private readonly createSecretsManagerClient: CreateSecretsManagerClient;

  constructor(config: CdkBackendConfig) {
    this.logger = config.logger;
    this.processEnv = config.processEnv ?? process.env;
    this.createSecretsManagerClient =
      config.createSecretsManagerClient ?? createSecretsManagerClient;
    this.runner = config.runner ?? runProcess;
    this.checkLocalBuilder = config.checkLocalBuilder ?? checkArm64Builder;
    this.resolveContainerExecutable =
      config.resolveContainerExecutable ?? (() => resolveCdkDockerExecutable());
    this.assertCdkFeatures = config.assertCdkFeatures ?? assertCdkFeatureSupport;
    this.createCloudFormationClient =
      config.createCloudFormationClient ?? createCloudFormationClient;
    this.checkTool = config.checkTool ?? requireTool;
    this.json = config.json ?? new FsReadWriteJson({ logger: config.logger });
    this.source = config.source ?? defaultSource();
    this.cdk = config.cdk ?? createCdkRunner(config.logger);
    this.resolveCredentials =
      config.resolveCredentials ?? createCdkCredentialResolver(config.logger);
    const readStack = createCloudFormationStackReader(
      config.createCloudFormationClient ?? createCloudFormationClient,
    );
    const readBootstrapStack = bootstrapStackReader(readStack);
    this.bootstrap =
      config.bootstrap ??
      ((region, credentials, qualifier) =>
        probeBootstrap(region, credentials, readBootstrapStack, qualifier));
    this.enableTransactionSearch = config.enableTransactionSearch;
    this.resolveAccount = config.resolveAccount ?? resolveAwsAccount;
    this.loadBootstrapTemplate = config.loadBootstrapTemplate ?? loadBootstrapTemplate;
    this.provisionCredentials =
      config.provisionCredentials ?? createCredentialProvisioner(config.identity);
    this.removeCredentials = config.removeCredentials ?? createCredentialRemover(config.identity);
    this.describeStack =
      config.describeStack ??
      ((region, credentials, stackName) =>
        describeStack(region, credentials, stackName, (name) =>
          readStack(name, region, credentials),
        ));
    this.reportPaymentConnectorAuthorizationUrls =
      config.reportPaymentConnectorAuthorizationUrls ??
      createPaymentConnectorAuthorizationUrlReporter(config.createCloudFormationClient);
  }

  // Local prerequisites for synth. Checked before any AWS mutation so a missing
  // toolchain or dependencies fails without having provisioned credentials.
  private async *ensureCdkDependencies(
    project: Project,
    input: BuildProjectInput & BuildBackendInput & { lenient?: boolean },
  ): AsyncGenerator<ProjectEvent, void> {
    const cdkDir = this.cdkDirectory(project);
    await this.checkTool("npm", "Install Node.js: https://nodejs.org/");
    // The sync installs a missing node_modules, unless the user manages dependencies
    // themselves or there is no package.json to install from.
    if (
      !existsSync(join(cdkDir, "node_modules")) &&
      (input.disableDependencyManagement || !existsSync(join(cdkDir, "package.json")))
    ) {
      throw new ProjectStateError(
        `CDK dependencies are missing for project '${project.name}'. ` +
          `Run 'npm install' in ${cdkDir}.`,
      );
    }
    yield* syncCdkDependencies({
      cdkDirectory: cdkDir,
      vendedManifest: await this.source.read("cdk/package.json"),
      json: this.json,
      runner: this.runner,
      logger: this.logger,
      disabled: input.disableDependencyManagement,
      lenient: input.lenient,
    });
    // The zip carries box and the image its box profile, so both are staged before synth packages
    // the code. The box release downloads only when a CodeZip runtime runs in a box, and its notice
    // goes out when the download starts, not once staging ends.
    yield* withEvents(async (emit) => {
      // Every box runtime ships the pinned box: build set each box.version to it.
      const box = () =>
        resolveBoxLinuxBuild(this.processEnv, {
          runner: this.runner,
          release: BOX_RELEASE,
          onDownload: (download) =>
            emit({ type: "step", message: boxDownloadMessage(download, "AgentCore Runtime") }),
        });
      await stageBoxCodeZip(project, input.boxNetworks, box);
      await stageBoxContainers(project, input.boxNetworks);
    });
    for (const message of awsCliWarnings(project, input.boxNetworks)) {
      yield { type: "warning", message };
    }
  }

  private async *synthesize(
    project: Project,
    explainUndeployedCredentials: boolean,
    builds: WorkloadBuilds,
    boxNetworks: BuildBackendInput["boxNetworks"],
  ): AsyncGenerator<ProjectEvent, void> {
    for (const message of boxOtelWarnings(project.spec, boxNetworks)) {
      yield { type: "warning", message };
    }

    const compatibilityWarning = await cdkCompatibilityWarning(this.cdkDirectory(project));
    if (compatibilityWarning) {
      yield { type: "warning", message: compatibilityWarning };
    }

    yield { type: "step", message: "synthesizing CloudFormation templates" };
    try {
      yield* withOutputEvents((emit) => {
        // Chunks still go to the debug log whole; the splitter reassembles them
        // into lines for the live progress tail.
        const lines = createLineSplitter(emit);
        return this.runner(synthCommand(this.assemblyDirectory(project)), {
          cwd: this.cdkDirectory(project),
          onOutput: (chunk) => {
            this.logger.debug(chunk);
            lines.push(chunk);
          },
        }).finally(() => lines.flush());
      });
    } catch (error) {
      const credentialName = explainUndeployedCredentials
        ? unresolvedCredentialName(error)
        : undefined;
      if (credentialName) {
        throw new ProjectStateError(
          `Project build cannot resolve credential "${credentialName}" before its first deployment. ` +
            `Run 'agentcore deploy' to provision the credential and build the project.`,
          { cause: error, meta: { credentialName } },
        );
      }
      throw error;
    }
  }

  public async *build(
    project: Project,
    input: BuildProjectInput & BuildBackendInput,
  ): AsyncGenerator<ProjectEvent, void> {
    const configuredTargets = await prepareTargetSettings(project.rootPath, this.json, this.source);
    yield* this.ensureCdkDependencies(project, input);
    const { builds, local } = resolveWorkloads(project);
    // An older CDK package would silently drop settings it does not know.
    await this.assertCdkFeatures(
      this.cdkDirectory(project),
      cdkFeaturesFor(builds, project.spec),
      this.runner,
      {
        dependenciesManaged: !input.disableDependencyManagement,
      },
    );
    yield* this.synthesize(project, true, builds, input.boxNetworks);
    for (const target of configuredTargets) {
      await stackArtifactForTarget(this.json, this.assemblyDirectory(project), target.name, target);
    }
    yield* this.buildLocalImages(project, builds, local);
  }

  /**
   * Builds, but does not push, each ContainerLocal image from the staged context
   * in the synthesized assembly, so `agentcore build` catches Dockerfile errors
   * without AWS credentials. `agentcore deploy` builds and publishes through CDK.
   */
  private async *buildLocalImages(
    project: Project,
    builds: WorkloadBuilds,
    local: LocalWorkloadSources,
  ): AsyncGenerator<ProjectEvent, void> {
    if (!hasLocalContainerBuilds(builds)) return;
    const images = await localImageBuilds(
      this.json,
      this.assemblyDirectory(project),
      project.name,
      builds,
    );
    if (images.length === 0) return;
    const executable = await this.resolveContainerExecutable();
    const { needsArm64, needsAmd64 } = localContainerArchitectures(project.spec.runtimes, builds);
    // Respect the user's BUILDX_BUILDER env var — do not call selectBuildxBuilder here.
    // The build path inherits the user's builder choice; selectBuildxBuilder is for deploy
    // where CDK needs builder coordination.
    const userBuilder = process.env.BUILDX_BUILDER;
    const buildxOpts = userBuilder ? { buildxBuilder: userBuilder } : {};
    let load = false;
    if (needsAmd64) {
      yield { type: "step", message: `checking that ${executable} can build Linux AMD64 images` };
      const amd64Report = await checkAmd64Builder(
        this.runner,
        project.rootPath,
        executable,
        buildxOpts,
      );
      if (amd64Report.buildx) load = true;
    }
    if (needsArm64) {
      yield { type: "step", message: `checking that ${executable} can build Linux ARM64 images` };
      const report = await this.checkLocalBuilder(
        this.runner,
        project.rootPath,
        executable,
        buildxOpts,
      );
      const warning = buildxDriverWarning(report, executable);
      if (warning) yield { type: "warning", message: warning };
      load = report.buildx !== undefined;
    }
    for (const image of images) {
      yield { type: "step", message: `building ${image.resource} image ${image.tag}` };
      try {
        yield* withOutputEvents((emit) => {
          const lines = createLineSplitter(emit);
          return this.runner(image.command(executable, { load }), {
            cwd: image.directory,
            onOutput: (chunk) => {
              this.logger.debug(chunk);
              lines.push(chunk);
            },
          }).finally(() => lines.flush());
        });
      } catch (error) {
        // The failing command ran in the staged copy inside the assembly; name the
        // project directory and Dockerfile the image is actually built from.
        const source = local.get(image.resource as WorkloadKey);
        const from = source
          ? ` Build context: ${source.context}/ (COPY and ADD paths resolve against it); ` +
            `Dockerfile: ${source.context}/${source.dockerfile}.`
          : "";
        throw new ProjectStateError(
          `Building the ${image.resource} image failed.${from}\n\n` +
            (error instanceof Error ? error.message : String(error)),
          { cause: error },
        );
      }
    }
  }

  public async *deploy(
    project: Project,
    input: DeployBackendInput,
  ): AsyncGenerator<ProjectEvent, DeployResult> {
    const { target } = input;
    yield { type: "step", message: `verifying AWS account ${target.account}` };
    const credentials = await this.credentialsForTarget(target);

    // Fail on local setup errors (missing toolchain/deps) and malformed state
    // before any AWS mutation, so a local problem never leaves credentials
    // provisioned or the stack ARN unrecorded.
    // A project that declares nothing is about to have its stack removed, and a
    // dependency problem must not keep that from happening.
    yield* this.ensureCdkDependencies(project, {
      ...input,
      lenient: declaresNothingDeployable(project),
    });
    const { builds, local } = input.workloadBuilds
      ? { builds: input.workloadBuilds, local: input.localWorkloads ?? new Map() }
      : resolveWorkloads(project);
    const state = await readDeployedState(this.json, project.rootPath);
    const deployedState = state.targets[target.name];
    const boundName = boundStackName(deployedState, target.account, target.region);
    const assertSameStack = (name: string) => {
      if (boundName && name !== boundName) {
        throw new ProjectStateError(
          `Target '${target.name}' is bound to CloudFormation stack '${boundName}', but its configured stack name resolves to '${name}'. ` +
            `Set stackName to '${boundName}' to update the existing stack, or use a new target for a separate deployment.`,
        );
      }
    };
    if (target.stackName) {
      assertSameStack(target.stackName);
      const existing = await this.describeStack(target.region, credentials, target.stackName);
      const recordedStack = deployedState?.stackArn
        ? existing?.StackId === deployedState.stackArn
        : boundName === target.stackName;
      if (
        existing &&
        !recordedStack &&
        !(
          existing.Tags?.some(
            (tag) => tag.Key === "agentcore:project-name" && tag.Value === project.name,
          ) &&
          existing.Tags?.some(
            (tag) => tag.Key === "agentcore:target-name" && tag.Value === target.name,
          )
        )
      ) {
        throw new ProjectStateError(
          `CloudFormation stack '${target.stackName}' already exists and is not tagged for project '${project.name}' and target '${target.name}'. Choose a different stackName.`,
        );
      }
    }
    await prepareTargetSettings(project.rootPath, this.json, this.source);
    // CDK builds and publishes ContainerLocal images with CDK_DOCKER and the
    // BUILDX_BUILDER chosen here, so the check runs on that same builder.
    let containerExecutable: string | undefined;
    let buildxBuilder: string | undefined;
    // Before any AWS mutation: an older CDK package would silently drop settings.
    await this.assertCdkFeatures(
      this.cdkDirectory(project),
      cdkFeaturesFor(builds, project.spec),
      this.runner,
      {
        dependenciesManaged: !input.disableDependencyManagement,
      },
    );
    if (hasLocalContainerBuilds(builds)) {
      containerExecutable = await this.resolveContainerExecutable();
      const { needsArm64, needsAmd64 } = localContainerArchitectures(project.spec.runtimes, builds);
      const selection = await selectBuildxBuilder(
        this.runner,
        project.rootPath,
        containerExecutable,
      );
      buildxBuilder = selection.buildxBuilder;
      if (needsAmd64) {
        yield {
          type: "step",
          message: `checking that ${containerExecutable} can build Linux AMD64 images`,
        };
        await checkAmd64Builder(this.runner, project.rootPath, containerExecutable, {
          ...(buildxBuilder && { buildxBuilder }),
        });
      }
      if (needsArm64) {
        yield {
          type: "step",
          message: `checking that ${containerExecutable} can build Linux ARM64 images`,
        };
        const report = await this.checkLocalBuilder(
          this.runner,
          project.rootPath,
          containerExecutable,
          { ...(buildxBuilder && { buildxBuilder }) },
        );
        const warning = selection.warning ?? buildxDriverWarning(report, containerExecutable);
        if (warning) yield { type: "warning", message: warning };
      }
      const roleWarning = byoExecutionRoleWarning(local);
      if (roleWarning) yield { type: "warning", message: roleWarning };
    }

    // Read before provisioning rewrites the credentials map: it is the only record
    // of what this target provisioned, so it is the only way to find a provider whose
    // credential has since left the spec.
    const recorded = deployedState?.resources?.credentials ?? {};
    assertPaymentConnectorCredentials(project, target.name, recorded);
    const orphaned = orphanedCredentials(recorded, project.spec.credentials);
    // Read before deploy writes the secrets, for the same reason as the credentials.
    const secrets: TelemetrySecretsOfTarget = {
      calls: secretsManagerCalls(
        this.createSecretsManagerClient({ region: target.region, credentials }),
      ),
      recorded: state.targets[target.name]?.resources?.boxTelemetrySecrets ?? {},
      kept: telemetrySecretsOfOtherTargets(state, target.name),
    };
    const declaredSecrets = boxTelemetrySecrets(project.spec.name, input.boxNetworks);
    const orphanedSecrets = orphanedTelemetrySecrets(secrets.recorded, declaredSecrets);

    // Credential providers aren't stack resources; the synthesized app reads their
    // ARNs from deployed-state.json, so they must exist and be recorded before synth.
    const provisioned = yield* this.provisionCredentials(project, {
      credentials,
      region: target.region,
      targetName: target.name,
      recorded,
    });
    // Recorded every deploy (even when empty) so dropping the last credential
    // from the spec clears the stale entry instead of leaving it advertised.
    await updateTargetState(this.json, project.rootPath, target.name, {
      resources: { credentials: provisioned },
    });

    // The box on the Runtime reads its telemetry keys from these when it starts. The orphans
    // stay recorded until the stack no longer uses them, so a failed stack update forgets none.
    const stored = yield* provisionTelemetrySecrets(
      secrets.calls,
      project,
      declaredSecrets,
      this.processEnv,
    );
    await this.recordTelemetrySecrets(project, target.name, secrets.recorded, {
      ...orphanedSecrets,
      ...telemetrySecretRecords(stored, secrets.recorded),
    });

    // The CDK features were checked before provisioning, above.
    yield* this.synthesize(project, false, builds, input.boxNetworks);
    const assemblyDirectory = this.assemblyDirectory(project);
    const artifact = await stackArtifactForTarget(
      this.json,
      assemblyDirectory,
      target.name,
      target,
    );
    if (deployedState?.resources?.stackName) assertSameStack(artifact.stackName);
    // Checked against the stack this deploy is about to update, before teardown
    // detection, bootstrap, or the deploy itself touch it.
    let deployedTemplate: DeployedTemplate | undefined;
    if (Object.keys(builds).length) {
      yield { type: "step", message: "checking deployed workload build modes" };
      const result = await this.assertBuildModesUnchanged(
        project,
        target,
        credentials,
        builds,
        artifact.stackName,
      );
      if (result.warning) yield { type: "warning", message: result.warning };
      deployedTemplate = result.deployedTemplate;
    }
    this.assertCpuArchitecturesUnchanged(project, target, deployedTemplate);
    const options = {
      assemblyDirectory,
      credentials,
      region: target.region,
      ...(containerExecutable && { containerExecutable }),
      ...(buildxBuilder && { buildxBuilder }),
    };

    // Decided before the Toolkit is handed the assembly: it reads a template
    // with nothing in it as an instruction to delete the stack, and reports that
    // as an ordinary successful deploy.
    if ((await countDeployableResources(this.json, assemblyDirectory, artifact)) === 0) {
      return yield* this.teardown({
        project,
        artifact,
        input,
        options,
        orphaned,
        recorded,
        secrets: {
          ...secrets,
          recorded: { ...orphanedSecrets, ...telemetrySecretRecords(stored) },
        },
      });
    }
    await assertPrivateVpcs(
      this.json,
      assemblyDirectory,
      artifact,
      project.spec.runtimes
        .filter((runtime) => runtime.containment === "PRIVATE_VPC")
        .map((runtime) => runtime.name),
    );
    await assertPlatformVersions(
      this.json,
      assemblyDirectory,
      artifact,
      runtimePlatformVersions(project.spec.runtimes),
    );

    // Only after a real deploy is confirmed: a teardown (empty assembly) returns
    // above, so a destroy is never blocked by Transaction Search. Never fail the
    // deploy on it either — spans are best-effort, so any setup error just skips.
    // Opt out entirely via the spec.
    if (input.transactionSearch !== false) {
      yield { type: "step", message: "enabling CloudWatch Transaction Search" };
      try {
        await this.enableTransactionSearch(target, credentials);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        yield { type: "step", message: `skipping Transaction Search: ${detail}` };
      }
    }

    // A bootstrap stack provisioned outside the CLI (StackSets, an org tool) has
    // its own name, so the probe would miss it and bootstrapping would collide
    // with the resources it already owns. CDK's own version check still runs.
    if (!input.skipBootstrap) {
      const bootstrap = await this.bootstrap(target.region, credentials, target.bootstrapQualifier);
      this.logger
        .child({
          account: target.account,
          region: target.region,
          bootstrapState: bootstrap.kind,
          ...("version" in bootstrap && { bootstrapVersion: bootstrap.version }),
        })
        .debug("checked CDK bootstrap stack");

      if (bootstrap.kind !== "current") {
        const environment = `aws://${target.account}/${target.region}`;
        yield { type: "step", message: `bootstrapping ${environment}` };
        const template = await this.loadBootstrapTemplate();
        try {
          yield* this.runCdk(
            {
              kind: "bootstrap",
              environments: [environment],
              ...(target.bootstrapQualifier && { qualifier: target.bootstrapQualifier }),
              ...(template && { templateFile: template.path }),
            },
            options,
          );
        } finally {
          await template?.cleanup();
        }
      }
    }

    yield { type: "step", message: `deploying ${artifact.id} (usually takes a few minutes)` };
    const { outputs, stackArn } = yield* this.runCdk(
      { kind: "deploy", stackArtifactId: artifact.id },
      options,
    );

    // A successful deploy always has a stack ARN (CDK's DeployedStack requires
    // it). Its absence means a malformed result; fail loudly rather than return
    // success without recording the binding later commands need.
    if (!stackArn) {
      throw new MalformedServiceResponseError(
        `The CDK Toolkit reported a successful deploy of '${artifact.id}' without a stack ARN.`,
      );
    }

    // Persist the deployed stack's ARN so later commands read live resource state
    // from CloudFormation. Merged per target, so deploying one target never drops
    // another's recorded state.
    await updateTargetState(this.json, project.rootPath, target.name, {
      stackArn,
      resources: {
        bmaSession: undefined,
        ...(target.stackName && { stackName: target.stackName }),
      },
    });

    const bmaRuntimes = project.spec.runtimes.filter(
      (runtime) => runtime.bedrockManagedAgents === true,
    );
    if (bmaRuntimes.length > 0) {
      const stack = await this.describeStack(target.region, credentials, stackArn);
      const output = (...parts: string[]) =>
        stack?.Outputs?.find(
          (entry) => entry.ExportName === stackExportName(stack.StackName ?? "", ...parts),
        )?.OutputValue;
      const roleArn = output("BmaSessionRoleArn");
      const runtimeArns: string[] = [];
      for (const runtime of bmaRuntimes) {
        const arn = output(runtime.name, "RuntimeArn");
        if (arn) runtimeArns.push(arn);
      }
      if (!roleArn || runtimeArns.length !== bmaRuntimes.length) {
        throw new MalformedServiceResponseError(
          `The deployed stack '${stack?.StackName ?? artifact.stackName}' is missing BMA session role or runtime ARN outputs. ` +
            "Update @aws/agentcore-cdk in agentcore/cdk/package.json to a version with BMA session role support and deploy again.",
        );
      }
      await updateTargetState(this.json, project.rootPath, target.name, {
        resources: { bmaSession: { roleArn, runtimeArns } },
      });
    }

    // After the stack update, since a resource in it may have been using the provider
    // until this deploy removed the reference.
    yield* this.removeCredentials(project, {
      credentials,
      region: target.region,
      targetName: target.name,
      providers: orphaned,
    });
    const undeleted = yield* removeTelemetrySecrets(secrets.calls, orphanedSecrets, secrets.kept);
    yield* pruneTelemetrySecrets(
      secrets.calls,
      stored,
      telemetrySecretFieldsOfOtherTargets(state, target.name),
    );
    await this.recordTelemetrySecrets(
      project,
      target.name,
      { ...orphanedSecrets, ...telemetrySecretRecords(stored) },
      { ...undeleted, ...telemetrySecretRecords(stored) },
    );

    // Reported after the stack is up and its ARN recorded: a Quick Create
    // connector is deployed but unusable until someone follows its authorization
    // link, and that link expires minutes after the connector is created.
    yield* this.reportPaymentConnectorAuthorizationUrls(project, {
      stackName: artifact.stackName,
      region: target.region,
      credentials,
    });

    return { outputs };
  }

  /**
   * Removes the target's stack, for a deploy of a project that declares nothing
   * to deploy.
   *
   * Destroying explicitly rather than letting the Toolkit infer it from an empty
   * template is what makes this reportable: `destroy` fails loudly if the stack
   * cannot be removed, where a deploy of an empty template succeeds either way.
   */
  private async *teardown({
    project,
    artifact,
    input,
    options,
    orphaned,
    recorded,
    secrets,
  }: {
    project: Project;
    artifact: StackArtifact;
    input: DeployBackendInput;
    options: CdkRunOptions;
    /** Providers recorded for this target before the deploy that the spec no longer declares. */
    orphaned: CredentialProviderRef[];
    recorded: DeployedCredentials;
    /** Every telemetry secret recorded for this target. */
    secrets: TelemetrySecretsOfTarget;
  }): AsyncGenerator<ProjectEvent, DeployResult> {
    const { target } = input;
    if (!(await this.describeStack(target.region, options.credentials, artifact.stackName))) {
      // An earlier teardown removed the stack and recorded each secret it could not delete.
      if (Object.keys(secrets.recorded).length > 0) {
        yield {
          type: "step",
          message:
            `stack ${artifact.stackName} is gone: deploy deletes the telemetry secrets that an ` +
            "earlier teardown did not delete",
        };
        yield* this.removeTeardownSecrets(project, target.name, secrets);
        return { outputs: {}, tornDown: true };
      }
      throw new ProjectStateError(
        `Project '${project.name}' declares no resources to deploy, and no stack ` +
          `'${artifact.stackName}' exists in ${target.account}/${target.region} to remove. ` +
          `Add a resource — for example 'agentcore add runtime' — before deploying.`,
      );
    }

    const confirmed = await input.confirmTeardown({
      projectName: project.name,
      targetName: target.name,
      resourceDescription: `stack '${artifact.stackName}' and every resource in it`,
      account: target.account,
      region: target.region,
    });
    if (!confirmed) {
      throw new ProjectStateError(
        `Project '${project.name}' declares no resources to deploy, so deploying to target ` +
          `'${target.name}' would delete stack '${artifact.stackName}' and every resource in ` +
          `it. Re-run with --yes to confirm, or restore the resources the project should have.`,
      );
    }

    yield { type: "step", message: `removing stack ${artifact.stackName}` };
    yield* this.runCdk({ kind: "destroy", stackArtifactId: artifact.id }, options);
    // After the stack, since a resource in it may still be using the provider. The
    // declared credentials are included because `agentcore remove all` empties the spec
    // before the deploy that gets here, so what it recorded is all that names them.
    yield* this.removeCredentials(project, {
      credentials: options.credentials,
      region: target.region,
      targetName: target.name,
      providers: [
        ...orphaned,
        ...project.spec.credentials.map((credential) =>
          providerRefFromRecorded(credential, recorded),
        ),
      ],
    });
    // After the stack, since its Runtime may still be reading them.
    yield* this.removeTeardownSecrets(project, target.name, secrets);
    return { outputs: {}, tornDown: true };
  }

  /**
   * Deletes the telemetry secrets of a target that has no stack at this time, and removes the state
   * of the target. The state keeps only the record of each secret that deploy cannot delete, so
   * that the next deploy of the target tries again.
   */
  private async *removeTeardownSecrets(
    project: Project,
    targetName: string,
    secrets: TelemetrySecretsOfTarget,
  ): AsyncGenerator<ProjectEvent, void> {
    const undeleted = yield* removeTelemetrySecrets(secrets.calls, secrets.recorded, secrets.kept);
    await removeTargetState(this.json, project.rootPath, targetName);
    if (Object.keys(undeleted).length === 0) return;
    await updateTargetState(this.json, project.rootPath, targetName, {
      resources: { boxTelemetrySecrets: undeleted },
    });
  }

  /**
   * Records `next` as the telemetry secrets of `targetName`, unless neither it nor `previous` holds
   * one, so a project with no third-party telemetry target records nothing.
   */
  private async recordTelemetrySecrets(
    project: Project,
    targetName: string,
    previous: DeployedTelemetrySecrets,
    next: DeployedTelemetrySecrets,
  ): Promise<void> {
    if (Object.keys(previous).length === 0 && Object.keys(next).length === 0) return;
    await updateTargetState(this.json, project.rootPath, targetName, {
      resources: { boxTelemetrySecrets: Object.keys(next).length > 0 ? next : undefined },
    });
  }

  /**
   * Runs one Toolkit operation with its progress streamed as `output` events.
   * The trailing lines are also kept so a failure can carry them: the Toolkit's
   * errors are often terse ("Access Denied"), and the resource events it
   * reported just before failing are what make the error debuggable from the
   * terminal alone.
   */
  private async *runCdk(
    operation: CdkOperation,
    options: CdkRunOptions,
  ): AsyncGenerator<ProjectEvent, CdkRunResult> {
    const recent: string[] = [];
    try {
      return yield* withOutputEvents((emit) =>
        this.cdk(operation, {
          ...options,
          onOutput: (line) => {
            recent.push(line);
            if (recent.length > MAX_ERROR_OUTPUT_LINES) recent.shift();
            emit(line);
          },
        }),
      );
    } catch (error) {
      if (error instanceof Error && recent.length > 0) {
        error.message += `\n\nRecent output:\n${recent.join("\n")}`;
      }
      throw error;
    }
  }

  public async resolveDeployedResources(
    project: Project,
    input: ResolveDeployedResourcesBackendInput,
  ): Promise<ResolvedDeployedResource[]> {
    const { target } = input;
    const deployedState = await readDeployedState(this.json, project.rootPath);
    const recorded = deployedState.targets[target.name];
    const stackReference = stackReferenceOf(recorded);
    if (!stackReference) {
      throw new ProjectStateError(
        `Project '${project.name}' is not deployed to target '${target.name}'. ` +
          `Run 'agentcore deploy --target ${target.name}' first.`,
      );
    }

    const credentials = await this.credentialsForTarget(target);
    const stack = await this.describeStack(target.region, credentials, stackReference);
    if (!stack) {
      throw new ProjectStateError(
        `Project '${project.name}' is not deployed to target '${target.name}'. ` +
          `Run 'agentcore deploy --target ${target.name}' first.`,
      );
    }

    const resources = [
      ...project.spec.runtimes.map(({ name }) => ({ resourceType: "runtime" as const, name })),
      ...project.spec.harnesses.map(({ name }) => ({ resourceType: "harness" as const, name })),
      ...project.spec.agentCoreGateways.map(({ name }) => ({
        resourceType: "gateway" as const,
        name,
      })),
    ];
    return resources.flatMap((resource) => {
      const id = findDeployedResourceId(stack, resource);
      return id ? [{ ...resource, id, target, credentialProvider: credentials }] : [];
    });
  }

  public async resolveProjectResources(
    project: Project,
    input: ResolveProjectResourcesBackendInput,
  ): Promise<ResolvedProjectResource[]> {
    const { target } = input;
    const { spec } = project;
    const deployedState = await readDeployedState(this.json, project.rootPath);
    const recorded = deployedState.targets[target.name];
    const stackReference = stackReferenceOf(recorded);

    // No recorded stack means nothing was ever deployed to this target, which
    // every resource below reports as local-only.
    const stack = stackReference
      ? await this.describeStack(
          target.region,
          await this.credentialsForTarget(target),
          stackReference,
        )
      : undefined;

    const byExportName = (...parts: string[]) => {
      if (!stack?.StackName) return undefined;
      // The CDK library builds every ExportName through this shared helper
      // https://github.com/aws/agentcore-l3-cdk-constructs/blob/v1.x/src/cdk/logical-ids.ts#L84
      const want = stackExportName(stack.StackName, ...parts);
      return stack.Outputs?.find((output) => output.ExportName === want)?.OutputValue;
    };

    const byOutputKey = (key: string) =>
      stack?.Outputs?.find((output) => output.OutputKey === key)?.OutputValue;

    const asArn = (value: string | undefined) => (value ? { arn: value } : undefined);
    const asId = (value: string | undefined) => (value ? { id: value } : undefined);

    // The L3 joins a target name that two or more gateways have to its gateway with a colon.
    const gatewaysByTargetName = new Map<string, number>();
    for (const gateway of spec.agentCoreGateways) {
      for (const name of new Set((gateway.targets ?? []).map((target) => target.name))) {
        gatewaysByTargetName.set(name, (gatewaysByTargetName.get(name) ?? 0) + 1);
      }
    }

    const identifierOf = (
      resourceType: DeployableResource,
      name: string,
      owner?: string,
    ): { arn: string } | { id: string } | undefined => {
      switch (resourceType) {
        case "runtime":
          return asArn(byExportName(name, "RuntimeArn"));
        case "harness":
          return asArn(byExportName("Harness", name, "Arn"));
        case "memory":
          return asArn(byExportName("Memory", name, "Arn"));
        case "knowledge-base":
          return asArn(byExportName("KnowledgeBase", name, "Arn"));
        case "evaluator":
          return asArn(byExportName("Evaluator", name, "Arn"));
        case "online-eval":
          return asArn(byExportName("OnlineEval", name, "Arn"));
        case "gateway":
          return asArn(byExportName("Gateway", name, "Arn"));
        case "gateway-target":
          // The L3 exports an id for targets and never an ARN.
          return asId(
            (gatewaysByTargetName.get(name) ?? 0) > 1
              ? byExportName("GatewayTarget", `${owner ?? ""}:${name}`, "Id")
              : byExportName("GatewayTarget", name, "Id"),
          );
        case "policy":
          // ExportName: <StackName>-Policy-<engineName>-<policyName>-Arn
          return asArn(byExportName("Policy", owner ?? "", name, "Arn"));
        case "policy-engine":
          return asArn(byExportName("PolicyEngine", name, "Arn"));
        case "config-bundle":
          return asArn(byExportName("ConfigBundle", name, "Arn"));
        case "payment-manager":
          // @aws/agentcore-cdk's AgentCorePayments construct writes the payment
          // outputs at stack scope without an exportName, under keys built from
          // the manager name with underscores removed (its toCdkId). Therefore
          // match on the OutputKey.
          return asArn(byOutputKey(`Payment${cdkId(name)}ManagerArn`));
        case "payment-connector":
          // The same construct writes only a connector id, never an ARN, again
          // without an exportName. Therefore match on the OutputKey.
          return asId(byOutputKey(`Payment${cdkId(owner ?? "")}${cdkId(name)}ConnectorId`));
        case "runtime-endpoint":
          // ExportName: <StackName>-Endpoint-<runtimeName>-<endpointName>-Arn
          return asArn(byExportName("Endpoint", owner ?? "", name, "Arn"));
        case "credential":
          // The CLI creates credential providers imperatively. The stack does not
          // contain them. Therefore read the ARN from the deployed state file.
          return asArn(recorded?.resources?.credentials?.[name]?.credentialProviderArn);
        default: {
          const unhandled: never = resourceType;
          return unhandled;
        }
      }
    };

    // Resolves one declared resource, and keeps its children with it. The spec
    // already says which resource owns which, so status never has to pair them
    // up again by name. `owner` only builds the export name, so it is not
    // reported.
    const resolve = (
      resourceType: DeployableResource,
      name: string,
      options: { owner?: string; children?: ResolvedProjectResource[] } = {},
    ): ResolvedProjectResource => {
      const identifier = identifierOf(resourceType, name, options.owner);
      return {
        resourceType,
        name,
        ...(options.children?.length ? { children: options.children } : {}),
        ...(identifier
          ? { deploymentState: "deployed", ...identifier }
          : { deploymentState: "local-only" }),
      };
    };

    return [
      ...spec.runtimes.map((runtime) =>
        resolve("runtime", runtime.name, {
          children: Object.keys(runtime.endpoints ?? {}).map((endpointName) =>
            resolve("runtime-endpoint", endpointName, { owner: runtime.name }),
          ),
        }),
      ),
      ...spec.harnesses.map(({ name }) => resolve("harness", name)),
      ...spec.memories.map(({ name }) => resolve("memory", name)),
      ...spec.knowledgeBases.map(({ name }) => resolve("knowledge-base", name)),
      ...spec.credentials.map(({ name }) => resolve("credential", name)),
      ...spec.evaluators.map(({ name }) => resolve("evaluator", name)),
      ...spec.onlineEvalConfigs.map(({ name }) => resolve("online-eval", name)),
      ...spec.agentCoreGateways.map((gateway) => {
        // A target of a gateway that is not deployed has no id, even when an export has its name.
        const deployed = identifierOf("gateway", gateway.name) !== undefined;
        return resolve("gateway", gateway.name, {
          children: (gateway.targets ?? []).map(({ name }) =>
            deployed
              ? resolve("gateway-target", name, { owner: gateway.name })
              : {
                  resourceType: "gateway-target" as const,
                  name,
                  deploymentState: "local-only" as const,
                },
          ),
        });
      }),
      ...spec.policyEngines.map((engine) =>
        resolve("policy-engine", engine.name, {
          children: (engine.policies ?? []).map(({ name }) =>
            resolve("policy", name, { owner: engine.name }),
          ),
        }),
      ),
      ...spec.configBundles.map(({ name }) => resolve("config-bundle", name)),
      ...(spec.payments ?? []).map((manager) =>
        resolve("payment-manager", manager.name, {
          children: (manager.connectors ?? []).map(({ name }) =>
            resolve("payment-connector", name, { owner: manager.name }),
          ),
        }),
      ),
    ];
  }

  /**
   * Rejects switching a deployed workload into or out of ContainerLocal, or a
   * deployed Runtime between CodeZip and Container, or from Container to a
   * containerUri in an ECR repository the stack manages (this deploy deletes it).
   * Reads the live template of the synthesized stack, looked up by name (never by
   * a recorded ARN, which can point at a deleted stack), after synthesis and
   * before the stack is touched. Credential providers are already provisioned.
   * Returns a warning when the check could not run for lack of permissions and no
   * workload uses ContainerLocal, since nothing can then be switched into it.
   */
  private async assertBuildModesUnchanged(
    project: Project,
    target: AwsDeploymentTarget,
    credentials: CdkCredentialProvider,
    builds: WorkloadBuilds,
    stackName: string,
  ): Promise<{ warning?: string; deployedTemplate?: DeployedTemplate }> {
    let template: string | undefined;
    let deployedStackName = stackName;
    try {
      const stack = await this.describeStack(target.region, credentials, stackName);
      if (!stack || NOT_DEPLOYED_STACK_STATUSES.has(stack.StackStatus ?? "")) return {};
      deployedStackName = stack.StackId ?? stackName;
      const client = this.createCloudFormationClient({ region: target.region, credentials });
      const previous = await client.send(
        new GetTemplateCommand({
          StackName: deployedStackName,
          TemplateStage: "Original",
        }),
      );
      template = previous.TemplateBody;
    } catch (error) {
      if (!isAuthorizationError(error)) throw error;
      const message =
        `Cannot read stack '${stackName}' to check build modes: the deployment credentials ` +
        "need cloudformation:DescribeStacks and cloudformation:GetTemplate on it.";
      if (hasLocalContainerBuilds(builds)) {
        throw new ProjectStateError(`${message} This check is required for ContainerLocal.`, {
          cause: error,
        });
      }
      const hasCpuConfigs = project.spec.runtimes.some(
        (r) => (r.cpuConfigurations?.length ?? 0) > 0,
      );
      const skipped = hasCpuConfigs
        ? "Skipping build-mode and CPU architecture checks."
        : "Skipping the check because no workload uses ContainerLocal.";
      return { warning: `${message} ${skipped}` };
    }
    if (!template) {
      throw new ProjectStateError(
        "Cannot verify build modes: the deployed stack template is unavailable.",
      );
    }
    const deployed = parseYaml(template) as DeployedTemplate;
    const containerUris = Object.fromEntries(
      project.spec.runtimes.flatMap(({ name, containerUri }) =>
        containerUri ? [[`runtime/${name}`, containerUri]] : [],
      ),
    );
    assertSupportedBuildTransitions(
      deployed,
      builds,
      project.name,
      project.spec.migratedFrom ? undefined : target.name,
      {
        containerUris,
        managedRepositories: Object.keys(containerUris).length
          ? await this.managedRepositories(deployed, target, credentials, deployedStackName)
          : [],
      },
    );
    return { deployedTemplate: deployed };
  }

  /**
   * CPU architecture is immutable after creation (CFN create-only property).
   * Compares the deployed template's CpuConfigurations against the local spec
   * and throws if any runtime's architecture would change.
   *
   * Accepts the already-read deployed template so the caller can share it with
   * assertBuildModesUnchanged. When the template is unavailable (first deploy
   * or permissions), pass undefined — the check is skipped.
   */
  private assertCpuArchitecturesUnchanged(
    project: Project,
    target: AwsDeploymentTarget,
    deployedTemplate: DeployedTemplate | undefined,
  ): void {
    if (project.spec.runtimes.length === 0 || !deployedTemplate) return;

    const resources = (deployedTemplate as Record<string, unknown>).Resources as
      Record<string, { Type?: string; Properties?: Record<string, unknown> }> | undefined;
    if (!resources) return;

    for (const runtime of project.spec.runtimes) {
      const localArch = runtime.cpuConfigurations?.[0]?.architecture ?? "ARM64";
      const targetName = project.spec.migratedFrom ? undefined : target.name;
      const physicalName = [
        project.name,
        ...(targetName ? [targetName.replace(/-/g, "_")] : []),
        runtime.name,
      ].join("_");
      const runtimeResources = Object.values(resources).filter(
        (res) =>
          res.Type === "AWS::BedrockAgentCore::Runtime" &&
          String(res.Properties?.AgentRuntimeName ?? "") === physicalName,
      );
      for (const res of runtimeResources) {
        const deployedConfigs = res.Properties?.CpuConfigurations as
          Array<{ Architecture?: string }> | undefined;
        const deployedArch = deployedConfigs?.[0]?.Architecture ?? "ARM64";
        if (deployedArch !== localArch) {
          throw new ProjectStateError(
            `Runtime "${runtime.name}" changes cpuConfigurations architecture from ${deployedArch} to ${localArch}. ` +
              "CPU architecture is immutable after creation. Delete and recreate the Runtime to change architecture.",
          );
        }
      }
    }
  }

  /**
   * The ECR repositories the deployed stack creates: their physical names from
   * ListStackResources, plus any literal RepositoryName in the template, which
   * is all there is when the credentials cannot list the stack's resources.
   */
  private async managedRepositories(
    template: DeployedTemplate,
    target: AwsDeploymentTarget,
    credentials: CdkCredentialProvider,
    stackName: string,
  ): Promise<ManagedRepository[]> {
    const repositories = Object.values(template.Resources ?? {}).filter(
      (resource) => resource.Type === "AWS::ECR::Repository",
    );
    if (!repositories.length) return [];
    const names = new Set<string>();
    for (const repository of repositories) {
      const name = repository.Properties?.RepositoryName;
      if (typeof name === "string") names.add(name);
    }
    try {
      const client = this.createCloudFormationClient({ region: target.region, credentials });
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListStackResourcesCommand({ StackName: stackName, NextToken: token }),
        );
        for (const resource of page.StackResourceSummaries ?? []) {
          if (resource.ResourceType === "AWS::ECR::Repository" && resource.PhysicalResourceId) {
            names.add(resource.PhysicalResourceId);
          }
        }
        token = page.NextToken;
      } while (token);
    } catch (error) {
      if (!isAuthorizationError(error)) throw error;
    }
    return [...names].map((name) => ({ account: target.account, region: target.region, name }));
  }

  private async credentialsForTarget(target: AwsDeploymentTarget) {
    const credentials = await this.resolveCredentials(target.region);
    const account = await this.resolveAccount(target.region, credentials);
    if (account !== target.account) {
      throw new ProjectStateError(
        `Deployment target '${target.name}' expects AWS account ${target.account}, ` +
          `but the active credentials belong to ${account}.`,
      );
    }
    return credentials;
  }

  private cdkDirectory(project: Project): string {
    return join(project.rootPath, "agentcore", "cdk");
  }

  private assemblyDirectory(project: Project): string {
    return join(this.cdkDirectory(project), "cdk.out");
  }
}
