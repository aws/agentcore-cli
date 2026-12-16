import { ServiceException } from "@smithy/core/client";
import { CommanderError } from "commander";
import { join } from "node:path";
import { ExitCode } from "./exitCode";
import { ERROR_SOURCE, type ErrorSource } from "./types";

export interface AgentCoreCLIErrorOptions extends ErrorOptions {
  /** The source fo the error. See {@link ErrorSource} for more information */
  source?: ErrorSource;
  /** Arbitrary metdata to attach to errors for logging */
  meta?: Record<string, unknown>;
  /** Describes the exitCode for the CLI when this error hits the root handler */
  exitCode?: number;
  /** Describes the name of the underlying error, defaults to AgentCoreCLIError */
  name?: string;
}

/** Base error for CLI failures, including their source, metadata, and process exit code. */
export class AgentCoreCLIError extends Error {
  readonly source: ErrorSource;
  readonly meta: Record<string, unknown>;
  readonly exitCode: number;

  constructor(message?: string, options?: AgentCoreCLIErrorOptions) {
    super(message, options);
    this.name = options?.name ?? new.target.name;
    this.source = options?.source ?? ERROR_SOURCE.INTERNAL;
    this.meta = options?.meta ?? {};
    this.exitCode = options?.exitCode ?? 1;
  }
  /** Convert the error into an object with its attributes enumerated as keys **/
  json(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      stack: this.stack,
      exitCode: this.exitCode,
      meta: this.meta,
      source: this.source,
    };
  }

  static fromError(error: unknown): AgentCoreCLIError {
    if (error instanceof AgentCoreCLIError) return error;

    if (error instanceof CommanderError) {
      return new SilentCLIError(error.message, {
        cause: error,
        source: ERROR_SOURCE.USER,
        name: error.name,
        meta: { code: error.code },
        exitCode: error.exitCode === 0 ? 0 : 2,
      });
    }

    if (ServiceException.isInstance(error)) {
      const httpStatusCode = error.$metadata.httpStatusCode;
      const source =
        httpStatusCode !== undefined && httpStatusCode >= 400 && httpStatusCode < 500
          ? ERROR_SOURCE.USER
          : ERROR_SOURCE.SERVICE;

      return new AgentCoreCLIError(error.message, {
        cause: error,
        source,
        name: error.name,
        meta: { ...error.$metadata },
      });
    }

    if (error instanceof Error) return new AgentCoreCLIError(error.message, { cause: error });

    return new AgentCoreCLIError(String(error), { cause: error });
  }
}

/** Base for CLI errors intentionally omitted from root stderr output. */
export class SilentCLIError extends AgentCoreCLIError {}

/** A v0 deploy completed, but its post-deploy steps reported warnings. */
export class LegacyDeployWarningExit extends SilentCLIError {
  constructor() {
    super("v0 deploy completed with post-deploy warnings", { exitCode: 2 });
  }
}

/** A v0 deploy failed after taking ownership of terminal output. */
export class LegacyDeployError extends SilentCLIError {
  constructor(exitCode: number) {
    super(`v0 deploy exited unsuccessfully with code ${exitCode}`, {
      exitCode,
      meta: { legacyDeployExitCode: exitCode },
    });
  }
}

/** Error raised for invalid user input. */
export class InputValidationError extends AgentCoreCLIError {
  constructor(message?: string, options?: Omit<AgentCoreCLIErrorOptions, "source">) {
    super(message, {
      ...options,
      exitCode: options?.exitCode ?? ExitCode.USAGE,
      source: ERROR_SOURCE.USER,
    });
  }
}

/**
 * Error raised when a feature is not available in the AWS partition of the
 * target region (e.g. model-provider templates or Bedrock-backed features in
 * the aws-cn partition).
 */
export class RegionUnsupportedFeatureError extends AgentCoreCLIError {
  constructor(message?: string, options?: Omit<AgentCoreCLIErrorOptions, "source">) {
    super(message, { ...options, source: ERROR_SOURCE.USER });
  }
}

/** Error raised when valid user input references a resource that does not exist. */
export class ResourceNotFoundError extends AgentCoreCLIError {
  constructor(message?: string, options?: Omit<AgentCoreCLIErrorOptions, "source">) {
    super(message, { ...options, source: ERROR_SOURCE.USER });
  }
}

/** Error raised when a command or operation has not been implemented yet. */
export class NotImplementedError extends AgentCoreCLIError {
  constructor(message?: string, options?: AgentCoreCLIErrorOptions) {
    super(message ?? "not implemented yet", { source: ERROR_SOURCE.INTERNAL, ...options });
  }
}

/** Error raised when detecting an invalid environment */
export class InvalidEnvironmentError extends AgentCoreCLIError {
  constructor(message?: string, options?: Omit<AgentCoreCLIErrorOptions, "source">) {
    super(message, { ...options, source: ERROR_SOURCE.USER });
  }
}

export class SourceResolutionError extends AgentCoreCLIError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, { ...options, source: ERROR_SOURCE.USER });
    this.name = "SourceResolutionError";
  }
}

type DeserializationErrorOptions = Omit<AgentCoreCLIErrorOptions, "source"> & {
  /**
   * Why the file could not be read. Required because the root handler prints
   * only `error.message`: a detail left in `cause` never reaches the user, and
   * these files are hand-edited, so naming the file without naming the bad
   * field leaves them nothing to act on.
   */
  details: string;
};

export class DeserializationError extends AgentCoreCLIError {
  constructor(path: string, options: DeserializationErrorOptions) {
    const { details, ...errorOptions } = options;
    super(`Failed to deserialize file at "${path}":\n\n${details}`, {
      ...errorOptions,
      source: ERROR_SOURCE.USER,
    });
    this.name = "DeserializationError";
  }
}

