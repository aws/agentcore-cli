import { createHash } from "node:crypto";
import type { z } from "zod";
import type { ProjectRuntime } from "../../../projectSchemas/runtime";
import type {
  HarnessGatewayOutboundAuth,
  HarnessMemoryRef,
  HarnessMemoryRetrievalConfig,
  HarnessSkill,
  HarnessSkillGitSource,
  HarnessSkillPathSource,
  HarnessSkillS3Source,
  HarnessSkillAwsSkillsSource,
  HarnessSpec,
  HarnessTool,
  HarnessTruncationConfig,
} from "../../../projectSchemas/harness";
import { isHarnessMemoryRetrievalMap } from "../../../projectSchemas/harness";
import type { ProjectSpecSchema } from "../../../projectSchemas/project";
import {
  ConnectionSchema,
  connectionTokenFor,
  type Connection,
} from "../../../projectSchemas/connections";
import {
  credentialEnvVarName,
  credentialProviderNameEnvVarName,
  type Credential,
} from "../../../projectSchemas/credential";
import { memoryEnvVarName, type Memory } from "../../../projectSchemas/memory";
import type { EnvLocalEntry } from "../../../handlers/project/types";
import { InputValidationError } from "../../../errors/errors";
import { toPythonPackageName } from "../fsUtils";
import { parseArn, resourceNameFromArn, serviceIdFromArn } from "../../arn";

type ProjectSpec = z.infer<typeof ProjectSpecSchema>;

export const EXPORT_NOTES_FILENAME = "EXPORT_NOTES.md";

/** A manual follow-up item recorded while mapping, written to EXPORT_NOTES.md. */
export interface ExportNote {
  category: string;
  message: string;
}

/** Everything the mapper needs; all reads are done by the caller. */
export interface HarnessExportInput {
  harnessName: string;
  targetAgentName: string;
  /** The parsed harness spec (from app/<name>/harness.yaml or the service). */
  spec: HarnessSpec;
  /**
   * The resolved system prompt text (explicit prompt > conventional file). Undefined when the
   * harness sets none, so the agent keeps the Strands Harness contract prompt default.
   */
  systemPrompt?: string;
  /** The current project spec, for memory lookups and credential dedup. */
  projectSpec: ProjectSpec;
  /** Notes collected while converting a service response into a local harness spec. */
  sourceNotes?: ExportNote[];
  /** Service model additionalParams, which the local harness spec only holds for lite_llm. */
  modelAdditionalParams?: Record<string, unknown>;
}

/** The pure mapping result; the project manager executes it against the filesystem. */
export interface HarnessExportPlan {
  /** Handlebars context for rendering the export-harness-python template. */
  context: Record<string, unknown>;
  /** The runtimes[] entry to append to agentcore.json. */
  runtime: ProjectRuntime;
  /** New credential entries to append (already-present names are pre-filtered). */
  credentials: Credential[];
  /** Secret material for agentcore/.env.local (e.g. remote MCP header values). */
  envEntries: EnvLocalEntry[];
  /** Generated IAM policy documents written into the agent dir, keyed by filename. */
  policyFiles: Record<string, unknown>;
  /** Whether the render includes the memory/ module. */
  hasMemory: boolean;
  notes: ExportNote[];
}

// ============================================================================
// Note categories
// ============================================================================

export const ALLOWED_TOOLS_NOTE_CATEGORY = "allowedTools: per-invocation overrides dropped";
export const GATEWAY_TOOL_NOTE_CATEGORY = "Gateway tool not exported — wire up manually";
export const BROWSER_TOOL_NOTE_CATEGORY = "Browser tool not exported — wire up manually";
export const CODE_INTERPRETER_TOOL_NOTE_CATEGORY =
  "Code-interpreter tool not exported — wire up manually";
export const MEMORY_ARN_NOTE_CATEGORY = "External memory reference not exported";
export const MEMORY_MANAGED_NOTE_CATEGORY = "Managed harness memory not exported";
export const MEMORY_NAME_NOT_FOUND_NOTE_CATEGORY = "Memory reference could not be resolved";
export const MEMORY_MESSAGES_COUNT_NOTE_CATEGORY =
  "Memory messagesCount is not directly portable to Strands";
export const MEMORY_RETRIEVAL_MAP_NOTE_CATEGORY =
  "Per-namespace memory retrievalConfig not exported — wire up manually";
export const PATH_SKILLS_NOTE_CATEGORY = "path skills require container filesystem";
export const GIT_SKILLS_CONTAINER_NOTE_CATEGORY = "git skills require git in container image";
export const GIT_SKILLS_AUTH_NOTE_CATEGORY = "git skill credential provider referenced";
export const AWS_SKILLS_NOTE_CATEGORY =
  "AWS skills omitted — not available outside managed harness";
export const MALFORMED_S3_SKILL_NOTE_CATEGORY =
  "S3 skill URI is malformed — no S3 read permission generated";
export const MCP_HEADER_CREDS_NOTE_CATEGORY = "MCP tool header credentials";
export const MCP_TOOL_NAME_NOTE_CATEGORY = "MCP tool names can collide with other tools";
export const LITELLM_NO_API_KEY_NOTE_CATEGORY = "LiteLLM model may require an API key";
export const MODEL_API_KEY_NOTE_CATEGORY = "Model API key credential referenced";
export const CONTAINER_IMAGE_NOTE_CATEGORY = "Container image not carried over";
export const HARNESS_HOOKS_NOTE_CATEGORY = "Lifecycle hooks not exported — wire up manually";
export const MCP_AUTH_NOTE_CATEGORY = "Remote MCP SigV4 authentication not exported";

/** Truncation used when a harness sets none: summarize, keeping recent turns. */
const DEFAULT_TRUNCATION_CONFIG = { summary_ratio: 0.3, preserve_recent_messages: 10 };

// ============================================================================
// Public entry point
// ============================================================================

