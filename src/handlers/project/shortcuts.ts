import z from "zod";
import {
  DEFAULT_EPISODIC_REFLECTION_NAMESPACE_TEMPLATES,
  DEFAULT_STRATEGY_NAMESPACE_TEMPLATES,
  defaultMemoryName,
  type Memory,
} from "../../projectSchemas/memory";
import {
  agentCoreDataPlaneHost,
  boxGatewayBedrockHost as bedrockHostOf,
} from "../../core/project/boxNetwork/egress";
import { InputValidationError } from "../../errors";
import type { AgentCoreGatewayTarget } from "../../projectSchemas/gateway";
import { DEFAULT_MODEL_IDS } from "../../projectSchemas/runtime";
import { TEMPLATE_TAG_KEY } from "../../projectSchemas/tags";
import {
  ScaffoldRuntimeInputSchema,
  type ContainmentLevel,
  type ModelProvider,
  type ScaffoldRuntimeInput,
} from "./types";
import type { RuntimeTemplateProfile } from "./templateProfile";
import { BMA_TEMPLATE_NAME, BMA_TEMPLATE_PROFILE } from "./bma";

/** The default memory that templates ship with. */
export function getDefaultMemorySpec(runtimeName: string): Memory {
  return {
    name: defaultMemoryName(runtimeName),
    eventExpiryDuration: 30,
    strategies: (["SEMANTIC", "EPISODIC"] as const).map((type) => ({
      type,
      namespaceTemplates: DEFAULT_STRATEGY_NAMESPACE_TEMPLATES[type],
      ...(type === "EPISODIC" && {
        reflectionNamespaceTemplates: DEFAULT_EPISODIC_REFLECTION_NAMESPACE_TEMPLATES,
      }),
    })),
  };
}

/**
 * The Bedrock region of the box profile `agentcore create` writes when the caller passes no
 * region. Both create paths pass the region they resolved. Build and deploy write the Box
 * gateway's `bedrock` target, and the AgentCore Runtime profile, for the region they build for
 * instead (`--region`, else `resolveRegion`).
 */
export const DEFAULT_EGRESS_BEDROCK_REGION = "us-west-2";

/** The name of the Box gateway's Bedrock model target, which build and deploy add. */
export const BOX_GATEWAY_BEDROCK_TARGET_NAME = "bedrock";

/** The Bedrock runtime host of `region`, which the Box gateway's Bedrock model target fronts. */
export function boxGatewayBedrockHost(region: string = DEFAULT_EGRESS_BEDROCK_REGION): string {
  return bedrockHostOf(region);
}

/** The Box gateway's passthrough target for the Bedrock model endpoint, signed with its role. */
export function getBoxGatewayBedrockTargetSpec(
  region: string = DEFAULT_EGRESS_BEDROCK_REGION,
): AgentCoreGatewayTarget {
  return {
    name: BOX_GATEWAY_BEDROCK_TARGET_NAME,
    targetType: "passthrough",
    passthrough: { endpoint: `https://${boxGatewayBedrockHost(region)}`, protocolType: "CUSTOM" },
    outboundAuth: { type: "GATEWAY_IAM_ROLE", service: "bedrock", region },
  };
}

export { agentCoreDataPlaneHost };

/**
 * Whether the scaffolded agent calls Bedrock for its model: the Bedrock
 * provider, or LiteLLM with a `bedrock/` model id (its default).
 */
export function callsBedrockModel(input: Pick<ScaffoldRuntimeInput, "modelProvider" | "modelId">) {
  const provider = input.modelProvider ?? "Bedrock";
  if (provider === "Bedrock") return true;
  if (provider !== "LiteLLM") return false;
  return (input.modelId ?? DEFAULT_MODEL_IDS.LiteLLM).startsWith("bedrock/");
}

