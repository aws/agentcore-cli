import { ProjectRuntimeSchema, BuildTypeSchema, isReservedBuildArgKey } from "./runtime";
import {
  ContainerUriSchema,
  MAX_CONTAINER_BUILD_SECURITY_GROUPS,
  NetworkModeSchema,
} from "./constants";
import {
  EfsAccessPointConfigSchema,
  LifecycleConfigurationSchema,
  NetworkConfigSchema,
  S3FilesAccessPointConfigSchema,
  SessionStorageSchema,
} from "./runtime";
import { AllowedScopeSchema, AuthorizerConfigSchema, RuntimeAuthorizerTypeSchema } from "./auth";
import { ConnectionSchema } from "./connections";
import { uniqueBy } from "./zod-util";
import { TagsSchema } from "./tags";
import { z } from "zod";
import { modelIdHelp } from "./modelDocs";
export { CONTAINER_URI_PATTERN, MAX_CONTAINER_URI_LENGTH } from "./constants";
export const MAX_ENV_VAR_VALUE_LENGTH = 5000;
export const MAX_ENV_VARS = 50;
export const MAX_ENV_VAR_KEY_LENGTH = 100;
export const HarnessNameSchema = z
  .string()
  .min(1, "Harness name is required")
  .max(40)
  .regex(
    /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/,
    "Must begin with a letter and contain only alphanumeric characters and underscores (max 40 chars)",
  );
export const HarnessModelProviderSchema = z.enum(["bedrock", "open_ai", "gemini", "lite_llm"]);
export type HarnessModelProvider = z.infer<typeof HarnessModelProviderSchema>;

/** The model a harness runs on when none is configured; `agentcore create`'s
 * harness path and the `harness create` screen share it so the entry points
 * cannot drift. It lives here, not in a handler, so the TUI can import it
 * without pulling in the handler tree (which imports the TUI back). */
export const DEFAULT_HARNESS_MODEL = {
  provider: "bedrock",
  modelId: "global.anthropic.claude-sonnet-5-5",
} as const satisfies { provider: HarnessModelProvider; modelId: string };

/** The model ID each provider starts with when none is given: the flag path's
 * default and the wizards' prefilled answer, so the entry points cannot drift. */
export const HARNESS_DEFAULT_MODEL_IDS: Record<HarnessModelProvider, string> = {
  bedrock: DEFAULT_HARNESS_MODEL.modelId,
  open_ai: "gpt-6.1-sol",
  gemini: "gemini-3.8-flash",
  lite_llm: `bedrock/${DEFAULT_HARNESS_MODEL.modelId}`,
};
/** The harness model ID field's help text, with a link to the provider's model IDs. */
export function harnessModelIdHelp(provider: HarnessModelProvider, what: string): string {
  return modelIdHelp(provider, what);
}
export const MAX_LITE_LLM_API_BASE_LENGTH = 16383;
export const BedrockApiFormatSchema = z.enum(["converse_stream", "responses", "chat_completions"]);
export type BedrockApiFormat = z.infer<typeof BedrockApiFormatSchema>;
export const OpenAiApiFormatSchema = z.enum(["responses", "chat_completions"]);
export type OpenAiApiFormat = z.infer<typeof OpenAiApiFormatSchema>;
export const HarnessApiFormatSchema = z.enum(["converse_stream", "responses", "chat_completions"]);
export type HarnessApiFormat = z.infer<typeof HarnessApiFormatSchema>;
export const HarnessModelSchema = z
  .object({
    provider: HarnessModelProviderSchema,
    modelId: z.string().min(1, "Model ID is required"),
    apiKeyArn: z.string().optional(),
    /**
     * A project credential (`credentials` in agentcore.json) whose API key credential provider the
     * model uses. Resolved to its ARN at synth time from the deployed credentials, so the CLI can
     * create and manage the provider. Mutually exclusive with `apiKeyArn`.
     */
    apiKeyCredentialName: z.string().min(1).optional(),
    apiFormat: HarnessApiFormatSchema.optional(),
    temperature: z.number().min(0).max(2).optional(),
    topP: z.number().min(0).max(1).optional(),
    topK: z.number().int().min(0).max(500).optional(),
    maxTokens: z.number().int().min(1).optional(),
    apiBase: z.string().min(1).max(MAX_LITE_LLM_API_BASE_LENGTH).optional(),
    additionalParams: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((model, ctx) => {
    if (model.topK !== undefined && model.provider !== "gemini") {
      ctx.addIssue({
        code: "custom",
        message: 'topK is only supported for the "gemini" provider',
        path: ["topK"],
      });
    }
    if (model.apiFormat !== undefined) {
      if (model.provider !== "bedrock" && model.provider !== "open_ai") {
        ctx.addIssue({
          code: "custom",
          message: "--api-format is only supported for bedrock and open_ai providers",
          path: ["apiFormat"],
        });
      } else if (model.provider === "open_ai" && model.apiFormat === "converse_stream") {
        ctx.addIssue({
          code: "custom",
          message: `Invalid API format for open_ai: ${model.apiFormat}. Use ${OpenAiApiFormatSchema.options.join(", ")}`,
          path: ["apiFormat"],
        });
      }
    }
    if (model.apiKeyArn !== undefined && model.apiKeyCredentialName !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "Set either apiKeyArn or apiKeyCredentialName, not both",
        path: ["apiKeyCredentialName"],
      });
    }
    if (model.apiKeyCredentialName !== undefined && model.provider === "bedrock") {
      ctx.addIssue({
        code: "custom",
        message:
          'apiKeyCredentialName is not supported for the "bedrock" provider; Bedrock uses the harness role',
        path: ["apiKeyCredentialName"],
      });
    }
    if (
      model.apiKeyArn === undefined &&
      model.apiKeyCredentialName === undefined &&
      (model.provider === "open_ai" || model.provider === "gemini")
    ) {
      ctx.addIssue({
        code: "custom",
        message: `apiKeyArn or apiKeyCredentialName is required for the "${model.provider}" provider`,
        path: ["apiKeyArn"],
      });
    }
    if (
      model.apiBase !== undefined &&
      model.provider !== "lite_llm" &&
      model.provider !== "open_ai"
    ) {
      ctx.addIssue({
        code: "custom",
        message: 'apiBase is only supported for the "lite_llm" and "open_ai" providers',
        path: ["apiBase"],
      });
    }
  });