export function mapHarnessToExportPlan(input: HarnessExportInput): HarnessExportPlan {
  const { spec, targetAgentName, projectSpec } = input;
  const notes: ExportNote[] = [...(input.sourceNotes ?? [])];
  const credentials: Credential[] = [];
  const envEntries: EnvLocalEntry[] = [];
  const policyFiles: Record<string, unknown> = {};
  const additionalPolicies: string[] = [];
  if ((spec.hooks?.length ?? 0) > 0) {
    notes.push({
      category: HARNESS_HOOKS_NOTE_CATEGORY,
      message: `Harness "${spec.name}" lifecycle hooks (${spec.hooks!.map((hook) => Object.values(hook)[0]!.name).join(", ")}) are not carried into the exported Strands agent. Reimplement their enforcement and notifications, with target permissions, before treating the exported agent as behaviorally equivalent.`,
    });
  }
  if (spec.model.provider === "open_ai" && spec.model.apiBase !== undefined) {
    notes.push({
      category: "OpenAI custom endpoint not exported",
      message: `Harness "${spec.name}" uses OpenAI apiBase "${spec.model.apiBase}". Configure that endpoint in the generated model client before invoking the exported agent.`,
    });
  }
  let authorizerConfiguration = spec.authorizerConfiguration;
  if (authorizerConfiguration?.customJwtAuthorizer?.advertisedScopeMapping !== undefined) {
    const { advertisedScopeMapping: _mapping, ...customJwtAuthorizer } =
      authorizerConfiguration.customJwtAuthorizer;
    authorizerConfiguration = { customJwtAuthorizer };
    notes.push({
      category: "Advertised scope mapping not exported",
      message: `Harness "${spec.name}" JWT advertisedScopeMapping is not supported by the runtime project schema. Configure equivalent OAuth discovery before treating the exported endpoint as equivalent.`,
    });
  }

  // Export always emits a CodeZip runtime. The generated agent is a self-contained Strands
  // application whose dependencies come from its own pyproject.toml, so it needs no image build
  // and never reaches CodeBuild. A source image or Dockerfile is reported rather than rebuilt.
  if (spec.containerUri || spec.dockerfile) {
    const what = spec.containerUri
      ? `a pre-built container image (${spec.containerUri})`
      : `a custom Dockerfile (${spec.dockerfile})`;
    notes.push({
      category: CONTAINER_IMAGE_NOTE_CATEGORY,
      message:
        `The harness used ${what} as its execution environment. The exported agent does not ` +
        `rebuild it: the generated Strands application declares its own dependencies and runs ` +
        `on the managed Python runtime. If that image supplied anything the agent needs at ` +
        `runtime — system packages, certificates, or files read from disk — add it to the ` +
        `generated project yourself.`,
    });
  }

  const networkConfig =
    spec.networkMode === "VPC" && spec.networkConfig ? spec.networkConfig : undefined;

  const allowedToolPatterns = spec.allowedTools ?? ["*"];
  if (!(allowedToolPatterns.length === 1 && allowedToolPatterns[0] === "*")) {
    notes.push({
      category: ALLOWED_TOOLS_NOTE_CATEGORY,
      message:
        "The harness allowedTools filter has been applied statically at code-generation time. " +
        "Tools excluded at export will not be available at runtime, and callers cannot override " +
        "the tool list per invocation (unlike the harness).",
    });
  }

  const model = resolveModel(spec, projectSpec, credentials, notes, input.modelAdditionalParams);
  const memory = resolveMemory(spec, projectSpec, notes);
  const tools = resolveTools(
    spec,
    allowedToolPatterns,
    projectSpec,
    credentials,
    envEntries,
    notes,
  );
  const builtins = resolveBuiltins(allowedToolPatterns);
  const isEnabled = (name: Builtin["name"]) => builtins.some((builtin) => builtin.name === name);
  const namesOf = (kind: Builtin["kind"]) =>
    builtins.filter((builtin) => builtin.kind === kind).map(({ name }) => name);
  const skills = resolveSkills(spec, credentials, notes);
  const reservedToolNames = [
    ...namesOf("plugin"),
    ...(isEnabled("subagent") ? [SUBAGENT_TOOL] : []),
    // Fetched skills register the AgentSkills tool at runtime.
    ...(skills.hasFetchedSkills ? [SKILLS_TOOL] : []),
  ];
  const toolNames = allocateToolNames(
    namesOf("tool"),
    tools.inlineFunctionTools,
    reservedToolNames,
  );
  noteMcpToolNameCollisions(
    tools.remoteMcpTools,
    [...toolNames.builtins, ...toolNames.inline, ...reservedToolNames],
    notes,
  );
  for (const [file, doc] of Object.entries(skills.policyFiles)) policyFiles[file] = doc;
  if (model.policyFile) policyFiles[model.policyFile.name] = model.policyFile.doc;
  additionalPolicies.push(...Object.keys(policyFiles));

  const hasExecutionLimits =
    spec.maxIterations !== undefined ||
    spec.maxTokens !== undefined ||
    spec.timeoutSeconds !== undefined;

  const filesystemConfigurations = buildFilesystemConfigurations(spec);
  const hasAccessPointMount = filesystemConfigurations.some(
    (mount) => "efsAccessPoint" in mount || "s3FilesAccessPoint" in mount,
  );
  const envVars = Object.entries(spec.environmentVariables ?? {}).map(([name, value]) => ({
    name,
    value,
  }));

  const context: Record<string, unknown> = {
    name: toPythonPackageName(targetAgentName),
    isExportHarness: true,
    entrypoint: "main",
    enableOtel: true,
    isVpc: spec.networkMode === "VPC",
    protocol: "HTTP",
    // Model
    ...model.context,
    // web_fetch needs the SDK's web-fetch extra next to any provider extra.
    strandsExtras: isEnabled("web_fetch")
      ? [model.context.strandsExtras, "web-fetch"].filter(Boolean).join(",")
      : model.context.strandsExtras,
    // System prompt (written verbatim into main.py)
    systemPromptText: input.systemPrompt,
    // Memory
    hasMemory: memory.provider !== undefined,
    memoryEnvVarName: memory.provider?.envVarName,
    memoryStrategies: memory.provider?.strategies ?? [],
    memoryRetrievalTopK:
      memory.retrievalConfig?.topK !== undefined ? String(memory.retrievalConfig.topK) : undefined,
    memoryRetrievalRelevanceScore:
      memory.retrievalConfig?.relevanceScore !== undefined
        ? String(memory.retrievalConfig.relevanceScore)
        : undefined,
    actorId: memory.actorId,
    // Tools. Empty collections become undefined: the template's custom `or`/
    // `some` helpers use JS truthiness, where [] is truthy, unlike `{{#if}}`.
    inlineFunctionTools: undefinedIfEmpty(
      tools.inlineFunctionTools.map((tool, index) => ({
        ...tool,
        registeredName: toolNames.inline[index]!,
      })),
    ),
    remoteMcpTools: undefinedIfEmpty(tools.remoteMcpTools),
    gatewayTools: undefinedIfEmpty(tools.gatewayTools),
    gatewayAuthTypes: [...new Set(tools.gatewayTools.map(({ authType }) => authType))],
    // Built-in tools and plugins. Plain arrays: {{#if}} treats an empty one as false, and
    // safeJson renders it as []. builtinTools holds registered names; builtinToolRenames maps
    // each renamed builtin to its registered name.
    builtinTools: toolNames.builtins,
    builtinToolRenames: toolNames.builtinRenames,
    harnessFileTools: builtins
      .filter((builtin) => "alias" in builtin && builtin.alias === "file_operations")
      .map(({ name }) => name),
    // A model that rejects media blocks gets a read tool that describes images and documents.
    readWithoutMedia: isEnabled("read") && !supportsToolMedia(spec),
    pluginToolNames: namesOf("plugin"),
    hasShell: isEnabled("shell"),
    hasWebFetch: isEnabled("web_fetch"),
    hasContextOffloader: isEnabled("retrieve_context"),
    hasSubagent: isEnabled("subagent"),
    // Skills
    hasSkillsFetcher: skills.hasSkillsFetcher,
    hasFetchedSkills: skills.hasFetchedSkills,
    s3Skills: undefinedIfEmpty(skills.s3Skills),
    gitSkills: undefinedIfEmpty(skills.gitSkills),
    // Execution limits (numbers are schema-validated >= 1, so plain #if works)
    hasExecutionLimits,
    maxIterations: spec.maxIterations,
    maxTokens: spec.maxTokens,
    timeoutSeconds: spec.timeoutSeconds,
    // Conversation truncation
    ...resolveTruncationContext(spec.truncation),
  };

  const runtime: ProjectRuntime = {
    name: targetAgentName,
    build: "CodeZip",
    entrypoint: "main.py",
    codeLocation: `app/${targetAgentName}` as ProjectRuntime["codeLocation"],
    protocol: "HTTP",
    runtimeVersion: "PYTHON_3_14",
    ...(envVars.length > 0 && { envVars }),
    ...(spec.networkMode && { networkMode: spec.networkMode }),
    // A PUBLIC access-point mount requires platformVersion V2 (projectSchemas/runtime.ts). The
    // harness spec carries no platformVersion, so set it here or the exported runtime is rejected.
    ...(spec.networkMode === "PUBLIC" && hasAccessPointMount && { platformVersion: "V2" as const }),
    ...(networkConfig && { networkConfig }),
    ...(spec.authorizerType && { authorizerType: spec.authorizerType }),
    ...(spec.authorizerConfiguration && {
      authorizerConfiguration,
    }),
    ...(spec.lifecycleConfig && { lifecycleConfiguration: spec.lifecycleConfig }),
    ...(filesystemConfigurations.length > 0 && { filesystemConfigurations }),
    ...(additionalPolicies.length > 0 && { additionalPolicies }),
    ...((spec.connections?.length || tools.connections.length) && {
      connections: [...(spec.connections ?? []), ...tools.connections],
    }),
    ...(spec.tags && { tags: spec.tags }),
    // NOTE: the harness's executionRoleArn is deliberately NOT carried over. The
    // exported agent is a new runtime that needs its own CDK-managed role so the
    // construct can attach the runtime baseline, additionalPolicies, and grants.
  };

  return {
    context,
    runtime,
    credentials,
    envEntries,
    policyFiles,
    hasMemory: memory.provider !== undefined,
    notes,
  };
}

