import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { StackEvent } from "@aws-sdk/client-cloudformation";
import type {
  IActionAwareIoHost,
  IIoHost,
  IoMessage,
  SdkBaseConfig,
  Toolkit,
} from "@aws-cdk/toolkit-lib";
import { AgentCoreCLIError } from "../../../../errors";
import type { Logger } from "../../../../logging";

export type CdkOperation =
  | { kind: "bootstrap"; environments: string[]; qualifier?: string; templateFile?: string }
  | { kind: "deploy"; stackArtifactId: string }
  | { kind: "destroy"; stackArtifactId: string };

export type CdkRunOptions = {
  /** Synthesized cloud assembly used by deploy operations. */
  assemblyDirectory: string;
  /** Credential provider shared with deployment preflight calls. */
  credentials: CdkCredentialProvider;
  /** Region used for the Toolkit's own AWS SDK calls. */
  region: string;
  /**
   * Receives each line the Toolkit reports during this operation (resource
   * progress, asset publishing). Everything still lands in the debug log
   * whether or not a sink is given.
   */
  onOutput?: (line: string) => void;
  /**
   * Docker-compatible executable CDK builds and publishes image assets with. The
   * Toolkit runs in-process and reads CDK_DOCKER, so it is set for the operation.
   */
  containerExecutable?: string;
  /**
   * Docker buildx builder CDK builds image assets with, set as BUILDX_BUILDER for
   * the operation. CDK's `docker build` has no --load, so a builder whose driver is
   * not `docker` would leave nothing in the local image store to push.
   */
  buildxBuilder?: string;
};

export type CdkOutputs = Record<string, string>;
export type CdkCredentialProvider = SdkBaseConfig["credentialProvider"];
export type CdkCredentialResolver = (region: string) => Promise<CdkCredentialProvider>;

/**
 * Result of a CDK operation. `stackArn` is the ARN of the deployed stack (only
 * a deploy produces one); bootstrap leaves it undefined.
 */
export type CdkRunResult = { outputs: CdkOutputs; stackArn?: string };

export type CdkRunner = (operation: CdkOperation, options: CdkRunOptions) => Promise<CdkRunResult>;

export type CdkToolkit = Pick<
  Toolkit,
  "bootstrap" | "deploy" | "destroy" | "fromAssemblyDirectory"
>;

export type CdkToolkitLib = Pick<
  typeof import("@aws-cdk/toolkit-lib"),
  | "BaseCredentials"
  | "BootstrapEnvironments"
  | "BootstrapSource"
  | "BootstrapStackParameters"
  | "StackSelectionStrategy"
>;

export type LoadedCdkToolkit = {
  lib: CdkToolkitLib;
  toolkit: CdkToolkit;
};

export type CdkToolkitLoader = (
  ioHost: IIoHost,
  region: string,
  credentials: CdkCredentialProvider,
) => Promise<LoadedCdkToolkit>;

type NamedBlob = Blob & { readonly name: string };

export type LoadedBootstrapTemplate = {
  path: string;
  cleanup(): Promise<void>;
};

export type BootstrapTemplateLoader = () => Promise<LoadedBootstrapTemplate | undefined>;

const BOOTSTRAP_TEMPLATE = "bootstrap-template.yaml";

function embeddedFiles(): readonly NamedBlob[] {
  // oxlint-disable-next-line no-restricted-globals
  return typeof Bun === "undefined" ? [] : (Bun.embeddedFiles as readonly NamedBlob[]);
}