export type HarnessModel = z.infer<typeof HarnessModelSchema>;
export function validateApiFormat(
  apiFormat: string,
  provider: string,
):
  | {
      valid: true;
    }
  | {
      valid: false;
      error: string;
    } {
  const allFormats = HarnessApiFormatSchema.options as readonly string[];
  if (!allFormats.includes(apiFormat)) {
    return {
      valid: false,
      error: `Invalid API format: ${apiFormat}. Use ${allFormats.join(", ")}`,
    };
  }
  if (provider !== "bedrock" && provider !== "open_ai") {
    return {
      valid: false,
      error: "--api-format is only supported for bedrock and open_ai providers",
    };
  }
  const result = HarnessModelSchema.safeParse({ provider, modelId: "placeholder", apiFormat });
  if (result.success) return { valid: true };
  const apiFormatIssue = result.error.issues.find((i) => i.path.includes("apiFormat"));
  if (apiFormatIssue) {
    return {
      valid: false,
      error: `Invalid API format for ${provider}: ${apiFormat}. Use ${(provider === "open_ai" ? OpenAiApiFormatSchema : BedrockApiFormatSchema).options.join(", ")}`,
    };
  }
  return { valid: true };
}
export const HarnessToolTypeSchema = z.enum([
  "remote_mcp",
  "agentcore_browser",
  "agentcore_gateway",
  "inline_function",
  "agentcore_code_interpreter",
]);
export type HarnessToolType = z.infer<typeof HarnessToolTypeSchema>;
export const HarnessToolNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-zA-Z0-9_-]+$/,
    "Tool name must contain only alphanumeric characters, hyphens, and underscores (1-64 chars)",
  );
export const HarnessRemoteMcpOutboundAuthSchema = z.union([
  z
    .object({
      awsIam: z
        .object({
          service: z
            .string()
            .min(1)
            .max(64)
            .regex(/^[a-zA-Z0-9._-]+$/),
          region: z
            .string()
            .min(1)
            .max(32)
            .regex(/^[a-zA-Z0-9-]+$/)
            .optional(),
        })
        .strict(),
    })
    .strict(),
  z.object({ none: z.object({}).strict() }).strict(),
]);
export const RemoteMcpConfigSchema = z
  .object({
    remoteMcp: z.object({
      url: z.string().min(1),
      headers: z.record(z.string(), z.string()).optional(),
      outboundAuth: HarnessRemoteMcpOutboundAuthSchema.optional(),
    }),
  })
  .strict();
export const AgentCoreBrowserConfigSchema = z
  .object({
    agentCoreBrowser: z.object({
      browserArn: z.string().optional(),
    }),
  })
  .strict();
export const AgentCoreCodeInterpreterConfigSchema = z
  .object({
    agentCoreCodeInterpreter: z.object({
      codeInterpreterArn: z.string().optional(),
    }),
  })
  .strict();
export const GatewayOAuthGrantTypeSchema = z.enum([
  "CLIENT_CREDENTIALS",
  "USER_FEDERATION",
  "AUTHORIZATION_CODE",
  "TOKEN_EXCHANGE",
]);
export const HarnessGatewayOutboundAuthSchema = z.union([
  z.object({ awsIam: z.object({}) }),
  z.object({ none: z.object({}) }),
  z.object({
    oauth: z.object({
      providerArn: z.string().min(1),
      scopes: z.array(z.string().min(1)),
      grantType: GatewayOAuthGrantTypeSchema.optional(),
      defaultReturnUrl: z
        .string()
        .min(1)
        .max(2048)
        .regex(/^\w+:(\/?\/?)[^\s]+$/)
        .optional(),
      customParameters: z.record(z.string(), z.string()).optional(),
    }),
  }),
]);
export type HarnessGatewayOutboundAuth = z.infer<typeof HarnessGatewayOutboundAuthSchema>;
export const AgentCoreGatewayConfigSchema = z
  .object({
    agentCoreGateway: z
      .object({
        gatewayArn: z.string().min(1),
        outboundAuth: HarnessGatewayOutboundAuthSchema.optional(),
      })
      .passthrough()
      .superRefine((data, ctx) => {
        if ("credentialProviderName" in data) {
          ctx.addIssue({
            code: "custom",
            message:
              'credentialProviderName is no longer supported. Use outboundAuth instead. Example: outboundAuth: { awsIam: {} } or outboundAuth: { oauth: { providerArn: "...", scopes: [...] } }',
            path: ["credentialProviderName"],
          });
        }
      }),
  })
  .strict();