// ============================================================================
// Model
// ============================================================================

interface ModelResolution {
  context: Record<string, unknown>;
  policyFile?: { name: string; doc: unknown };
}

/** A Bedrock model whose apiFormat routes it through the OpenAI-compatible Mantle endpoint. */
function isBedrockMantleModel(spec: HarnessSpec): boolean {
  return (
    spec.model.provider === "bedrock" &&
    (spec.model.apiFormat === "responses" || spec.model.apiFormat === "chat_completions")
  );
}

/** Inference-profile prefixes a Bedrock model id may carry before its model family. */
const BEDROCK_REGION_PREFIXES = ["global.", "us.", "eu.", "apac.", "au.", "jp."];

/**
 * Whether the model accepts the image and document blocks the read tool returns. As in the hosted
 * harness, only Bedrock Converse's OpenAI family is known to reject them. A Bedrock ARN is judged
 * by its last path segment, so an application inference profile, whose id names no model, keeps
 * media.
 */
function supportsToolMedia(spec: HarnessSpec): boolean {
  if (spec.model.provider !== "bedrock" || isBedrockMantleModel(spec)) return true;
  const modelId = spec.model.modelId;
  let name: string;
  if (modelId.startsWith("arn:") && modelId.includes(":bedrock:")) {
    name = modelId.slice(modelId.lastIndexOf("/") + 1);
  } else {
    const separator = modelId.indexOf("/");
    if (separator >= 0 && modelId.slice(0, separator) !== "bedrock") return true;
    name = modelId.slice(separator + 1);
  }
  const region = BEDROCK_REGION_PREFIXES.find((prefix) => name.startsWith(prefix));
  return !name.slice(region?.length ?? 0).startsWith("openai.");
}

/**
 * Proprietary OpenAI models (e.g. openai.gpt-5.x) are served on the Bedrock
 * Mantle `/openai/v1` path; open-source ones (openai.gpt-oss-*) use `/v1`.
 */
function isProprietaryOpenAiModel(modelId: string): boolean {
  return modelId.startsWith("openai.") && !modelId.includes("gpt-oss");
}

function resolveModel(
  spec: HarnessSpec,
  projectSpec: ProjectSpec,
  credentials: Credential[],
  notes: ExportNote[],
  serviceAdditionalParams: Record<string, unknown> | undefined,
): ModelResolution {
  const model = spec.model;
  const additionalParams = serviceAdditionalParams ?? model.additionalParams;
  const context: Record<string, unknown> = {
    modelId: model.modelId,
    modelApiFormat: model.apiFormat,
    // Provider-specific parameters, passed through to the model provider unchanged.
    modelAdditionalParams:
      additionalParams && Object.keys(additionalParams).length > 0 ? additionalParams : undefined,
    // Stringified so a legal 0 (temperature/topP) stays truthy for {{#if}}.
    modelMaxTokens: model.maxTokens !== undefined ? String(model.maxTokens) : undefined,
    modelTemperature: model.temperature !== undefined ? String(model.temperature) : undefined,
    modelTopP: model.topP !== undefined ? String(model.topP) : undefined,
    modelTopK: model.topK !== undefined ? String(model.topK) : undefined,
    hasIdentity: false,
    identityProviders: [] as {
      name: string;
      envVarName: string;
      providerNameEnvVarName: string;
    }[],
  };

  switch (model.provider) {
    case "bedrock": {
      context.modelProvider = "Bedrock";
      // Bedrock Converse models cache the system prompt and tools unless the model rejects cache
      // points or the parameters already place one.
      context.bedrockPromptCaching =
        !isBedrockMantleModel(spec) &&
        !rejectsBedrockCachePoints(model.modelId) &&
        !hasBedrockCachePoint(additionalParams);
      if (isBedrockMantleModel(spec)) {
        context.bedrockMantle = true;
        context.strandsExtras = "openai";
        context.mantleApiFormat = model.apiFormat;
        context.mantleProprietary = isProprietaryOpenAiModel(model.modelId);
        // Mantle is invoked via the bedrock-mantle service, not bedrock:InvokeModel,
        // so the runtime role's default Bedrock grant is insufficient.
        return {
          context,
          policyFile: {
            name: "bedrock-mantle-policy.json",
            doc: {
              Version: "2012-10-17",
              Statement: [
                {
                  Effect: "Allow",
                  Action: "bedrock-mantle:CreateInference",
                  Resource: "arn:aws:bedrock-mantle:*:*:project/default",
                },
                {
                  Effect: "Allow",
                  Action: "bedrock-mantle:CallWithBearerToken",
                  Resource: "*",
                },
              ],
            },
          },
        };
      }
      const guardrail = (additionalParams?.guardrailConfig as { guardrailIdentifier?: unknown })
        ?.guardrailIdentifier;
      if (typeof guardrail !== "string") return { context };
      // A guardrail in the request needs bedrock:ApplyGuardrail, which the default grant lacks.
      return {
        context,
        policyFile: {
          name: "bedrock-guardrail-policy.json",
          doc: {
            Version: "2012-10-17",
            Statement: [
              {
                Effect: "Allow",
                Action: "bedrock:ApplyGuardrail",
                Resource: guardrail.startsWith("arn:")
                  ? guardrail
                  : `arn:aws:bedrock:*:*:guardrail/${guardrail}`,
              },
            ],
          },
        },
      };
    }
    case "open_ai":
    case "gemini": {
      context.modelProvider = model.provider === "open_ai" ? "OpenAI" : "Gemini";
      context.strandsExtras = model.provider === "open_ai" ? "openai" : "gemini";
      // The schema guarantees apiKeyArn or apiKeyCredentialName for these providers.
      attachIdentityProvider(
        context,
        model.apiKeyCredentialName !== undefined
          ? { credentialName: model.apiKeyCredentialName }
          : { arn: model.apiKeyArn! },
        model.provider,
        projectSpec,
        credentials,
        notes,
      );
      return { context };
    }
    case "lite_llm": {
      context.modelProvider = "LiteLLM";
      context.strandsExtras = "litellm";
      if (model.apiBase) context.litellmApiBase = model.apiBase;
      if (model.apiKeyCredentialName !== undefined || model.apiKeyArn) {
        attachIdentityProvider(
          context,
          model.apiKeyCredentialName !== undefined
            ? { credentialName: model.apiKeyCredentialName }
            : { arn: model.apiKeyArn! },
          model.provider,
          projectSpec,
          credentials,
          notes,
        );
      } else if (!model.modelId.startsWith("bedrock/")) {
        // A bedrock/... LiteLLM model authenticates via the execution role; any
        // other keyless provider prefix typically fails at first invocation.
        notes.push({
          category: LITELLM_NO_API_KEY_NOTE_CATEGORY,
          message:
            `The LiteLLM model "${model.modelId}" is not a Bedrock-backed (bedrock/...) model, but ` +
            `the harness has no apiKeyArn. The exported agent constructs LiteLLMModel without an ` +
            `API key and will fail at first invocation if the provider requires one. Add an ` +
            `API-key credential to the harness (model apiKeyArn), or use a bedrock/ model id ` +
            `(which authenticates via the execution role).`,
        });
      }
      return { context };
    }
  }
}