/** Materializes the Toolkit template embedded in a standalone executable. */
export async function loadBootstrapTemplate(
  files: readonly NamedBlob[] = embeddedFiles(),
): Promise<LoadedBootstrapTemplate | undefined> {
  const template = files.find((file) => file.name.endsWith(BOOTSTRAP_TEMPLATE));
  if (!template) {
    // No embedded files at all means a script or npm bundle, where node_modules
    // exists and the Toolkit reads the template from its own package. Embedded
    // files *without* the template means a standalone binary whose embed went
    // missing; returning undefined there sends the Toolkit looking for a package
    // directory relative to a build-time __dirname that does not exist on this
    // machine, so the user gets "Unable to find package manifest" instead.
    if (files.length > 0) {
      throw new AgentCoreCLIError(
        `This build of the CLI is missing its copy of ${BOOTSTRAP_TEMPLATE}, so it cannot ` +
          `bootstrap an AWS environment. Reinstall the CLI, or report this at ` +
          `https://github.com/aws/agentcore-cli/issues.`,
      );
    }
    return undefined;
  }

  const directory = await mkdtemp(join(tmpdir(), "agentcore-bootstrap-"));
  const path = join(directory, BOOTSTRAP_TEMPLATE);
  try {
    await writeFile(path, await template.text());
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    path,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

type ResourceFailure = { logicalId: string; status: string; reason: string };

export function createCdkIoHost(
  logger: Logger,
  onLine?: (line: string) => void,
  onResourceFailure?: (failure: ResourceFailure) => void,
): IIoHost {
  const toolkitLogger = logger.child({ component: "cdk-toolkit" });
  const notify = async (message: IoMessage<unknown>): Promise<void> => {
    toolkitLogger
      .child({
        action: message.action,
        level: message.level,
        ...(message.code && { code: message.code }),
      })
      .debug(message.message);
    // I5502 carries each stack activity event. Toolkit 1.38.2 loses its resource
    // diagnosis on first-create rollback when it reads a missing stack before
    // formatting the collected failures; use these events for that NoStack case.
    if (message.code === "CDK_TOOLKIT_I5502" && onResourceFailure) {
      const event = (message.data as { event?: StackEvent } | undefined)?.event;
      if (
        event?.ResourceStatus?.endsWith("_FAILED") &&
        event.ResourceType !== "AWS::CloudFormation::Stack" &&
        event.LogicalResourceId &&
        event.ResourceStatusReason &&
        // Match Toolkit's cancellation filter so the initiating failure wins.
        !event.ResourceStatusReason.includes("cancelled")
      ) {
        onResourceFailure({
          logicalId: event.LogicalResourceId,
          status: event.ResourceStatus,
          reason: event.ResourceStatusReason,
        });
      }
    }
    // Toolkit messages can span lines (diffs, stack traces); split so the sink
    // always receives displayable single lines.
    if (onLine) {
      for (const line of message.message.split("\n")) {
        const trimmed = line.trimEnd();
        if (trimmed) onLine(trimmed);
      }
    }
  };

  return {
    notify,
    requestResponse: async (request) => {
      await notify(request);
      return request.defaultResponse;
    },
  };
}

function forAction(ioHost: IIoHost, action: "deploy"): IActionAwareIoHost {
  return {
    notify: (message) => ioHost.notify({ ...message, action }),
    requestResponse: (request) => ioHost.requestResponse({ ...request, action }),
  };
}

export async function resolveCdkCredentials(
  ioHost: IIoHost,
  region: string,
): Promise<CdkCredentialProvider> {
  const { BaseCredentials } = await import("@aws-cdk/toolkit-lib");
  const config = await BaseCredentials.awsCliCompatible({
    defaultRegion: region,
  }).sdkBaseConfig(forAction(ioHost, "deploy"), {});
  return config.credentialProvider;
}

export function createCdkCredentialResolver(logger: Logger): CdkCredentialResolver {
  const ioHost = createCdkIoHost(logger);
  return (region) => resolveCdkCredentials(ioHost, region);
}

/** Loads the Toolkit only when a deploy operation needs it. */
export const loadCdkToolkit: CdkToolkitLoader = async (ioHost, region, credentials) => {
  const lib = await import("@aws-cdk/toolkit-lib");
  return {
    lib,
    toolkit: new lib.Toolkit({
      ioHost,
      color: false,
      emojis: false,
      sdkConfig: {
        baseCredentials: lib.BaseCredentials.custom({ provider: credentials, region }),
      },
    }),
  };
};

export async function performCdkOperation(
  { lib, toolkit }: LoadedCdkToolkit,
  operation: CdkOperation,
  options: CdkRunOptions,
): Promise<CdkRunResult> {
  if (operation.kind === "bootstrap") {
    await toolkit.bootstrap(lib.BootstrapEnvironments.fromList(operation.environments), {
      parameters: lib.BootstrapStackParameters.withExisting({
        createCustomerMasterKey: true,
        ...(operation.qualifier && { qualifier: operation.qualifier }),
      }),
      ...(operation.templateFile && {
        source: lib.BootstrapSource.customTemplate(operation.templateFile),
      }),
    });
    return { outputs: {} };
  }

  const source = await toolkit.fromAssemblyDirectory(options.assemblyDirectory);
  const stacks = {
    strategy: lib.StackSelectionStrategy.PATTERN_MUST_MATCH_SINGLE,
    patterns: [operation.stackArtifactId],
  };

  if (operation.kind === "destroy") {
    await toolkit.destroy(source, { stacks });
    return { outputs: {} };
  }

  const result = await toolkit.deploy(source, { stacks });

  // PATTERN_MUST_MATCH_SINGLE throws when the pattern matches anything other
  // than one stack, so a missing result is not "no match": the Toolkit skips a
  // stack whose template has no resources, and *deletes* it if it already
  // exists. Both return normally, so reporting empty outputs here would call a
  // deletion a successful deploy. A deploy that would empty the stack is routed
  // to an explicit, confirmed destroy before reaching this call, so this is the
  // backstop for arriving in that state some other way.
  if (result.stacks.length !== 1) {
    throw new AgentCoreCLIError(
      `The CDK Toolkit deployed no stack for '${operation.stackArtifactId}'. ` +
        `This happens when the synthesized stack has no resources, in which case an ` +
        `existing stack of that name is deleted rather than updated.`,
    );
  }

  // A stack that deployed but declares no outputs is legitimate. The stack ARN
  // is what the CLI persists to bind the target to this exact deployment.
  return { outputs: result.stacks[0]?.outputs ?? {}, stackArn: result.stacks[0]?.stackArn };
}

export function createCdkRunner(
  logger: Logger,
  load: CdkToolkitLoader = loadCdkToolkit,
): CdkRunner {
  return async (operation, options) => {
    // A fresh ioHost per operation, so each operation's messages can flow into
    // its own onOutput sink rather than only the construction-time logger.
    let firstFailure: ResourceFailure | undefined;
    const ioHost = createCdkIoHost(logger, options.onOutput, (failure) => {
      firstFailure ??= failure;
    });
    const loaded = await load(ioHost, options.region, options.credentials);
    const previousCdkDocker = process.env.CDK_DOCKER;
    const previousBuildxBuilder = process.env.BUILDX_BUILDER;
    if (options.containerExecutable) process.env.CDK_DOCKER = options.containerExecutable;
    if (options.buildxBuilder) process.env.BUILDX_BUILDER = options.buildxBuilder;
    try {
      return await performCdkOperation(loaded, operation, options);
    } catch (error) {
      if (error instanceof Error && error.name === "NoStack" && firstFailure) {
        error.message +=
          `\n\nCloudFormation failure: ${firstFailure.logicalId} ` +
          `(${firstFailure.status}): ${firstFailure.reason}`;
      }
      throw error;
    } finally {
      if (previousCdkDocker === undefined) delete process.env.CDK_DOCKER;
      else process.env.CDK_DOCKER = previousCdkDocker;
      if (previousBuildxBuilder === undefined) delete process.env.BUILDX_BUILDER;
      else process.env.BUILDX_BUILDER = previousBuildxBuilder;
    }
  };
}