export const InlineFunctionConfigSchema = z
  .object({
    inlineFunction: z.object({
      description: z.string().min(1),
      inputSchema: z.record(z.string(), z.unknown()),
    }),
  })
  .strict();
export const HarnessToolConfigSchema = z.union([
  RemoteMcpConfigSchema,
  AgentCoreBrowserConfigSchema,
  AgentCoreCodeInterpreterConfigSchema,
  AgentCoreGatewayConfigSchema,
  InlineFunctionConfigSchema,
]);
const TOOL_TYPE_TO_CONFIG_KEY: Record<HarnessToolType, string> = {
  remote_mcp: "remoteMcp",
  agentcore_browser: "agentCoreBrowser",
  agentcore_gateway: "agentCoreGateway",
  inline_function: "inlineFunction",
  agentcore_code_interpreter: "agentCoreCodeInterpreter",
};
const TOOL_TYPES_REQUIRING_CONFIG = new Set<HarnessToolType>([
  "remote_mcp",
  "agentcore_gateway",
  "inline_function",
]);
export const HarnessToolSchema = z
  .object({
    type: HarnessToolTypeSchema,
    name: HarnessToolNameSchema,
    config: HarnessToolConfigSchema.optional(),
  })
  .superRefine((tool, ctx) => {
    const expectedKey = TOOL_TYPE_TO_CONFIG_KEY[tool.type];
    if (!tool.config) {
      if (TOOL_TYPES_REQUIRING_CONFIG.has(tool.type)) {
        ctx.addIssue({
          code: "custom",
          message: `Tool type "${tool.type}" requires a "${expectedKey}" config`,
          path: ["config"],
        });
      }
      return;
    }
    const configKeys = Object.keys(tool.config);
    if (configKeys.length !== 1 || configKeys[0] !== expectedKey) {
      ctx.addIssue({
        code: "custom",
        message: `Tool type "${tool.type}" requires "${expectedKey}" config, got "${configKeys[0]}"`,
        path: ["config"],
      });
    }
  });
export type HarnessTool = z.infer<typeof HarnessToolSchema>;
export const HarnessMemoryRetrievalConfigSchema = z
  .object({
    topK: z.number().int().min(1).optional(),
    relevanceScore: z.number().min(0).max(1).optional(),
  })
  .strict()
  .refine((v) => v.topK !== undefined || v.relevanceScore !== undefined, {
    message: "retrievalConfig must specify at least one of topK or relevanceScore",
  });
export type HarnessMemoryRetrievalConfig = z.infer<typeof HarnessMemoryRetrievalConfigSchema>;

/** Service-shaped retrieval settings, keyed by namespace. An explicit empty map stays empty. */
export const HarnessMemoryRetrievalMapSchema = z.record(
  z.string(),
  z
    .object({
      topK: z.number().int().optional(),
      relevanceScore: z.number().optional(),
      strategyId: z.string().optional(),
    })
    .strict(),
);
export type HarnessMemoryRetrievalMap = z.infer<typeof HarnessMemoryRetrievalMapSchema>;

export function isHarnessMemoryRetrievalMap(
  config: HarnessMemoryRetrievalConfig | HarnessMemoryRetrievalMap,
): config is HarnessMemoryRetrievalMap {
  // A valid flat shorthand has at least one numeric value; map values are always objects.
  return Object.values(config).every((value) => typeof value === "object" && value !== null);
}
export const ManagedMemoryStrategySchema = z.enum([
  "SEMANTIC",
  "SUMMARIZATION",
  "USER_PREFERENCE",
  "EPISODIC",
]);
const ManagedMemoryRefSchema = z
  .object({
    mode: z.literal("managed"),
    strategies: z.array(ManagedMemoryStrategySchema).min(1).max(4).optional(),
    eventExpiryDuration: z.number().int().min(3).max(365).optional(),
    encryptionKeyArn: z.string().min(1).optional(),
  })
  .strict();