/**
 * Bedrock Claude generations that reject cache points, though Strands caches any Claude model id.
 * The same list the hosted harness uses.
 */
const BEDROCK_CLAUDE_WITHOUT_CACHING = [
  "anthropic.claude-3-haiku-",
  "anthropic.claude-3-sonnet-",
  "anthropic.claude-3-5-sonnet-",
  "anthropic.claude-3-opus-",
  "anthropic.claude-instant-",
  "anthropic.claude-v2",
];

/**
 * Whether a Bedrock model rejects cache points. Matched anywhere in the id, case-insensitively, so
 * regional inference-profile ids and model ARNs match too.
 */
function rejectsBedrockCachePoints(modelId: string): boolean {
  const id = modelId.toLowerCase();
  return BEDROCK_CLAUDE_WITHOUT_CACHING.some((family) => id.includes(family));
}

/**
 * Whether Bedrock request parameters already place a cache point where Bedrock honors one: the
 * system blocks, message content, or tool list. Other values may legitimately contain a
 * "cachePoint" key (a tool schema property), so they are not searched.
 */
function hasBedrockCachePoint(params: Record<string, unknown> | undefined): boolean {
  if (!params) return false;
  const hasCachePoint = (blocks: unknown) =>
    Array.isArray(blocks) &&
    blocks.some((block) => typeof block === "object" && block !== null && "cachePoint" in block);
  const messages = Array.isArray(params.messages) ? params.messages : [];
  const toolConfig = params.toolConfig as { tools?: unknown } | undefined;
  return (
    hasCachePoint(params.system) ||
    messages.some((message) => hasCachePoint((message as { content?: unknown })?.content)) ||
    hasCachePoint(toolConfig?.tools)
  );
}

/**
 * Wire a non-Bedrock model's API key through AgentCore Identity: take the
 * project credential the model names, or derive the credential-provider name
 * from the token-vault ARN, reference it from the generated load.py, and
 * register a credential entry so deploy grants access.
 */
function attachIdentityProvider(
  context: Record<string, unknown>,
  apiKey: { arn: string } | { credentialName: string },
  provider: string,
  projectSpec: ProjectSpec,
  credentials: Credential[],
  notes: ExportNote[],
): void {
  let credentialName: string;
  if ("credentialName" in apiKey) {
    credentialName = apiKey.credentialName;
  } else {
    // ARN form: arn:aws:bedrock-agentcore:<region>:<acct>:token-vault/<vault>/apikeycredentialprovider/<name>
    const arnNameMatch = /\/apikeycredentialprovider\/([^/]+)$/.exec(apiKey.arn);
    credentialName = arnNameMatch ? arnNameMatch[1]! : `${projectSpec.name}${provider}ApiKey`;
  }
  const envVarName = credentialEnvVarName(credentialName);
  const providerNameEnvVarName = credentialProviderNameEnvVarName(credentialName);

  context.hasIdentity = true;
  context.identityProviders = [{ name: credentialName, envVarName, providerNameEnvVarName }];

  const exists = projectSpec.credentials.some((c) => c.name === credentialName);
  if (!exists) {
    credentials.push({ authorizerType: "ApiKeyCredentialProvider", name: credentialName });
  }
  if ("credentialName" in apiKey) {
    notes.push({
      category: MODEL_API_KEY_NOTE_CATEGORY,
      message:
        `The harness model authenticates with the project credential "${credentialName}"; the ` +
        `exported agent uses the same credential. ${exists ? "" : `A credential entry named "${credentialName}" was added to agentcore.json. `}` +
        `Deploy provisions it from ${envVarName} in agentcore/.env.local, so make sure that ` +
        `variable holds your key. \`agentcore dev\` reads the same variable.`,
    });
    return;
  }
  notes.push({
    category: MODEL_API_KEY_NOTE_CATEGORY,
    message:
      `The harness model authenticates with the AgentCore Identity API-key provider ` +
      `"${credentialName}" (${apiKey.arn}). A credential entry named "${credentialName}" was ` +
      `added to agentcore.json. Deploy creates a provider for it scoped to the project and ` +
      `target, so add ${envVarName}=<your-key> to agentcore/.env.local before the first ` +
      `deploy. \`agentcore dev\` reads the same variable.`,
  });
}

// ============================================================================
// Memory
// ============================================================================

interface MemoryResolution {
  provider?: { name: string; envVarName: string; strategies: string[] };
  actorId?: string;
  retrievalConfig?: HarnessMemoryRetrievalConfig;
}

function resolveMemory(
  spec: HarnessSpec,
  projectSpec: ProjectSpec,
  notes: ExportNote[],
): MemoryResolution {
  const memory: HarnessMemoryRef | undefined = spec.memory;
  if (!memory || memory.mode === "disabled") return {};

  if (memory.mode === "managed") {
    notes.push({
      category: MEMORY_MANAGED_NOTE_CATEGORY,
      message:
        "The harness used managed memory, which the service provisions and owns. The exported " +
        "agent has no memory wired. Add a project memory (`agentcore add memory`) and " +
        "re-run the export, or wire memory/session.py to an existing AgentCore Memory by hand.",
    });
    return {};
  }

  // mode === "existing"
  const retrievalConfig = memory.retrievalConfig;
  const hasRetrievalMap =
    retrievalConfig !== undefined && isHarnessMemoryRetrievalMap(retrievalConfig);
  if (hasRetrievalMap) {
    notes.push({
      category: MEMORY_RETRIEVAL_MAP_NOTE_CATEGORY,
      message:
        `Memory "${memory.arn ?? memory.name}" configures per-namespace retrievalConfig ` +
        `${JSON.stringify(retrievalConfig)}. The exported memory/session.py only supports flat ` +
        "retrieval tuning and cannot preserve this map (including strategyId or an explicit empty map). " +
        "Apply the namespace settings manually before using the exported agent.",
    });
  }
  if (memory.name && !memory.arn) {
    const entry: Memory | undefined = projectSpec.memories.find((m) => m.name === memory.name);
    if (!entry) {
      notes.push({
        category: MEMORY_NAME_NOT_FOUND_NOTE_CATEGORY,
        message:
          `The harness references the project memory "${memory.name}", but no memory with that ` +
          `name exists in agentcore.json, so the exported agent has no memory wired. Add the ` +
          `memory to the project and re-export, or wire memory/session.py by hand.`,
      });
      return { actorId: memory.actorId };
    }
    if (memory.messagesCount !== undefined) {
      notes.push({
        category: MEMORY_MESSAGES_COUNT_NOTE_CATEGORY,
        message:
          `The harness restored at most ${memory.messagesCount} short-term memory messages. ` +
          "AgentCoreMemorySessionManager restores the available session history and does not expose " +
          "an equivalent message-count setting; use conversation truncation or customize " +
          "memory/session.py if the exact restore limit is required.",
      });
    }
    return {
      provider: {
        name: entry.name,
        envVarName: memoryEnvVarName(entry.name),
        strategies: entry.strategies.map(({ type }) => type),
      },
      actorId: memory.actorId,
      retrievalConfig: hasRetrievalMap ? undefined : retrievalConfig,
    };
  }

  if (memory.arn) {
    notes.push({
      category: MEMORY_ARN_NOTE_CATEGORY,
      message:
        `The harness references the external memory ${memory.arn}. The exported agent cannot be ` +
        `wired to it automatically: the runtime role needs memory permissions on that ARN and the ` +
        `memory id must reach the agent as an environment variable. Either add the memory to this ` +
        `project and re-export, or grant access manually and set the env var read by ` +
        `memory/session.py.`,
    });
  }
  return { actorId: memory.actorId };
}