type RuntimeTemplateShortcut = {
  runtimeName: string;
  /** One line shown next to the template name in the create wizard. */
  description: string;
  build: ScaffoldRuntimeInput["build"];
  language: ScaffoldRuntimeInput["language"];
  framework: ScaffoldRuntimeInput["framework"];
  protocol?: ScaffoldRuntimeInput["protocol"];
  modelProvider?: ModelProvider;
  /** Ships with memory. */
  includesMemory: boolean;
  /**
   * Runs its agent in Strands Box: create makes a Box project (`"projectType": "box"`) with the
   * box profile, the runtime's Box gateway, and the box start (a start script for CodeZip, the
   * Dockerfile for a container). Only the box templates do; every other template runs its agent
   * the usual way.
   */
  box: boolean;
  /** Accepts --model-provider / --model-id / --api-key / --api-base overrides; Bedrock-only otherwise. */
  supportsModelProviderOverride: boolean;
  runtimeVersion?: NonNullable<ScaffoldRuntimeInput["runtimeVersion"]>;
  /** Exceptional runtime and dependency behavior for this template. */
  profile?: RuntimeTemplateProfile;
};

/** The templates that each have a box twin: the same template, run in Strands Box. */
const AGENT_PYTHON_MINIMAL = {
  runtimeName: "agent_python_minimal",
  description: "minimal Python project, no agent framework",
  build: "CodeZip",
  language: "Python",
  framework: "none",
  modelProvider: "Bedrock",
  includesMemory: false,
  box: false,
  supportsModelProviderOverride: false,
  runtimeVersion: "PYTHON_3_14",
} as const satisfies RuntimeTemplateShortcut;

const AGENT_PYTHON_STRANDS = {
  runtimeName: "agent_python_strands",
  description: "Strands agent with AgentCore Memory, Bedrock or another model provider",
  build: "CodeZip",
  language: "Python",
  framework: "strands",
  modelProvider: "Bedrock",
  includesMemory: true,
  box: false,
  supportsModelProviderOverride: true,
  runtimeVersion: "PYTHON_3_14",
} as const satisfies RuntimeTemplateShortcut;

const AGENT_PYTHON_STRANDS_CONTAINER = {
  runtimeName: "agent_python_strands_container",
  description:
    "Strands agent with AgentCore Memory, Bedrock or another model provider, container-based deployment",
  build: "Container",
  language: "Python",
  framework: "strands",
  modelProvider: "Bedrock",
  includesMemory: true,
  box: false,
  supportsModelProviderOverride: true,
} as const satisfies RuntimeTemplateShortcut;

const AGENT_PYTHON_LANGCHAIN = {
  runtimeName: "agent_python_langchain",
  description: "LangChain agent with Bedrock for inference",
  build: "CodeZip",
  language: "Python",
  framework: "langchain",
  modelProvider: "Bedrock",
  includesMemory: false,
  box: false,
  supportsModelProviderOverride: false,
  runtimeVersion: "PYTHON_3_14",
} as const satisfies RuntimeTemplateShortcut;

const MCP_PYTHON_FASTMCP = {
  runtimeName: "mcp_python_fastmcp",
  description: "MCP server exposing tools with FastMCP",
  build: "CodeZip",
  language: "Python",
  framework: "none",
  protocol: "MCP",
  includesMemory: false,
  box: false,
  supportsModelProviderOverride: false,
  runtimeVersion: "PYTHON_3_14",
} as const satisfies RuntimeTemplateShortcut;

const A2A_PYTHON_STRANDS = {
  runtimeName: "a2a_python_strands",
  description: "Strands agent speaking the A2A protocol, Bedrock or another model provider",
  build: "CodeZip",
  language: "Python",
  framework: "strands",
  protocol: "A2A",
  modelProvider: "Bedrock",
  includesMemory: true,
  box: false,
  supportsModelProviderOverride: true,
  runtimeVersion: "PYTHON_3_14",
} as const satisfies RuntimeTemplateShortcut;