const ExistingMemoryRefSchema = z
  .object({
    mode: z.literal("existing"),
    name: z.string().min(1).optional(),
    arn: z.string().min(1).optional(),
    actorId: z.string().optional(),
    messagesCount: z.number().int().min(1).optional(),
    retrievalConfig: z
      .union([HarnessMemoryRetrievalConfigSchema, HarnessMemoryRetrievalMapSchema])
      .optional(),
  })
  .strict()
  .refine((m) => m.arn != null || m.name != null, {
    message: "existing memory requires `arn` or `name`",
    path: ["name"],
  })
  .superRefine((ref, ctx) => {
    if (
      ref.arn &&
      ref.retrievalConfig !== undefined &&
      !isHarnessMemoryRetrievalMap(ref.retrievalConfig)
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "Flat retrievalConfig is not supported when memory is referenced by `arn` (namespace discovery requires a by-name reference). Use a namespace-to-config map, reference the memory by `name` only, or drop retrievalConfig.",
        path: ["retrievalConfig"],
      });
    }
  });
const DisabledMemoryRefSchema = z.object({ mode: z.literal("disabled") }).strict();
export const HarnessMemoryRefSchema = z.preprocess(
  (val) => {
    if (val == null || typeof val !== "object") return val;
    const obj = val as Record<string, unknown>;
    if ("mode" in obj) return obj;
    return { mode: "existing", ...obj };
  },
  z.discriminatedUnion("mode", [
    ManagedMemoryRefSchema,
    ExistingMemoryRefSchema,
    DisabledMemoryRefSchema,
  ]),
);
export type HarnessMemoryRef = z.infer<typeof HarnessMemoryRefSchema>;
export type ManagedMemoryStrategy = z.infer<typeof ManagedMemoryStrategySchema>;
export const HarnessTruncationStrategySchema = z.enum(["sliding_window", "summarization", "none"]);
export const SlidingWindowConfigSchema = z
  .object({
    slidingWindow: z.object({
      messagesCount: z.number().int().min(1).optional(),
    }),
  })
  .strict();
export const SummarizationConfigSchema = z
  .object({
    summarization: z.object({
      summaryRatio: z.number().min(0).max(1).optional(),
      preserveRecentMessages: z.number().int().min(0).optional(),
      summarizationSystemPrompt: z.string().optional(),
    }),
  })
  .strict();
export const HarnessTruncationConfigSchema = z
  .object({
    strategy: HarnessTruncationStrategySchema,
    config: z.union([SlidingWindowConfigSchema, SummarizationConfigSchema]).optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.config) return;
    const configKey = "slidingWindow" in data.config ? "slidingWindow" : "summarization";
    const expected: Record<typeof data.strategy, string | undefined> = {
      sliding_window: "slidingWindow",
      summarization: "summarization",
      none: undefined,
    };
    if (expected[data.strategy] === undefined) {
      ctx.addIssue({
        code: "custom",
        message: `Truncation strategy "${data.strategy}" does not take a config`,
        path: ["config"],
      });
    } else if (expected[data.strategy] !== configKey) {
      ctx.addIssue({
        code: "custom",
        message: `Truncation strategy "${data.strategy}" requires a "${expected[data.strategy]}" config, got "${configKey}"`,
        path: ["config"],
      });
    }
  });
export type HarnessTruncationConfig = z.infer<typeof HarnessTruncationConfigSchema>;
export const HarnessSkillGitAuthSchema = z
  .object({
    credentialName: z.string().min(1).optional(),
    credentialArn: z.string().min(1).optional(),
    username: z.string().optional(),
  })
  .refine((data) => Boolean(data.credentialName) !== Boolean(data.credentialArn), {
    message: "Exactly one of credentialName or credentialArn must be provided",
    path: ["credentialName"],
  });