// ============================================================================
// Tools
// ============================================================================

interface ToolsResolution {
  inlineFunctionTools: {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }[];
  remoteMcpTools: {
    name: string;
    pythonName: string;
    url: string;
    /** Tool patterns from `@server/tool` selectors; undefined loads every tool of the server. */
    toolPatterns?: string[];
    headerCredentials?: {
      headerKey: string;
      credentialName: string;
      envVarName: string;
      pythonName: string;
    }[];
  }[];
  gatewayTools: {
    name: string;
    pythonName: string;
    urlEnvVarName: string;
    authType: "AWS_IAM" | "NONE" | "OAUTH";
    oauth?: { providerName: string; scopes: string[]; customParameters?: Record<string, string> };
    toolPatterns?: string[];
  }[];
  /** Runtime connections that make deploy grant gateway access and set each tool's URL variable. */
  connections: Connection[];
}

function resolveTools(
  spec: HarnessSpec,
  allowedPatterns: string[],
  projectSpec: ProjectSpec,
  credentials: Credential[],
  envEntries: EnvLocalEntry[],
  notes: ExportNote[],
): ToolsResolution {
  const result: ToolsResolution = {
    inlineFunctionTools: [],
    remoteMcpTools: [],
    gatewayTools: [],
    connections: [],
  };

  const connectionTokens = new Set((spec.connections ?? []).map(connectionTokenFor));
  for (const tool of spec.tools) {
    const allowed =
      tool.type === "inline_function"
        ? matchesAllowedTools(tool.name, tool.name, allowedPatterns)
        : isServerAllowed(tool.name, allowedPatterns);
    if (!allowed) continue;

    switch (tool.type) {
      case "inline_function": {
        const cfg = configOf(tool, "inlineFunction") as
          { description: string; inputSchema: Record<string, unknown> } | undefined;
        if (cfg) {
          result.inlineFunctionTools.push({
            name: tool.name,
            description: cfg.description,
            inputSchema: cfg.inputSchema,
          });
        }
        break;
      }
      case "remote_mcp": {
        const cfg = configOf(tool, "remoteMcp") as
          | {
              url: string;
              headers?: Record<string, string>;
              outboundAuth?: { awsIam?: { service: string; region?: string } };
            }
          | undefined;
        if (!cfg) break;
        if (cfg.outboundAuth?.awsIam) {
          notes.push({
            category: MCP_AUTH_NOTE_CATEGORY,
            message: `Remote MCP tool "${tool.name}" was not exported because it requires SigV4 authentication for ${cfg.outboundAuth.awsIam.service}. Add a signing transport and least-privilege execution-role policy before using this tool in the exported agent.`,
          });
          break;
        }
        const headerKeys = Object.keys(cfg.headers ?? {});
        let headerCredentials: ToolsResolution["remoteMcpTools"][number]["headerCredentials"];
        const toolPythonName = stablePythonIdentifier(tool.name);
        if (headerKeys.length > 0) {
          headerCredentials = [];
          for (const headerKey of headerKeys) {
            const credentialName = remoteMcpCredentialName(projectSpec.name, tool.name, headerKey);
            const envVarName = credentialEnvVarName(credentialName);
            headerCredentials.push({
              headerKey,
              credentialName,
              envVarName,
              pythonName: stablePythonIdentifier(`${tool.name}-${headerKey}`),
            });
            if (
              !projectSpec.credentials.some((c) => c.name === credentialName) &&
              !credentials.some((c) => c.name === credentialName)
            ) {
              credentials.push({
                authorizerType: "ApiKeyCredentialProvider",
                name: credentialName,
              });
            }
            envEntries.push({
              key: envVarName,
              value: cfg.headers![headerKey] ?? "",
              comment: `"${headerKey}" header for MCP tool "${tool.name}" (exported from harness "${spec.name}")`,
            });
          }
          notes.push({
            category: MCP_HEADER_CREDS_NOTE_CATEGORY,
            message:
              `MCP tool "${tool.name}" sends request headers whose values are managed via ` +
              `AgentCore Identity. Credential entries were added to agentcore.json and the header ` +
              `values written to agentcore/.env.local. Ensure each named API-key credential provider ` +
              `exists in AgentCore Identity before invoking the exported runtime; deployment wires ` +
              `the provider references and runtime permissions.\n\n` +
              headerCredentials
                .map((h) => `  ${h.credentialName}  (env var: ${h.envVarName})`)
                .join("\n"),
          });
        }
        result.remoteMcpTools.push({
          name: tool.name,
          pythonName: toolPythonName,
          url: cfg.url,
          headerCredentials,
          toolPatterns: serverToolPatterns(tool.name, allowedPatterns),
        });
        break;
      }
      case "agentcore_gateway": {
        const cfg = configOf(tool, "agentCoreGateway") as
          { gatewayArn: string; outboundAuth?: HarnessGatewayOutboundAuth } | undefined;
        if (!cfg) break;
        const skip = (reason: string) =>
          notes.push({
            category: GATEWAY_TOOL_NOTE_CATEGORY,
            message:
              `The gateway tool "${tool.name}" (${cfg.gatewayArn}) was not exported: ${reason} ` +
              `Connect to the gateway in mcp_client/client.py yourself, and add a gateway ` +
              `connection to this runtime in agentcore.json so deploy grants access to it.`,
          });
        const auth = cfg.outboundAuth ?? { awsIam: {} };
        if (
          "oauth" in auth &&
          auth.oauth.grantType !== undefined &&
          auth.oauth.grantType !== "CLIENT_CREDENTIALS"
        ) {
          skip(
            `it uses the OAuth grant type ${auth.oauth.grantType}, which needs ` +
              (auth.oauth.grantType === "TOKEN_EXCHANGE"
                ? "a delegated user token"
                : "a user consent flow") +
              " the exported agent does not have.",
          );
          break;
        }
        if ("oauth" in auth && auth.oauth.defaultReturnUrl !== undefined) {
          skip(
            "its OAuth defaultReturnUrl cannot be preserved by the exported authentication flow.",
          );
          break;
        }
        const parsed = ConnectionSchema.safeParse({
          id: tool.name,
          to: {
            type: "gateway",
            arn: cfg.gatewayArn,
            outboundAuth:
              "oauth" in auth
                ? { oauth: { ...auth.oauth, grantType: "CLIENT_CREDENTIALS" } }
                : auth,
          },
        });
        if (!parsed.success) {
          skip(
            `the runtime connection it needs is invalid ` +
              `(${parsed.error.issues.map((issue) => issue.message).join(", ")}).`,
          );
          break;
        }
        const token = connectionTokenFor(parsed.data);
        if (connectionTokens.has(token)) {
          skip(
            `another gateway tool or connection on this harness already uses the environment ` +
              `variable prefix GATEWAY_${token}.`,
          );
          break;
        }
        connectionTokens.add(token);
        const urlEnvVarName = `GATEWAY_${token}_URL`;
        const oauth = "oauth" in auth ? auth.oauth : undefined;
        result.connections.push(parsed.data);
        envEntries.push({
          key: urlEnvVarName,
          value: gatewayUrl(cfg.gatewayArn),
          comment: `URL of gateway tool "${tool.name}" for agentcore dev (deploy sets it on the runtime)`,
        });
        result.gatewayTools.push({
          name: tool.name,
          pythonName: stablePythonIdentifier(tool.name),
          urlEnvVarName,
          authType: oauth ? "OAUTH" : "none" in auth ? "NONE" : "AWS_IAM",
          oauth: oauth && {
            providerName: resourceNameFromArn(oauth.providerArn),
            scopes: oauth.scopes,
            customParameters: oauth.customParameters,
          },
          toolPatterns: serverToolPatterns(tool.name, allowedPatterns),
        });
        break;
      }
      case "agentcore_browser": {
        notes.push({
          category: BROWSER_TOOL_NOTE_CATEGORY,
          message:
            `The browser tool "${tool.name}" was not exported. Standalone Strands agents drive ` +
            `AgentCore Browser via strands-agents-tools (AgentCoreBrowser), which needs a ` +
            `Container build, the browser identifier, and bedrock-agentcore browser permissions ` +
            `on the runtime role. Add the dependency and tool wiring in main.py manually if you ` +
            `need it.`,
        });
        break;
      }
      case "agentcore_code_interpreter": {
        notes.push({
          category: CODE_INTERPRETER_TOOL_NOTE_CATEGORY,
          message:
            `The code-interpreter tool "${tool.name}" was not exported. Standalone Strands agents ` +
            `use strands-agents-tools (AgentCoreCodeInterpreter), which needs the interpreter ` +
            `identifier and bedrock-agentcore code-interpreter permissions on the runtime role. ` +
            `Add the dependency and tool wiring in main.py manually if you need it.`,
        });
        break;
      }
    }
  }

  return result;
}