const AGUI_PYTHON_STRANDS = {
  runtimeName: "agui_python_strands",
  description: "Strands agent speaking AG-UI, Bedrock or another model provider",
  build: "CodeZip",
  language: "Python",
  framework: "strands",
  protocol: "AGUI",
  modelProvider: "Bedrock",
  includesMemory: true,
  box: false,
  supportsModelProviderOverride: true,
  runtimeVersion: "PYTHON_3_14",
} as const satisfies RuntimeTemplateShortcut;

/**
 * The runtime templates. agent-python-strands offers both CodeZip and container
 * builds; Bedrock Managed Agents is a specialized container-only environment.
 * Every other template is CodeZip-only.
 */
export const RUNTIME_TEMPLATE_SHORTCUTS = {
  "agent-python-minimal": AGENT_PYTHON_MINIMAL,
  "agent-python-minimal-box": {
    ...AGENT_PYTHON_MINIMAL,
    runtimeName: "agent_python_minimal_box",
    description: "minimal Python project in Strands Box, no agent framework",
    box: true,
  },
  "agent-python-strands": AGENT_PYTHON_STRANDS,
  "agent-python-strands-container": AGENT_PYTHON_STRANDS_CONTAINER,
  "agent-python-strands-box": {
    ...AGENT_PYTHON_STRANDS,
    runtimeName: "agent_python_strands_box",
    description:
      "Strands agent in Strands Box with AgentCore Memory, Bedrock or another model provider",
    box: true,
  },
  "agent-python-strands-box-container": {
    ...AGENT_PYTHON_STRANDS_CONTAINER,
    runtimeName: "agent_python_strands_box_container",
    description:
      "Strands agent in Strands Box with AgentCore Memory, Bedrock or another model provider, container-based deployment",
    box: true,
  },
  "agent-typescript-strands": {
    runtimeName: "agent_typescript_strands",
    description:
      "Strands agent in TypeScript with AgentCore Memory, Bedrock or another model provider",
    build: "CodeZip",
    language: "TypeScript",
    framework: "strands",
    modelProvider: "Bedrock",
    includesMemory: true,
    box: false,
    supportsModelProviderOverride: true,
    runtimeVersion: "NODE_22",
  },
  "agent-python-langchain": AGENT_PYTHON_LANGCHAIN,
  "agent-python-langchain-box": {
    ...AGENT_PYTHON_LANGCHAIN,
    runtimeName: "agent_python_langchain_box",
    description: "LangChain agent in Strands Box with Bedrock for inference",
    box: true,
  },
  "agent-typescript-vercel": {
    runtimeName: "agent_typescript_vercel",
    description: "Vercel AI SDK agent in TypeScript, Bedrock for inference",
    build: "CodeZip",
    language: "TypeScript",
    framework: "vercelai",
    modelProvider: "Bedrock",
    includesMemory: false,
    box: false,
    supportsModelProviderOverride: false,
    runtimeVersion: "NODE_22",
  },
  [BMA_TEMPLATE_NAME]: {
    runtimeName: "environment_python_bma",
    description: "Execution environment for Bedrock Managed Agents",
    build: "Container",
    language: "Python",
    framework: "bma",
    protocol: "HTTP",
    includesMemory: false,
    box: false,
    supportsModelProviderOverride: false,
    profile: BMA_TEMPLATE_PROFILE,
  },
  "mcp-python-fastmcp": MCP_PYTHON_FASTMCP,
  "a2a-python-strands": A2A_PYTHON_STRANDS,
  "a2a-python-strands-box": {
    ...A2A_PYTHON_STRANDS,
    runtimeName: "a2a_python_strands_box",
    description:
      "Strands agent speaking the A2A protocol in Strands Box, Bedrock or another model provider",
    box: true,
  },
  "agui-python-strands": AGUI_PYTHON_STRANDS,
  "agui-python-strands-box": {
    ...AGUI_PYTHON_STRANDS,
    runtimeName: "agui_python_strands_box",
    description: "Strands agent speaking AG-UI in Strands Box, Bedrock or another model provider",
    box: true,
  },
} as const satisfies Record<string, RuntimeTemplateShortcut>;