export type HarnessSkillGitAuth = z.infer<typeof HarnessSkillGitAuthSchema>;
export const HarnessSkillS3SourceSchema = z
  .object({
    s3Uri: z
      .string()
      .min(5)
      .regex(/^s3:\/\//, "Must be an S3 URI starting with s3://"),
  })
  .strict();
export type HarnessSkillS3Source = z.infer<typeof HarnessSkillS3SourceSchema>;
export const HarnessSkillGitSourceSchema = z
  .object({
    gitUrl: z
      .string()
      .min(8)
      .regex(/^https:\/\//, "Must be an HTTPS git URL"),
    path: z.string().min(1).optional(),
    auth: HarnessSkillGitAuthSchema.optional(),
  })
  .strict();
export type HarnessSkillGitSource = z.infer<typeof HarnessSkillGitSourceSchema>;
export const HarnessSkillPathSourceSchema = z
  .object({
    path: z.string().min(1),
  })
  .strict();
export type HarnessSkillPathSource = z.infer<typeof HarnessSkillPathSourceSchema>;
export const HarnessSkillAwsSkillsSourceSchema = z
  .object({
    awsSkills: z
      .object({
        paths: z.array(z.string().min(1).max(4096)).optional(),
      })
      .strict(),
  })
  .strict();
export type HarnessSkillAwsSkillsSource = z.infer<typeof HarnessSkillAwsSkillsSourceSchema>;
export const HarnessSkillSchema = z.union([
  z
    .string()
    .min(1)
    .transform((path) => ({ path })),
  HarnessSkillS3SourceSchema,
  HarnessSkillGitSourceSchema,
  HarnessSkillPathSourceSchema,
  HarnessSkillAwsSkillsSourceSchema,
]);
export type HarnessSkillInput = z.input<typeof HarnessSkillSchema>;
export type HarnessSkill = z.output<typeof HarnessSkillSchema>;
export const AllowedToolSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^(\*|@?[^/]+(\/[^/]+)?)$/, 'Must be "*" or a tool name pattern (max 64 chars)');
export function looksLikeLegacyPromptPath(value: string): boolean {
  const v = value.trim();
  if (!/^\S+$/.test(v)) return false;
  return /^\.\.?\//.test(v) || /\.(md|txt)$/i.test(v);
}
/** Service-shaped lifecycle hooks. Omission and an explicit empty list are distinct. */
export const HarnessHookTargetSchema = z.union([
  z
    .object({
      lambda: z
        .object({
          arn: z
            .string()
            .min(20)
            .max(2048)
            .regex(/^arn:aws(-[^:]+)?:lambda:[a-z0-9-]+:[0-9]{12}:function:.+$/),
          timeoutSeconds: z.number().int().min(1).max(900).optional(),
          failureMode: z.enum(["allow", "deny"]).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      sns: z
        .object({
          arn: z
            .string()
            .min(20)
            .max(2048)
            .regex(/^arn:aws(-[^:]+)?:sns:[a-z0-9-]+:[0-9]{12}:.+$/),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      eventBridge: z
        .object({
          arn: z
            .string()
            .min(20)
            .max(2048)
            .regex(/^arn:aws(-[^:]+)?:events:[a-z0-9-]+:[0-9]{12}:event-bus\/.+$/),
        })
        .strict(),
    })
    .strict(),
]);
const HarnessHookConfigurationSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(64)
      .regex(
        /^[a-zA-Z0-9_-]+$/,
        "Hook names must contain only letters, digits, hyphens, and underscores (1-64 characters)",
      ),
    target: HarnessHookTargetSchema,
  })
  .strict();
export const HarnessHookSchema = z.union([
  z.object({ beforeInvocation: HarnessHookConfigurationSchema }).strict(),
  z.object({ afterInvocation: HarnessHookConfigurationSchema }).strict(),
  z.object({ beforeToolCall: HarnessHookConfigurationSchema }).strict(),
  z.object({ afterToolCall: HarnessHookConfigurationSchema }).strict(),
]);
export type HarnessHook = z.infer<typeof HarnessHookSchema>;
export const HarnessHooksSchema = z
  .array(HarnessHookSchema)
  .max(20)
  .superRefine(
    uniqueBy(
      (hook) => Object.values(hook)[0]!.name,
      (name) => `Duplicate hook name: ${name}`,
    ),
  );

export const HarnessAuthorizerConfigSchema = z.object({
  customJwtAuthorizer: AuthorizerConfigSchema.shape.customJwtAuthorizer
    .unwrap()
    .safeExtend({
      advertisedScopeMapping: z
        .record(AllowedScopeSchema, AllowedScopeSchema)
        .refine(
          (mapping) => Object.keys(mapping).length >= 1 && Object.keys(mapping).length <= 50,
          "advertisedScopeMapping must contain 1-50 entries",
        )
        .optional(),
    })
    .optional(),
});

export const HarnessSpecSchema = z
  .object({
    name: HarnessNameSchema,
    model: HarnessModelSchema,
    systemPrompt: z
      .string()
      .refine((val) => val.trim().length > 0, {
        message: "systemPrompt must not be empty or whitespace-only",
      })
      .refine((val) => !looksLikeLegacyPromptPath(val), {
        message:
          "systemPrompt looks like a file path. It is now always literal text — put file-backed prompts in a `system-prompt.md` in the harness directory (auto-discovered), or inline the prompt text here.",
      })
      .optional(),
    tools: z
      .array(HarnessToolSchema)
      .default([])
      .superRefine(
        uniqueBy(
          (tool) => tool.name,
          (name) => `Duplicate tool name: ${name}`,
        ),
      ),
    skills: z.array(HarnessSkillSchema).default([]),
    allowedTools: z.array(AllowedToolSchema).optional(),
    hooks: HarnessHooksSchema.optional(),
    memory: HarnessMemoryRefSchema.optional(),
    maxIterations: z.number().int().min(1).optional(),
    maxTokens: z.number().int().min(1).optional(),
    timeoutSeconds: z.number().int().min(1).optional(),
    truncation: HarnessTruncationConfigSchema.optional(),
    containerUri: ContainerUriSchema.optional(),
    build: BuildTypeSchema.exclude(["CodeZip"]).optional(),
    buildContextPath: ProjectRuntimeSchema.shape.buildContextPath,
    customDockerBuildArgs: ProjectRuntimeSchema.shape.customDockerBuildArgs,
    dockerfile: z.string().min(1).optional(),
    executionRoleArn: z.string().optional(),
    networkMode: NetworkModeSchema.optional(),
    networkConfig: NetworkConfigSchema.optional(),
    lifecycleConfig: LifecycleConfigurationSchema.optional(),
    sessionStoragePath: SessionStorageSchema.shape.mountPath.optional(),
    efsAccessPoints: z.array(EfsAccessPointConfigSchema).max(2).optional(),
    s3AccessPoints: z.array(S3FilesAccessPointConfigSchema).max(2).optional(),
    environmentVariables: z
      .record(
        z.string().min(1).max(MAX_ENV_VAR_KEY_LENGTH),
        z.string().max(MAX_ENV_VAR_VALUE_LENGTH),
      )
      .refine((rec) => Object.keys(rec).length <= MAX_ENV_VARS, {
        message: `A maximum of ${MAX_ENV_VARS} environment variables is allowed`,
      })
      .optional(),
    authorizerType: RuntimeAuthorizerTypeSchema.optional(),
    authorizerConfiguration: HarnessAuthorizerConfigSchema.optional(),
    connections: z.array(ConnectionSchema).optional(),
    tags: TagsSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.build !== undefined && data.dockerfile === undefined) {
      ctx.addIssue({ code: "custom", message: "build requires a Dockerfile", path: ["build"] });
    }
    // dockerfile is reported by the mutually-exclusive check below.
    for (const field of ["build", "buildContextPath", "customDockerBuildArgs"] as const) {
      if (data.containerUri !== undefined && data[field] !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: `${field} cannot be combined with containerUri`,
          path: [field],
        });
      }
    }
    for (const field of ["buildContextPath", "customDockerBuildArgs"] as const) {
      if (data[field] !== undefined && data.dockerfile === undefined) {
        ctx.addIssue({ code: "custom", message: `${field} requires a Dockerfile`, path: [field] });
      }
    }
    // Reserved by the CodeBuild build environment; ContainerLocal builds locally.
    // Keep in step with the @aws/agentcore-cdk schema.
    for (const key of Object.keys(data.customDockerBuildArgs ?? {})) {
      if (data.build !== "ContainerLocal" && isReservedBuildArgKey(key)) {
        ctx.addIssue({
          code: "custom",
          message: `customDockerBuildArgs key "${key}" is reserved by the build environment`,
          path: ["customDockerBuildArgs", key],
        });
      }
    }
    if (data.containerUri !== undefined && data.dockerfile !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "containerUri and dockerfile are mutually exclusive",
        path: ["containerUri"],
      });
    }
    if (data.networkMode === "VPC" && !data.networkConfig) {
      ctx.addIssue({
        code: "custom",
        message: "networkConfig is required when networkMode is VPC",
        path: ["networkConfig"],
      });
    }
    if (data.networkMode !== "VPC" && data.networkConfig) {
      ctx.addIssue({
        code: "custom",
        message: "networkConfig is only allowed when networkMode is VPC",
        path: ["networkConfig"],
      });
    }
    if (
      data.networkMode === "VPC" &&
      data.dockerfile &&
      data.build !== "ContainerLocal" &&
      !data.networkConfig?.vpcId
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "networkConfig.vpcId is required for Dockerfile builds in VPC mode (CodeBuild cannot infer the VPC from subnets)",
        path: ["networkConfig", "vpcId"],
      });
    }
    if (
      data.networkMode === "VPC" &&
      data.dockerfile !== undefined &&
      data.build !== "ContainerLocal" &&
      data.networkConfig &&
      data.networkConfig.securityGroups.length > MAX_CONTAINER_BUILD_SECURITY_GROUPS
    ) {
      ctx.addIssue({
        code: "custom",
        message: `Container builds in VPC mode allow at most ${MAX_CONTAINER_BUILD_SECURITY_GROUPS} security groups (CodeBuild limit)`,
        path: ["networkConfig", "securityGroups"],
      });
    }
    if (
      (data.efsAccessPoints?.length || data.s3AccessPoints?.length) &&
      data.networkMode !== "VPC"
    ) {
      ctx.addIssue({
        code: "custom",
        message: "efsAccessPoints and s3AccessPoints require networkMode: VPC",
        path: ["efsAccessPoints"],
      });
    }
    const mountPaths: string[] = [];
    if (data.sessionStoragePath) mountPaths.push(data.sessionStoragePath.replace(/\/$/, ""));
    for (const ap of data.efsAccessPoints ?? []) mountPaths.push(ap.mountPath.replace(/\/$/, ""));
    for (const ap of data.s3AccessPoints ?? []) mountPaths.push(ap.mountPath.replace(/\/$/, ""));
    if (new Set(mountPaths).size !== mountPaths.length) {
      ctx.addIssue({
        code: "custom",
        message: "Filesystem mount paths must be unique",
        path: ["efsAccessPoints"],
      });
    }
    if (
      data.authorizerType === "CUSTOM_JWT" &&
      !data.authorizerConfiguration?.customJwtAuthorizer
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "authorizerConfiguration with customJwtAuthorizer is required when authorizerType is CUSTOM_JWT",
        path: ["authorizerConfiguration"],
      });
    }
    if (data.authorizerType !== "CUSTOM_JWT" && data.authorizerConfiguration) {
      ctx.addIssue({
        code: "custom",
        message: "authorizerConfiguration is only allowed when authorizerType is CUSTOM_JWT",
        path: ["authorizerConfiguration"],
      });
    }
  });