/** The MCP endpoint of a gateway, as @aws/agentcore-cdk derives it from the ARN at deploy. */
function gatewayUrl(gatewayArn: string): string {
  const { partition, region } = parseArn(gatewayArn)!;
  const suffix = partition === "aws-cn" ? "amazonaws.com.cn" : "amazonaws.com";
  return `https://${serviceIdFromArn(gatewayArn)}.gateway.bedrock-agentcore.${region}.${suffix}/mcp`;
}

/**
 * The harness's built-in tools, the tools its built-in plugins vend, and the subagent tool. Each
 * is enabled by an allowedTools selector naming it; `file_operations` still grants the
 * read/write/edit tools that replaced it. The context offloader is enabled by its retrieval tool,
 * `retrieve_context`, as in the harness runtime.
 */
const BUILTINS = [
  { name: "shell", kind: "tool" },
  { name: "read", kind: "tool", alias: "file_operations" },
  { name: "write", kind: "tool", alias: "file_operations" },
  { name: "edit", kind: "tool", alias: "file_operations" },
  { name: "web_fetch", kind: "tool" },
  { name: "todo_write", kind: "plugin" },
  { name: "retrieve_context", kind: "plugin" },
  { name: "subagent", kind: "subagent" },
] as const;

type Builtin = (typeof BUILTINS)[number];

/** The builtins the allowedTools filter leaves enabled. */
function resolveBuiltins(allowedPatterns: string[]): Builtin[] {
  return BUILTINS.filter(
    (builtin) =>
      isBuiltinIncluded(builtin.name, allowedPatterns) ||
      ("alias" in builtin && isBuiltinIncluded(builtin.alias, allowedPatterns)),
  );
}

const SUBAGENT_TOOL = "subagent";
const SKILLS_TOOL = "skills";
/** Bedrock's tool-name limit. */
const TOOL_NAME_LIMIT = 64;

/**
 * The model-facing names of the agent's builtin and inline function tools, allocated by the
 * harness runtime's rules so that a customer tool sharing a builtin's name (read, web-fetch, ...)
 * renames both instead of failing agent construction. `reserved` names (the plugin tools, the
 * subagent tool and the skills tool) are never renamed; a tool sharing one is.
 *
 * Names are fixed at export time, which differs from the harness runtime in three corner cases.
 * MCP and gateway tool names are only known at runtime and take no part: a server tool whose
 * prefixed name equals one of these names still fails agent construction (export notes report the
 * remote MCP servers that can, see {@link noteMcpToolNameCollisions}), and the MCP tools the
 * runtime loads before an inline function shift the index hashed into a second-pass suffix. And
 * `skills` is reserved whenever the harness fetches skills, even if none resolve at runtime.
 */
function allocateToolNames(
  builtinTools: string[],
  inlineFunctionTools: { name: string }[],
  reserved: string[],
): { builtins: string[]; inline: string[]; builtinRenames?: Record<string, string> } {
  const names = allocateRootNames(
    [
      ...builtinTools.map((name) => ({ namespace: "builtin", name })),
      ...inlineFunctionTools.map(({ name }) => ({ namespace: name, name })),
    ],
    new Set(reserved),
  );
  const builtins = names.slice(0, builtinTools.length);
  const renamed = builtinTools.flatMap((name, index) =>
    builtins[index] === name ? [] : [[name, builtins[index]!] as const],
  );
  return {
    builtins,
    inline: names.slice(builtinTools.length),
    builtinRenames: renamed.length > 0 ? Object.fromEntries(renamed) : undefined,
  };
}

/**
 * Note each remote MCP server that could offer a tool under a name the agent already uses. A
 * server's tools register as `<server>_<tool>` and are only known once it connects, so export
 * cannot rename them as the harness runtime does, and Strands rejects the duplicate name when it
 * builds the agent. A tool the server's allowedTools patterns leave out is not loaded, so it
 * cannot collide.
 */
function noteMcpToolNameCollisions(
  servers: ToolsResolution["remoteMcpTools"],
  takenNames: string[],
  notes: ExportNote[],
): void {
  for (const server of servers) {
    const prefix = `${registryKey(server.name)}_`;
    const collisions = takenNames.flatMap((name) => {
      if (name.length <= prefix.length || !registryKey(name).startsWith(prefix)) return [];
      const tool = name.slice(prefix.length);
      const loaded =
        server.toolPatterns === undefined ||
        server.toolPatterns.some(
          (pattern) => fnmatch(pattern, tool) || fnmatch(pattern, `${server.name}_${tool}`),
        );
      return loaded ? [{ name, tool }] : [];
    });
    if (collisions.length === 0) continue;
    const list = (values: string[]) => values.map((value) => `"${value}"`).join(", ");
    notes.push({
      category: MCP_TOOL_NAME_NOTE_CATEGORY,
      message:
        `The remote MCP server "${server.name}" registers its tools as "${server.name}_<tool>", ` +
        `so a tool it offers named ${list(collisions.map(({ tool }) => tool))} would share a name ` +
        `with the agent's ${list(collisions.map(({ name }) => name))} tool. Strands rejects ` +
        `duplicate tool names (treating "-" and "_" alike), so the agent could not be built and ` +
        `every invocation would fail; the harness renamed such tools instead. If the server offers ` +
        `such a tool, change the server's prefix or filter the tool out in mcp_client/client.py.`,
    });
  }
}

/** The identity Strands' tool registry compares: dashes and underscores are equal. */
function registryKey(name: string): string {
  return name.replaceAll("-", "_");
}

function withHashSuffix(name: string, identity: string): string {
  const suffix = `_${createHash("sha256").update(identity).digest("hex").slice(0, 8)}`;
  return `${name.slice(0, TOOL_NAME_LIMIT - suffix.length)}${suffix}`;
}