/** Thrown for any project state related errors. */
export class ProjectStateError extends AgentCoreCLIError {
  constructor(message: string, options: AgentCoreCLIErrorOptions = {}) {
    super(message, {
      source: ERROR_SOURCE.USER,
      ...options,
    });
  }
}

/** A deployment target's effective spec, agentcore.json with its overrides merged in, is invalid. */
export class TargetOverrideValidationError extends AgentCoreCLIError {
  constructor(message: string, options?: Omit<AgentCoreCLIErrorOptions, "source">) {
    super(message, { ...options, source: ERROR_SOURCE.USER });
  }
}

/** A target override names a resource, such as a runtime, that agentcore.json does not declare. */
export class TargetOverrideUnknownResourceError extends AgentCoreCLIError {
  constructor(message: string, options?: Omit<AgentCoreCLIErrorOptions, "source">) {
    super(message, { ...options, source: ERROR_SOURCE.USER });
  }
}

/** Thrown when scaffolding would overwrite a file that already exists. */
export class ProjectFileExistsError extends AgentCoreCLIError {
  constructor(public readonly path: string) {
    super(`Refusing to overwrite existing file: ${path}`, {
      source: ERROR_SOURCE.USER,
      meta: { path },
    });
  }
}

/** Thrown when scaffolding would nest a new project inside an existing AgentCore project. */
export class NestedProjectError extends AgentCoreCLIError {
  constructor(public readonly projectRoot: string) {
    super(
      `cannot create a project inside an existing AgentCore project (found ${join(projectRoot, "agentcore", "agentcore.json")})`,
      { source: ERROR_SOURCE.USER, meta: { projectRoot } },
    );
  }
}

/** Thrown when an asset is missing from the compiled executable, indicating a packaging bug. */
export class EmbeddedAssetNotFoundError extends AgentCoreCLIError {
  constructor(public readonly assetPath: string) {
    super(`Embedded asset not found: ${assetPath}`, { meta: { assetPath } });
  }
}

/** Raised when a user intentionally cancels a headless CLI operation. */
export class UserCancellationError extends SilentCLIError {
  constructor() {
    super("Operation cancelled by user", {
      source: ERROR_SOURCE.USER,
      exitCode: 130,
    });
  }

  static resolve(error: unknown, signal?: AbortSignal): UserCancellationError | undefined {
    if (error instanceof UserCancellationError) return error;
    return signal?.reason instanceof UserCancellationError ? signal.reason : undefined;
  }
}

export class RuntimeInvokeResponseError extends SilentCLIError {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
  }
}

export class GatewayInvokeResponseError extends SilentCLIError {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
  }
}

/** Remote content could not be fetched, or is not available yet. */
export class NetworkingError extends AgentCoreCLIError {
  constructor(message: string, options?: AgentCoreCLIErrorOptions) {
    super(message, { source: ERROR_SOURCE.SERVICE, ...options });
  }
}

/** A CloudWatch Logs Insights query reached a terminal failure state. */
export class CloudWatchQueryError extends AgentCoreCLIError {
  constructor(message: string, options?: Omit<AgentCoreCLIErrorOptions, "source">) {
    super(message, { ...options, source: ERROR_SOURCE.SERVICE });
  }
}

/**
 * Enabling CloudWatch Transaction Search during deploy failed. USER source: the
 * usual cause is the deploying principal lacking the setup permissions, and the
 * message names the failed step so the user can grant them. Deploy hard-fails on
 * this — evaluations read spans from `aws/spans`, which only Transaction Search
 * populates.
 */
export class TransactionSearchSetupError extends AgentCoreCLIError {
  constructor(message: string, options?: Omit<AgentCoreCLIErrorOptions, "source">) {
    super(message, { ...options, source: ERROR_SOURCE.USER });
  }
}

/**
 * An A/B test run was requested while CloudWatch Transaction Search is off, so no
 * agent spans reach `aws/spans` for the online evaluation to score. Thrown up
 * front (USER source) with a link to the enablement docs.
 */
export class TransactionSearchNotEnabledError extends AgentCoreCLIError {
  constructor(options?: Omit<AgentCoreCLIErrorOptions, "source">) {
    super(
      "CloudWatch Transaction Search is not enabled in this account and region, so agent " +
        "traces are not delivered to the 'aws/spans' log group that evaluation reads. " +
        "Enable Transaction Search, then retry: " +
        "https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/observability-configure.html",
      { ...options, source: ERROR_SOURCE.USER },
    );
  }
}

/** Service data was returned successfully, but did not match the expected contract. */
export class MalformedServiceResponseError extends AgentCoreCLIError {
  constructor(message: string, options?: Omit<AgentCoreCLIErrorOptions, "source">) {
    super(message, { ...options, source: ERROR_SOURCE.SERVICE });
  }
}

/** A file could not be written locally: missing directory, permission denial, etc. */
export class FileWriteError extends AgentCoreCLIError {
  constructor(message: string, options?: AgentCoreCLIErrorOptions) {
    super(message, { source: ERROR_SOURCE.USER, ...options });
  }
}

/**
 * Thrown when a paginated read is cut short by a client-side page cap, so the
 * returned data is incomplete rather than the full result set. INTERNAL: the
 * service and the user are both fine — the limit is ours.
 */
export class ResultTruncationError extends AgentCoreCLIError {
  constructor(message: string, options?: Omit<AgentCoreCLIErrorOptions, "source">) {
    super(message, { ...options, source: ERROR_SOURCE.INTERNAL });
  }
}