export type RuntimeTemplateShortcutName = keyof typeof RUNTIME_TEMPLATE_SHORTCUTS;

const PROTOCOL_ORDER: Record<NonNullable<ScaffoldRuntimeInput["protocol"]>, number> = {
  HTTP: 0,
  A2A: 1,
  AGUI: 2,
  MCP: 3,
};
const LANGUAGE_ORDER: Record<ScaffoldRuntimeInput["language"], number> = {
  Python: 0,
  TypeScript: 1,
};
const FRAMEWORK_ORDER: Record<ScaffoldRuntimeInput["framework"], number> = {
  strands: 0,
  langchain: 1,
  vercelai: 2,
  bma: 3,
  none: 4,
};
const BUILD_ORDER: Record<ScaffoldRuntimeInput["build"], number> = {
  CodeZip: 0,
  Container: 1,
  ContainerLocal: 2,
};

function templateSortKey(template: RuntimeTemplateShortcut): number[] {
  return [
    PROTOCOL_ORDER[template.protocol ?? "HTTP"],
    LANGUAGE_ORDER[template.language],
    FRAMEWORK_ORDER[template.framework],
    BUILD_ORDER[template.build],
    // A box template follows the template it runs in a box.
    template.box ? 1 : 0,
  ];
}

/** Template names ordered by protocol, then language, framework, and build, for `--template` help and the wizard. */
export const RUNTIME_TEMPLATE_SHORTCUT_NAMES = (
  Object.keys(RUNTIME_TEMPLATE_SHORTCUTS) as RuntimeTemplateShortcutName[]
).sort((a, b) => {
  const left = templateSortKey(RUNTIME_TEMPLATE_SHORTCUTS[a]);
  const right = templateSortKey(RUNTIME_TEMPLATE_SHORTCUTS[b]);
  return left.map((value, i) => value - right[i]!).find((diff) => diff !== 0) ?? 0;
}) as unknown as readonly [RuntimeTemplateShortcutName, ...RuntimeTemplateShortcutName[]];

/** The empty template scaffolds a project with no runtime and no harness. */
export const EMPTY_TEMPLATE_NAME = "empty";
const EMPTY_TEMPLATE_DESCRIPTION = "empty project with no Runtime or harness";

export type TemplateName = RuntimeTemplateShortcutName | typeof EMPTY_TEMPLATE_NAME;

/** Every `--template` value: the runtime shortcuts plus the empty project template. */
export const PROJECT_TEMPLATE_NAMES = [
  ...RUNTIME_TEMPLATE_SHORTCUT_NAMES,
  EMPTY_TEMPLATE_NAME,
] as unknown as readonly [TemplateName, ...TemplateName[]];

/** Whether a template runs its agent in Strands Box, the only case where `--containment` applies. */
export const isBoxTemplate = (template: TemplateName): boolean =>
  template !== EMPTY_TEMPLATE_NAME && RUNTIME_TEMPLATE_SHORTCUTS[template].box;

/**
 * Long-form `--template` help generated from the same registry used to resolve
 * templates and populate the TUI. Project creation also offers the empty
 * project template; adding a Runtime does not.
 */
export function formatTemplateParameterHelp(options?: { includeEmpty?: boolean }): string {
  const names: readonly TemplateName[] = options?.includeEmpty
    ? PROJECT_TEMPLATE_NAMES
    : RUNTIME_TEMPLATE_SHORTCUT_NAMES;
  const descriptions = names.map((name) => ({
    name,
    description:
      name === EMPTY_TEMPLATE_NAME
        ? EMPTY_TEMPLATE_DESCRIPTION
        : RUNTIME_TEMPLATE_SHORTCUTS[name].description,
  }));
  const nameWidth = Math.max(...descriptions.map(({ name }) => name.length));

  return [
    "(template name)",
    "Available templates:",
    ...descriptions.map(({ name, description }) => `  ${name.padEnd(nameWidth + 2)}${description}`),
  ].join("\n");
}