/**
 * Allocate unique names, in order. A name shared with another tool or a reserved name becomes
 * `<namespace>_<name>`, cut to 64 characters. A registry identity still shared after that gets a
 * hash of `<namespace>/<original>/<index>`, and any remaining clash a hash of `.../<attempt>`.
 */
function allocateNames(tools: { namespace: string; name: string }[], reserved: Set<string>) {
  const reservedKeys = [...reserved].map(registryKey);
  const counts = (names: string[]) => {
    const counted = new Map<string, number>();
    for (const key of [...names.map(registryKey), ...reservedKeys]) {
      counted.set(key, (counted.get(key) ?? 0) + 1);
    }
    return counted;
  };
  const originalCounts = counts(tools.map(({ name }) => name));
  const candidates = tools.map(({ namespace, name }) =>
    ((originalCounts.get(registryKey(name)) ?? 0) > 1 ? `${namespace}_${name}` : name).slice(
      0,
      TOOL_NAME_LIMIT,
    ),
  );
  const candidateCounts = counts(candidates);
  const used = new Set(reservedKeys);
  return tools.map(({ namespace, name }, index) => {
    let candidate = candidates[index]!;
    if ((candidateCounts.get(registryKey(candidate)) ?? 0) > 1) {
      candidate = withHashSuffix(candidate, `${namespace}/${name}/${index}`);
    }
    for (let attempt = 0; used.has(registryKey(candidate)); attempt++) {
      candidate = withHashSuffix(candidate, `${namespace}/${name}/${index}/${attempt}`);
    }
    used.add(registryKey(candidate));
    return candidate;
  });
}

/**
 * {@link allocateNames}, with the skills tool reserved the way the harness runtime reserves it:
 * only a tool that would otherwise take the name `skills` is renamed, so no other name changes.
 */
function allocateRootNames(
  tools: { namespace: string; name: string }[],
  reserved: Set<string>,
): string[] {
  const previous = allocateNames(
    tools,
    new Set([...reserved].filter((name) => name !== SKILLS_TOOL)),
  );
  if (!reserved.has(SKILLS_TOOL) || !previous.includes(SKILLS_TOOL)) return previous;
  const retained = previous.filter((name) => name !== SKILLS_TOOL);
  const replacements = allocateNames(tools, new Set([...reserved, ...retained]));
  return previous.map((name, index) => (name === SKILLS_TOOL ? replacements[index]! : name));
}

function undefinedIfEmpty<T>(values: T[]): T[] | undefined {
  return values.length > 0 ? values : undefined;
}

function configOf(tool: HarnessTool, key: string): unknown {
  if (!tool.config || !(key in tool.config)) return undefined;
  return (tool.config as Record<string, unknown>)[key];
}

function stablePythonIdentifier(value: string): string {
  const readable =
    value
      .replace(/[^a-zA-Z0-9]/g, "_")
      .toLowerCase()
      .slice(0, 48) || "value";
  return `${readable}_${shortHash(value)}`;
}

function remoteMcpCredentialName(projectName: string, toolName: string, headerKey: string): string {
  const readable = `${projectName}Mcp${toolName}${headerKey}`.replace(/[^a-zA-Z0-9_-]/g, "");
  const suffix = `-${shortHash(`${toolName}\0${headerKey}`)}`;
  return `${readable.slice(0, 128 - suffix.length)}${suffix}`;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 10);
}

// ============================================================================
// Skills
// ============================================================================

interface SkillsResolution {
  hasSkillsFetcher: boolean;
  hasFetchedSkills: boolean;
  pathSkills: string[];
  s3Skills: string[];
  gitSkills: { url: string; path?: string; credentialArn?: string; username?: string }[];
  policyFiles: Record<string, unknown>;
}

export function isPathSkill(skill: HarnessSkill): skill is HarnessSkillPathSource {
  return "path" in skill && !("gitUrl" in skill);
}

function isS3Skill(skill: HarnessSkill): skill is HarnessSkillS3Source {
  return "s3Uri" in skill;
}

function isGitSkill(skill: HarnessSkill): skill is HarnessSkillGitSource {
  return "gitUrl" in skill;
}

function isAwsSkill(skill: HarnessSkill): skill is HarnessSkillAwsSkillsSource {
  return "awsSkills" in skill;
}

function resolveSkills(
  spec: HarnessSpec,
  credentials: Credential[],
  notes: ExportNote[],
): SkillsResolution {
  const pathSkills = spec.skills.filter(isPathSkill).map((s) => s.path);
  const s3SkillSources = spec.skills.filter(isS3Skill);
  const gitSkillSources = spec.skills.filter(isGitSkill);
  const awsSkills = spec.skills.filter(isAwsSkill);
  const policyFiles: Record<string, unknown> = {};

  // A path skill is a directory on the harness image's filesystem. The exported agent runs on the
  // managed runtime with no such image, so the files would simply be absent at invocation.
  if (pathSkills.length > 0) {
    throw new InputValidationError(
      `Harness "${spec.name}" uses path-based skills (${pathSkills.join(", ")}), which export ` +
        `does not support: the exported agent has no container filesystem to read them from. ` +
        `Republish those skills from s3 or git, then export again.`,
    );
  }

  // The agent fetches S3 skills with boto3 at runtime, so the runtime execution
  // role needs S3 read access the managed harness never granted.
  if (s3SkillSources.length > 0) {
    const malformedUris: string[] = [];
    const objectResources: string[] = [];
    const bucketResources: string[] = [];
    for (const { s3Uri } of s3SkillSources) {
      const parsed = parseS3SkillArns(s3Uri);
      if (!parsed) {
        malformedUris.push(s3Uri);
        continue;
      }
      if (!objectResources.includes(parsed.objectArn)) objectResources.push(parsed.objectArn);
      if (!bucketResources.includes(parsed.bucketArn)) bucketResources.push(parsed.bucketArn);
    }
    if (malformedUris.length > 0) {
      notes.push({
        category: MALFORMED_S3_SKILL_NOTE_CATEGORY,
        message:
          `These S3 skill URIs could not be parsed into a bucket, so no S3 read permission was ` +
          `generated for them: ${malformedUris.map((u) => `"${u}"`).join(", ")}. The exported ` +
          `agent still attempts to fetch these skills at runtime and will fail with S3 ` +
          `AccessDenied. Fix the s3Uri values (expected \`s3://<bucket>/<prefix>\`) on this ` +
          `agent in agentcore/agentcore.json and re-deploy.`,
      });
    }
    if (objectResources.length > 0) {
      policyFiles["s3-skills-policy.json"] = {
        Version: "2012-10-17",
        Statement: [
          { Effect: "Allow", Action: "s3:GetObject", Resource: objectResources },
          { Effect: "Allow", Action: "s3:ListBucket", Resource: bucketResources },
        ],
      };
    }
  }

  // Private git skills reference an API-key credential provider for clone auth.
  // Persist a name-only credential entry per provider so deploy grants access.
  const seenGitCredentials = new Set<string>();
  for (const skill of gitSkillSources) {
    const reference = skill.auth?.credentialArn ?? skill.auth?.credentialName;
    if (!reference) continue;
    const name = resourceNameFromArn(reference);
    if (seenGitCredentials.has(name)) continue;
    seenGitCredentials.add(name);
    if (!credentials.some((c) => c.name === name)) {
      credentials.push({ authorizerType: "ApiKeyCredentialProvider", name });
    }
    notes.push({
      category: GIT_SKILLS_AUTH_NOTE_CATEGORY,
      message:
        `The git skill ${skill.gitUrl} clones with the AgentCore Identity credential provider ` +
        `"${name}". A credential entry referencing it was added to agentcore.json so the ` +
        `deployed agent can fetch the token. The provider itself must already exist in ` +
        `AgentCore Identity.`,
    });
  }

  if (awsSkills.length > 0) {
    const patterns = awsSkills.map((s) => s.awsSkills.paths?.join(", ") ?? "all").join("; ");
    notes.push({
      category: AWS_SKILLS_NOTE_CATEGORY,
      message:
        `AWS skills are a managed harness feature and are not available in standalone Strands ` +
        `agents. The following skill patterns have been omitted: ${patterns}. You can copy the ` +
        `equivalent skills from https://github.com/aws/agent-toolkit-for-aws/tree/main/skills ` +
        `into your project and load them as path or git skills instead.`,
    });
  }

  return {
    hasSkillsFetcher: spec.skills.length > 0,
    hasFetchedSkills: s3SkillSources.length > 0 || gitSkillSources.length > 0,
    pathSkills,
    s3Skills: s3SkillSources.map((s) => s.s3Uri),
    gitSkills: gitSkillSources.map((s) => ({
      url: s.gitUrl,
      ...(s.path && { path: s.path }),
      ...((s.auth?.credentialArn ?? s.auth?.credentialName) && {
        credentialArn: s.auth!.credentialArn ?? s.auth!.credentialName,
      }),
      ...(s.auth?.username && { username: s.auth.username }),
    })),
    policyFiles,
  };
}

