import z from "zod";
import { createHandler, flag, ProjectKey } from "../../../../router";
import { isChinaRegion } from "../../../../core/partition";
import type { AddProjectResourceConfig } from "../types";
import { parseJsonFlag, parseTags, tagsFlag } from "../../../utils";
import { InputValidationError, RegionUnsupportedFeatureError } from "../../../../errors";
import {
  AgentNameSchema,
  ProjectRuntimeSchema,
  type EnvVar,
  type ProjectRuntime,
} from "../../../../projectSchemas/runtime";
import { buildDocsRuntimeSpec } from "../../../../core/project/templates/runtimeDocs";
import { hooksConfigurationWarning } from "../../../../core/dev/readiness";
import { RuntimeAuthorizerTypeSchema } from "../../../../projectSchemas/auth";
import {
  NetworkModeSchema,
  PlatformVersionSchema,
  ProtocolModeSchema,
  type ProtocolMode,
} from "../../../../projectSchemas/constants";
import { getDefaultMemorySpec } from "../../shortcuts";
import type { AddResourceInput } from "../../types";
import {
  RuntimeDocsConfigSchema,
  RuntimeResourceConfigSchema,
  type ImportBedrockAgentInput,
} from "./types";
import {
  importScaffoldRuntimeInput,
  resolveImportBedrockAgentInput,
} from "../../importBedrockAgent";
import { RegionKey } from "../../../keys";
import { addProjectResource, requireDeployedNameFits, addDescription } from "../shared";
import { buildConfigFlag, parseBuildConfig, RuntimeBuildConfigSchema } from "../buildConfig";

const CONFIGURATION = "Configuration:";
const ENVIRONMENT = "Environment:";
const ACCESS_AND_PERMISSIONS = "Access and permissions:";
const BEDROCK_AGENT_IMPORT = "Bedrock Agent import:";

// The infrastructure settings that arrive as JSON documents. They are parsed
// but not yet validated when an entry point assembles a runtime, so they are
// `unknown` until toAddRuntimeInput runs the schema over them.
type JsonRuntimeField =
  | "networkConfig"
  | "authorizerConfiguration"
  | "lifecycleConfiguration"
  | "resourceConfigurations"
  | "hooksConfiguration"
  | "filesystemConfigurations"
  | "cpuConfigurations";

type WithJsonFields<T> = Omit<T, JsonRuntimeField> & Partial<Record<JsonRuntimeField, unknown>>;

/** A runtime resource as an entry point assembles it, before validation. */
export type RuntimeInput =
  | WithJsonFields<z.input<typeof RuntimeResourceConfigSchema>>
  | WithJsonFields<z.input<typeof RuntimeDocsConfigSchema>>;

/**
 * toAddRuntimeInput is the one place a runtime is validated and wrapped for
 * {@link ProjectManager.addResource}. Both the flag handler and the wizard call
 * it, so neither can accept a runtime the other would reject. An input with
 * scaffoldRuntimeInput scaffolds code (a Bedrock Agent import); one with a language
 * only gets docs.
 */
export function toAddRuntimeInput(input: RuntimeInput): AddResourceInput {
  const result =
    "scaffoldRuntimeInput" in input
      ? RuntimeResourceConfigSchema.safeParse(input)
      : RuntimeDocsConfigSchema.safeParse(input);
  if (!result.success)
    throw new InputValidationError(z.prettifyError(result.error), { cause: result.error });
  // A pre-built image adds the agentcore.json entry directly, so check that
  // entry against the agentcore.json schema here rather than at the next load.
  if (!("scaffoldRuntimeInput" in result.data) && result.data.containerUri !== undefined) {
    const runtime = ProjectRuntimeSchema.safeParse(buildDocsRuntimeSpec(result.data));
    if (!runtime.success)
      throw new InputValidationError(z.prettifyError(runtime.error), { cause: runtime.error });
  }
  return { resourceType: "runtime", resourceConfig: result.data };
}