/** The builds a container template can use: CodeBuild (its default) or a local Docker build. */
export const CONTAINER_TEMPLATE_BUILDS = ["Container", "ContainerLocal"] as const;
export type ContainerTemplateBuild = (typeof CONTAINER_TEMPLATE_BUILDS)[number];

/** Whether a template builds a container image, the only case where `create --build-config` applies. */
export const isContainerTemplate = (template: TemplateName): boolean =>
  template !== EMPTY_TEMPLATE_NAME && RUNTIME_TEMPLATE_SHORTCUTS[template].build === "Container";

/**
 * The build a container template gets when `--build-config` does not choose one: a private-VPC
 * project builds its image locally (ContainerLocal), so the build does not depend on CodeBuild.
 * Every other template keeps its own build.
 */
export function defaultTemplateBuild(
  template: TemplateName,
  containment: ContainmentLevel | undefined,
): ContainerTemplateBuild | undefined {
  return containment === "private-vpc" && isContainerTemplate(template)
    ? "ContainerLocal"
    : undefined;
}

/** The error for `--build-config` on a template that does not build a container image. */
export function buildConfigNeedsContainerTemplateMessage(): string {
  return (
    "--build-config needs a container template: " +
    `${RUNTIME_TEMPLATE_SHORTCUT_NAMES.filter(isContainerTemplate).join(", ")}.`
  );
}

type RuntimeTemplateOverrides = {
  runtimeName?: string;
  /** Replaces a container template's build: ContainerLocal builds the same image with local Docker. */
  build?: ContainerTemplateBuild;
  modelProvider?: ModelProvider;
  modelId?: string;
  apiKey?: string;
  apiBase?: string;
};

export function resolveRuntimeTemplateShortcut(
  name: RuntimeTemplateShortcutName,
  overrides?: RuntimeTemplateOverrides,
): ScaffoldRuntimeInput {
  const template: RuntimeTemplateShortcut = RUNTIME_TEMPLATE_SHORTCUTS[name];
  if (overrides?.build !== undefined && !isContainerTemplate(name)) {
    throw new InputValidationError(buildConfigNeedsContainerTemplateMessage());
  }
  const runtimeName = overrides?.runtimeName ?? template.runtimeName;
  const profile: RuntimeTemplateProfile | undefined = template.supportsModelProviderOverride
    ? { ...template.profile, modelProviderOverride: true }
    : template.profile;

  const input = {
    runtimeName,
    build: overrides?.build ?? template.build,
    language: template.language,
    framework: template.framework,
    protocol: template.protocol,
    modelProvider: template.supportsModelProviderOverride
      ? (overrides?.modelProvider ?? template.modelProvider)
      : template.modelProvider,
    ...(overrides?.modelId !== undefined && { modelId: overrides.modelId }),
    ...(overrides?.apiKey !== undefined && { apiKey: overrides.apiKey }),
    ...(overrides?.apiBase !== undefined && { apiBase: overrides.apiBase }),
    ...(template.includesMemory && { memory: getDefaultMemorySpec(runtimeName) }),
    ...(template.box && { boxTemplate: true }),
    runtimeVersion: template.runtimeVersion,
    // A Box template tags its runtime with its own name, after any tags of its profile so none
    // replaces it; newProjectSpec copies the tag to its Box gateway.
    templateProfile: template.box
      ? {
          ...profile,
          runtime: {
            ...profile?.runtime,
            tags: { ...profile?.runtime?.tags, [TEMPLATE_TAG_KEY]: name },
          },
        }
      : profile,
  };

  const result = ScaffoldRuntimeInputSchema.safeParse(input);
  if (!result.success) throw new InputValidationError(z.prettifyError(result.error));
  return result.data;
}