/**
 * Parse an s3:// skill URI into its bucket and object ARNs (undefined when the
 * URI has no bucket). S3 ARNs are region/account-less.
 */
export function parseS3SkillArns(
  s3Uri: string,
): { bucket: string; bucketArn: string; objectArn: string } | undefined {
  const withoutScheme = s3Uri.replace(/^s3:\/\//, "");
  const [bucket, ...prefixParts] = withoutScheme.split("/");
  if (!bucket) return undefined;
  const bucketArn = `arn:aws:s3:::${bucket}`;
  const prefix = prefixParts.join("/").replace(/\/+$/, "");
  const objectArn = prefix ? `${bucketArn}/${prefix}/*` : `${bucketArn}/*`;
  return { bucket, bucketArn, objectArn };
}

// ============================================================================
// Filesystem mounts
// ============================================================================

function buildFilesystemConfigurations(
  spec: HarnessSpec,
): NonNullable<ProjectRuntime["filesystemConfigurations"]> {
  return [
    ...(spec.sessionStoragePath
      ? [{ sessionStorage: { mountPath: spec.sessionStoragePath } }]
      : []),
    ...(spec.efsAccessPoints ?? []).map((efsAccessPoint) => ({ efsAccessPoint })),
    ...(spec.s3AccessPoints ?? []).map((s3FilesAccessPoint) => ({ s3FilesAccessPoint })),
  ];
}

// ============================================================================
// Truncation
// ============================================================================

function resolveTruncationContext(truncation: HarnessTruncationConfig | undefined): {
  truncationStrategy?: string;
  truncationConfig?: Record<string, unknown>;
} {
  if (!truncation) {
    return { truncationStrategy: "summarization", truncationConfig: DEFAULT_TRUNCATION_CONFIG };
  }
  return {
    truncationStrategy: truncation.strategy === "none" ? undefined : truncation.strategy,
    truncationConfig: resolveTruncationConfig(truncation),
  };
}

function resolveTruncationConfig(
  truncation: HarnessTruncationConfig | undefined,
): Record<string, unknown> | undefined {
  if (!truncation?.config) return undefined;
  const { strategy, config } = truncation;
  if (strategy === "sliding_window" && "slidingWindow" in config) {
    const sw = config.slidingWindow;
    return sw?.messagesCount !== undefined ? { window_size: sw.messagesCount } : undefined;
  }
  if (strategy === "summarization" && "summarization" in config) {
    const s = config.summarization as Record<string, unknown>;
    const keyMap: Record<string, string> = {
      summaryRatio: "summary_ratio",
      preserveRecentMessages: "preserve_recent_messages",
      summarizationSystemPrompt: "summarization_system_prompt",
    };
    const out = Object.fromEntries(
      Object.entries(keyMap)
        .filter(([key]) => s[key] !== undefined)
        .map(([key, target]) => [target, s[key]]),
    );
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return undefined;
}

// ============================================================================
// allowedTools matching (mirrors the harness runtime's _matches() semantics)
// ============================================================================

/**
 * Whether allowedTools allows `tool` from `server`: builtins are served by "builtin", and each
 * customer tool by its harness tool name. A bare pattern is a glob over builtin names ("shell",
 * "file_*"); "@server" and "@server/tool" glob a server and its tools; "*" allows everything.
 */
export function matchesAllowedTools(server: string, tool: string, patterns: string[]): boolean {
  if (patterns.includes("*")) return true;
  return patterns.some((pattern) => {
    const [pServer, pTool] = pattern.startsWith("@")
      ? splitServerPattern(pattern)
      : ["builtin", pattern];
    return fnmatch(pServer, server) && fnmatch(pTool, tool);
  });
}

/**
 * Whether allowedTools allows any tool from `server`. A server's tools are only known at runtime,
 * so an MCP server is narrowed to them when it loads (see serverToolPatterns).
 */
function isServerAllowed(server: string, patterns: string[]): boolean {
  if (patterns.includes("*")) return true;
  return patterns.some(
    (pattern) => pattern.startsWith("@") && fnmatch(splitServerPattern(pattern)[0], server),
  );
}

/** The tool patterns `@server/tool` selectors name, or undefined when all tools are allowed. */
function serverToolPatterns(server: string, patterns: string[]): string[] | undefined {
  const toolPatterns: string[] = [];
  for (const pattern of patterns) {
    if (pattern === "*") return undefined;
    if (!pattern.startsWith("@")) continue;
    const [pServer, pTool] = splitServerPattern(pattern);
    if (!fnmatch(pServer, server)) continue;
    if (pTool === "*") return undefined;
    toolPatterns.push(pTool);
  }
  return toolPatterns;
}

function isBuiltinIncluded(builtinName: string, patterns: string[]): boolean {
  return matchesAllowedTools("builtin", builtinName, patterns);
}

/** Split "@server/tool" into its server and tool globs; "@server" allows every tool. */
function splitServerPattern(pattern: string): [string, string] {
  const slash = pattern.indexOf("/");
  return slash === -1
    ? [pattern.slice(1), "*"]
    : [pattern.slice(1, slash), pattern.slice(slash + 1)];
}

function fnmatch(pattern: string, str: string): boolean {
  const re = new RegExp(
    "^" +
      pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".") +
      "$",
  );
  return re.test(str);
}

// ============================================================================
// EXPORT_NOTES.md
// ============================================================================

/** Render the EXPORT_NOTES.md content written into the exported agent's directory. */
export function buildExportNotesMarkdown(
  notes: ExportNote[],
  harnessName: string,
  agentName: string,
  strandsVersion: string,
): string {
  const today = new Date().toISOString().split("T")[0];
  const lines: string[] = [
    `# Export Notes — ${harnessName} → ${agentName}`,
    "",
    `Exported on: ${today}`,
    `Strands version: ${strandsVersion}`,
    `Source harness: ${harnessName}`,
    `Generated agent: app/${agentName}/`,
    "",
  ];

  if (notes.length === 0) {
    lines.push("No manual steps required.");
  } else {
    lines.push("## Items requiring manual follow-up");
    for (const note of notes) {
      lines.push("", `### ${note.category}`, note.message);
    }
  }

  lines.push("");
  return lines.join("\n");
}