/** The language a `--language` value names, as the spec and templates spell it. */
export const RUNTIME_LANGUAGES = { python: "Python", typescript: "TypeScript" } as const;
export type RuntimeLanguageFlag = keyof typeof RUNTIME_LANGUAGES;

/** What `add runtime` prints after adding a docs-only runtime. */
export function runtimeDocsAddedMessage(
  name: string,
  language: "Python" | "TypeScript" | undefined,
  protocol: ProtocolMode,
  containerUri?: string,
): string {
  if (containerUri !== undefined)
    return [
      `added runtime "${name}" (${protocol}) from a pre-built ECR image`,
      "",
      "next steps:",
      "  1. deploy it with agentcore deploy",
    ].join("\n");
  const folder = `app/${name}`;
  return [
    `added runtime "${name}" (${language ?? "container"}, ${protocol})`,
    "",
    "next steps:",
    `  1. write your agent in ${folder}/`,
    `     read ${folder}/README.md for requirements`,
    `     using a coding agent? point it at ${folder}/AGENTS.md`,
    "  2. run it locally with agentcore dev",
    "  3. deploy it with agentcore deploy",
  ].join("\n");
}

export const createAddRuntimeHandler = (config: AddProjectResourceConfig) =>
  createHandler({
    name: "runtime",
    description: addDescription("runtime", "add a Runtime to the current project"),
    flags: [
      flag("name", "the name of the Runtime", AgentNameSchema, { group: CONFIGURATION }),
      flag(
        "language",
        "language you will write the Runtime in: python or typescript (required unless --agent-id imports a Bedrock Agent or --build-config sets a Container or ContainerLocal build or containerUri)",
        z.enum(["python", "typescript"]).optional(),
        { group: CONFIGURATION },
      ),
      flag(
        "protocol",
        "protocol the Runtime serves: HTTP (default), MCP, A2A, or AGUI",
        ProtocolModeSchema.optional(),
        { group: CONFIGURATION },
      ),
      flag("description", "an optional description of the Runtime", z.string().optional(), {
        group: CONFIGURATION,
      }),
      tagsFlag({ group: CONFIGURATION }),
      flag(
        "environment-variables",
        "environment variables (JSON object of key/value strings)",
        z.string().optional(),
        { group: ENVIRONMENT },
      ),
      flag(
        "network-mode",
        "network mode for the Runtime environment (PUBLIC or VPC)",
        NetworkModeSchema.optional(),
        { group: ENVIRONMENT },
      ),
      flag("network-config", "VPC network configuration (JSON)", z.string().optional(), {
        group: ENVIRONMENT,
      }),
      flag(
        "platform-version",
        "Runtime platform version: V1 or V2. If unset, the service picks the version for your account",
        PlatformVersionSchema.optional(),
        { group: ENVIRONMENT },
      ),
      flag(
        "cpu-configurations",
        "CPU configurations (JSON array); each entry has an architecture: ARM64 (default) or X86_64 (requires V2)",
        z.string().optional(),
        { group: ENVIRONMENT },
      ),
      flag(
        "lifecycle-configuration",
        "session idle timeout and instance lifetime configuration (JSON)",
        z.string().optional(),
        { group: ENVIRONMENT },
      ),
      flag(
        "resource-configurations",
        'committed per-session memory baseline, e.g. [{"minimumMemoryInMiB":4096}] (JSON, V2 only)',
        z.string().optional(),
        { group: ENVIRONMENT },
      ),
      flag(
        "hooks-configuration",
        "lifecycle hooks, e.g. a build warmup hook (JSON, V2 only)",
        z.string().optional(),
        { group: ENVIRONMENT },
      ),
      flag(
        "filesystem-configurations",
        "filesystem mount configurations (JSON); EFS and S3 Files access-point mounts use VPC, or --network-mode PUBLIC with --platform-version V2 (Preview, commercial Regions only)",
        z.string().optional(),
        { group: ENVIRONMENT },
      ),
      flag(
        "role-arn",
        "IAM role ARN that provides permissions for the Runtime",
        z.string().optional(),
        { group: ACCESS_AND_PERMISSIONS },
      ),
      flag(
        "additional-policies",
        "additional IAM policy ARNs or policy document paths for the execution role",
        z.array(z.string()).optional(),
        { group: ACCESS_AND_PERMISSIONS },
      ),
      flag(
        "workload-identity-template-arn",
        "IAM workload identity template ARN the Runtime's agents attest against; " +
          "can be replaced after deploy but not removed",
        z.string().optional(),
        { group: ACCESS_AND_PERMISSIONS },
      ),
      flag(
        "authorizer-type",
        "inbound authorizer type (AWS_IAM or CUSTOM_JWT)",
        RuntimeAuthorizerTypeSchema.optional(),
        { group: ACCESS_AND_PERMISSIONS },
      ),
      flag(
        "authorizer-configuration",
        "inbound authorizer configuration (JSON)",
        z.string().optional(),
        { group: ACCESS_AND_PERMISSIONS },
      ),
      flag(
        "request-header-allowlist",
        "request headers to pass through to the Runtime",
        z.array(z.string()).optional(),
        { group: ACCESS_AND_PERMISSIONS },
      ),
      flag(
        "agent-id",
        "Bedrock Agent ID to import; translates that agent version into runtime code " +
          "instead of writing docs",
        z.string().optional(),
        { group: BEDROCK_AGENT_IMPORT },
      ),
      flag(
        "agent-alias-id",
        "Bedrock Agent Alias ID selecting the version to import; must point at a prepared " +
          "version, not DRAFT (requires --agent-id)",
        z.string().optional(),
        { group: BEDROCK_AGENT_IMPORT },
      ),
      flag(
        "framework",
        "agent framework for an imported Bedrock Agent: strands or langgraph (requires --agent-id)",
        z.enum(["strands", "langgraph"]).optional(),
        { group: BEDROCK_AGENT_IMPORT },
      ),
      buildConfigFlag("CodeZip, Container, or ContainerLocal", "containerUri, "),
    ],
    handle: async (ctx, flags) => {
      const project = ctx.require(ProjectKey);
      const deploymentTargets = await config.projectManager.listTargets(project);
      requireDeployedNameFits("Runtime", project.name, flags.name, "_", 48, deploymentTargets);

      const buildConfig = parseBuildConfig(flags["build-config"], RuntimeBuildConfigSchema);
      // Passing --agent-id is what selects a Bedrock Agent import.
      const isImport = flags["agent-id"] !== undefined;

      if (!isImport) {
        const offending = (["agent-alias-id", "framework"] as const).find(
          (flagName) => flags[flagName] !== undefined,
        );
        if (offending !== undefined) {
          throw new InputValidationError(`--${offending} requires --agent-id`);
        }
      }
      if (isImport) {
        const offending = (["language", "protocol", "build-config"] as const).find(
          (flagName) => flags[flagName] !== undefined,
        );
        if (offending !== undefined) {
          throw new InputValidationError(
            `--agent-id imports a Bedrock Agent as Python HTTP runtime code; ` +
              `--${offending} cannot be combined with it`,
          );
        }
      } else if (
        flags.language === undefined &&
        buildConfig?.containerUri === undefined &&
        buildConfig?.build !== "Container" &&
        buildConfig?.build !== "ContainerLocal"
      ) {
        throw new InputValidationError(
          "required option '--language <language>' not specified: pass python or typescript, " +
            'or a container build in --build-config (for example {"build":"Container","dockerfile":"Dockerfile"})',
        );
      }

      const runtimeName = flags.name;
      const notes: string[] = [];

      let importBedrockAgent: ImportBedrockAgentInput | undefined;
      if (isImport) {
        // The import path calls Amazon Bedrock, which is not available in the
        // aws-cn partition — fail before any Bedrock call is made. Check the
        // command's resolved region too: it selects the source agent's region
        // and can be a China region even when no China target is configured.
        if (
          deploymentTargets.some((target) => isChinaRegion(target.region)) ||
          isChinaRegion(ctx.require(RegionKey))
        ) {
          throw new RegionUnsupportedFeatureError(
            "--agent-id imports a Bedrock Agent, and Amazon Bedrock is not available in " +
              "China regions (cn-north-1, cn-northwest-1).",
          );
        }
        importBedrockAgent = await resolveImportBedrockAgentInput({
          importer: config.bedrockAgentImporter,
          runtimeName,
          region: ctx.require(RegionKey),
          agentId: flags["agent-id"],
          agentAliasId: flags["agent-alias-id"],
          framework: flags.framework === "langgraph" ? "langgraph" : "strands",
          memory: "longAndShortTerm",
        });
        if (importBedrockAgent.notes.length > 0) {
          notes.push(
            `Import generated ${importBedrockAgent.notes.length} manual follow-up ` +
              `${importBedrockAgent.notes.length === 1 ? "item" : "items"} in ` +
              `app/${runtimeName}/IMPORT_NOTES.md.`,
          );
        }
      }

      const inputEnvironmentVariables = parseJsonFlag<Record<string, string>>(
        "environment-variables",
        flags["environment-variables"],
      );

      const infra = {
        name: flags.name,
        ...buildConfig,
        // A pre-built image deploys as a Container Runtime.
        ...(buildConfig?.containerUri !== undefined &&
          buildConfig.build === undefined && { build: "Container" as const }),
        description: flags.description,
        executionRoleArn: flags["role-arn"],
        additionalPolicies: flags["additional-policies"],
        workloadIdentityTemplateArn: flags["workload-identity-template-arn"],
        envVars: toEnvironmentVariables(inputEnvironmentVariables),
        networkMode: flags["network-mode"],
        networkConfig: parseJsonFlag("network-config", flags["network-config"]),
        platformVersion: flags["platform-version"],
        cpuConfigurations: parseJsonFlag("cpu-configurations", flags["cpu-configurations"]),
        authorizerType: flags["authorizer-type"],
        authorizerConfiguration: parseJsonFlag(
          "authorizer-configuration",
          flags["authorizer-configuration"],
        ),
        requestHeaderAllowlist: flags["request-header-allowlist"],
        lifecycleConfiguration: parseJsonFlag(
          "lifecycle-configuration",
          flags["lifecycle-configuration"],
        ),
        resourceConfigurations: parseJsonFlag(
          "resource-configurations",
          flags["resource-configurations"],
        ),
        hooksConfiguration: parseJsonFlag("hooks-configuration", flags["hooks-configuration"]),
        filesystemConfigurations: parseJsonFlag(
          "filesystem-configurations",
          flags["filesystem-configurations"],
        ),
        tags: parseTags(flags["tags"]),
      };
      const hooksWarning = hooksConfigurationWarning({
        name: flags.name,
        hooksConfiguration: infra.hooksConfiguration as ProjectRuntime["hooksConfiguration"],
      });
      if (hooksWarning) notes.push(`Warning: ${hooksWarning}`);

      if (isImport) {
        await addProjectResource(
          ctx,
          config,
          project,
          toAddRuntimeInput({
            ...infra,
            scaffoldRuntimeInput: importScaffoldRuntimeInput(
              runtimeName,
              getDefaultMemorySpec(runtimeName),
            ),
            importBedrockAgent,
          }),
          `added runtime '${flags.name}' to '${project.name}'`,
          { notes },
        );
        return;
      }

      // The language names the docs and the entrypoint. A container build without
      // one gets container docs and no entrypoint; a pre-built image writes no docs.
      const language = flags.language === undefined ? undefined : RUNTIME_LANGUAGES[flags.language];
      const protocol = flags.protocol ?? "HTTP";
      await addProjectResource(
        ctx,
        config,
        project,
        toAddRuntimeInput({ ...infra, language, protocol }),
        runtimeDocsAddedMessage(flags.name, language, protocol, buildConfig?.containerUri),
        { notes },
      );
    },
  });

function toEnvironmentVariables(envVars: Record<string, string> | undefined): EnvVar[] {
  return envVars ? Object.entries(envVars).map(([name, value]) => ({ name, value })) : [];
}