export type HarnessSpec = z.infer<typeof HarnessSpecSchema>;

const { provider: _provider, ...modelConfigFields } = HarnessModelSchema.shape;
const modelConfigSchema = z.object(modelConfigFields).strict();
const { mode: _managedMode, ...managedMemoryFields } = ManagedMemoryRefSchema.shape;
const { mode: _existingMode, ...existingMemoryFields } = ExistingMemoryRefSchema.shape;
const {
  networkMode,
  networkConfig,
  lifecycleConfig,
  sessionStoragePath,
  efsAccessPoints,
  s3AccessPoints,
  containerUri,
  authorizerType: _authorizerType,
  authorizerConfiguration,
  ...yamlFields
} = HarnessSpecSchema.shape;

/** The on-disk format only; CLI options and construct inputs keep their existing shape. */
export const HarnessYamlSchema = z
  .object({
    ...yamlFields,
    model: z.union([
      z
        .object({ bedrockModelConfig: modelConfigSchema })
        .strict()
        .transform(({ bedrockModelConfig }) => ({ provider: "bedrock", ...bedrockModelConfig })),
      z
        .object({ openAiModelConfig: modelConfigSchema })
        .strict()
        .transform(({ openAiModelConfig }) => ({ provider: "open_ai", ...openAiModelConfig })),
      z
        .object({ geminiModelConfig: modelConfigSchema })
        .strict()
        .transform(({ geminiModelConfig }) => ({ provider: "gemini", ...geminiModelConfig })),
      z
        .object({ liteLlmModelConfig: modelConfigSchema })
        .strict()
        .transform(({ liteLlmModelConfig }) => ({ provider: "lite_llm", ...liteLlmModelConfig })),
    ]),
    memory: z
      .union([
        z
          .object({ managedMemoryConfiguration: z.object(managedMemoryFields).strict() })
          .strict()
          .transform(({ managedMemoryConfiguration }) => ({
            mode: "managed",
            ...managedMemoryConfiguration,
          })),
        z
          .object({ agentCoreMemoryConfiguration: z.object(existingMemoryFields).strict() })
          .strict()
          .transform(({ agentCoreMemoryConfiguration }) => ({
            mode: "existing",
            ...agentCoreMemoryConfiguration,
          })),
        z
          .object({ disabled: z.object({}).strict() })
          .strict()
          .transform(() => ({ mode: "disabled" })),
      ])
      .optional(),
    systemPrompt: z
      .array(z.object({ text: z.string() }).strict())
      .length(1)
      .transform(([block]) => block!.text)
      .optional(),
    skills: z
      .array(
        z.union([
          HarnessSkillPathSourceSchema,
          HarnessSkillAwsSkillsSourceSchema,
          z
            .object({ s3: z.object({ uri: HarnessSkillS3SourceSchema.shape.s3Uri }).strict() })
            .strict()
            .transform(({ s3 }) => ({ s3Uri: s3.uri })),
          z
            .object({
              git: z
                .object({
                  url: HarnessSkillGitSourceSchema.shape.gitUrl,
                  path: HarnessSkillGitSourceSchema.shape.path,
                  auth: HarnessSkillGitSourceSchema.shape.auth,
                })
                .strict(),
            })
            .strict()
            .transform(({ git: { url, ...git } }) => ({ gitUrl: url, ...git })),
        ]),
      )
      .optional(),
    environmentArtifact: z
      .object({
        containerConfiguration: z.object({ containerUri: containerUri.unwrap() }).strict(),
      })
      .strict()
      .optional(),
    environment: z
      .object({
        agentCoreRuntimeEnvironment: z
          .object({
            networkConfiguration: z
              .object({
                networkMode: networkMode.unwrap(),
                networkModeConfig: networkConfig.unwrap().omit({ vpcId: true }).strict().optional(),
              })
              .strict()
              .optional(),
            lifecycleConfiguration: lifecycleConfig,
            filesystemConfigurations: z
              .array(
                z.union([
                  z
                    .object({
                      sessionStorage: z.object({ mountPath: sessionStoragePath.unwrap() }).strict(),
                    })
                    .strict(),
                  z.object({ efsAccessPoint: efsAccessPoints.unwrap().element }).strict(),
                  z.object({ s3FilesAccessPoint: s3AccessPoints.unwrap().element }).strict(),
                ]),
              )
              .refine(
                (mounts) => mounts.filter((mount) => "sessionStorage" in mount).length <= 1,
                "Only one sessionStorage mount is allowed",
              )
              .optional(),
          })
          .strict(),
      })
      .strict()
      .optional(),
    networkConfig: networkConfig.unwrap().pick({ vpcId: true }).required().strict().optional(),
    authorizerConfiguration: z
      .object({
        customJWTAuthorizer: authorizerConfiguration.unwrap().shape.customJwtAuthorizer.unwrap(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .transform(
    ({
      environment,
      environmentArtifact,
      authorizerConfiguration,
      networkConfig,
      ...spec
    }): unknown => {
      const runtime = environment?.agentCoreRuntimeEnvironment;
      const network = runtime?.networkConfiguration;
      const mounts = runtime?.filesystemConfigurations;
      return {
        ...spec,
        containerUri: environmentArtifact?.containerConfiguration.containerUri,
        networkMode: network?.networkMode ?? "PUBLIC",
        networkConfig:
          network?.networkModeConfig || networkConfig
            ? { ...network?.networkModeConfig, ...networkConfig }
            : undefined,
        lifecycleConfig: runtime?.lifecycleConfiguration,
        sessionStoragePath: mounts?.find((mount) => "sessionStorage" in mount)?.sessionStorage
          .mountPath,
        efsAccessPoints: mounts?.flatMap((mount) =>
          "efsAccessPoint" in mount ? [mount.efsAccessPoint] : [],
        ),
        s3AccessPoints: mounts?.flatMap((mount) =>
          "s3FilesAccessPoint" in mount ? [mount.s3FilesAccessPoint] : [],
        ),
        authorizerType: authorizerConfiguration ? "CUSTOM_JWT" : "AWS_IAM",
        authorizerConfiguration: authorizerConfiguration
          ? { customJwtAuthorizer: authorizerConfiguration.customJWTAuthorizer }
          : undefined,
      };
    },
  )
  .pipe(HarnessSpecSchema);

const MODEL_CONFIG_KEYS = {
  bedrock: "bedrockModelConfig",
  open_ai: "openAiModelConfig",
  gemini: "geminiModelConfig",
  lite_llm: "liteLlmModelConfig",
} as const satisfies Record<HarnessModelProvider, string>;

const MEMORY_CONFIG_KEYS = {
  managed: "managedMemoryConfiguration",
  existing: "agentCoreMemoryConfiguration",
  disabled: "disabled",
} as const satisfies Record<HarnessMemoryRef["mode"], string>;

/**
 * Encodes a harness spec as a `harness.yaml` document: the inverse of
 * {@link HarnessYamlSchema}'s transform. Fields that are unset are omitted.
 *
 * The on-disk format cannot say "no network mode" or "no authorizer type": reading
 * it back always yields `networkMode: PUBLIC` and `authorizerType: AWS_IAM`
 * (or `CUSTOM_JWT` with an authorizer configuration), which is what an unset
 * field means.
 */
export function encodeHarnessYaml(spec: HarnessSpec): Record<string, unknown> {
  const {
    name,
    model,
    systemPrompt,
    tools,
    skills,
    allowedTools,
    memory,
    containerUri,
    networkMode,
    networkConfig,
    lifecycleConfig,
    sessionStoragePath,
    efsAccessPoints,
    s3AccessPoints,
    authorizerType: _authorizerType,
    authorizerConfiguration,
    ...settings
  } = spec;
  const { provider, ...modelConfig } = model;
  const { mode, ...memoryConfig } = memory ?? {};
  const mounts = [
    ...(sessionStoragePath ? [{ sessionStorage: { mountPath: sessionStoragePath } }] : []),
    ...(efsAccessPoints ?? []).map((efsAccessPoint) => ({ efsAccessPoint })),
    ...(s3AccessPoints ?? []).map((s3FilesAccessPoint) => ({ s3FilesAccessPoint })),
  ];
  const runtime = withoutUndefined({
    networkConfiguration: networkMode
      ? withoutUndefined({
          networkMode,
          networkModeConfig: networkConfig && {
            subnets: networkConfig.subnets,
            securityGroups: networkConfig.securityGroups,
          },
        })
      : undefined,
    lifecycleConfiguration: lifecycleConfig,
    filesystemConfigurations:
      mounts.length || efsAccessPoints !== undefined || s3AccessPoints !== undefined
        ? mounts
        : undefined,
  });
  return withoutUndefined({
    name,
    model: { [MODEL_CONFIG_KEYS[provider]]: modelConfig },
    systemPrompt: systemPrompt === undefined ? undefined : [{ text: systemPrompt }],
    tools,
    skills: skills.map((skill) => {
      if ("s3Uri" in skill) return { s3: { uri: skill.s3Uri } };
      if ("gitUrl" in skill) {
        const { gitUrl, ...git } = skill;
        return { git: { url: gitUrl, ...git } };
      }
      return skill;
    }),
    allowedTools,
    memory: mode ? { [MEMORY_CONFIG_KEYS[mode]]: memoryConfig } : undefined,
    ...settings,
    environmentArtifact: containerUri ? { containerConfiguration: { containerUri } } : undefined,
    environment: Object.keys(runtime).length ? { agentCoreRuntimeEnvironment: runtime } : undefined,
    networkConfig: networkConfig?.vpcId ? { vpcId: networkConfig.vpcId } : undefined,
    authorizerConfiguration: authorizerConfiguration && {
      customJWTAuthorizer: authorizerConfiguration.customJwtAuthorizer,
    },
  });
}

function withoutUndefined(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

export const HarnessRegistryEntrySchema = z.object({
  name: HarnessNameSchema,
  path: z.string().min(1, "Path to harness config directory is required"),
});
export type HarnessRegistryEntry = z.infer<typeof HarnessRegistryEntrySchema>;
