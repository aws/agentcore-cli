import { HarnessSpecSchema } from "../../projectSchemas/harness";
import type { ExportNote } from "../../core/project/templates/export";
import type { CredentialSchema } from "../../projectSchemas/credential";
import type { PaymentConnectorSchema, PaymentManagerSchema } from "../../projectSchemas/payment";
import type { ConfigBundleSchema } from "../../projectSchemas/config-bundle";
import { MemorySchema } from "../../projectSchemas/memory";
import type { EvaluatorSchema, EvaluationLevel } from "../../projectSchemas/evaluator";
import type { ProjectSpecSchema } from "../../projectSchemas/project";
import z from "zod";
import type {
  ImportBedrockAgentInput,
  RuntimeDocsConfig,
  RuntimeResourceConfig,
} from "./add/runtime/types";
import type { OnlineEvalConfigSchema } from "../../projectSchemas/online-eval-config";
import { AgentNameSchema, BuildTypeSchema } from "../../projectSchemas/runtime";
import {
  isContainerBuild,
  ProtocolModeSchema,
  RuntimeVersionSchema,
} from "../../projectSchemas/constants";
import type { AgentCoreGateway, AgentCoreGatewayTarget } from "../../projectSchemas/gateway";
import type { PolicyEngineSchema, PolicySchema } from "../../projectSchemas/policy";
import type { AwsDeploymentTarget } from "../../projectSchemas/aws-targets";
import type {
  OverridableRuntimeField,
  TargetOverride,
} from "../../projectSchemas/target-overrides";
import type { ProgressEvent } from "../../tui/progress";
import type { AwsCredentialProvider } from "../../core/types";
import type { LegacyProjectInfo } from "../../core/project/legacy/types";
import { RuntimeTemplateProfileSchema } from "./templateProfile";

export const CONTAINMENT_LEVELS = ["contained", "private-vpc"] as const;
export type ContainmentLevel = (typeof CONTAINMENT_LEVELS)[number];
export const PRIVATE_VPC_COST =
  "about $58/month while deployed for CodeZip, $88 for a container, more with 3 AZs · the VPC is kept after the stack is deleted and counts toward the account's VPC quota until you delete it";
export const PRIVATE_VPC_NOTE = `containment: private VPC with no internet path · ${PRIVATE_VPC_COST}`;

type CreateProjectInputBase = {
  /** The name of the project; also the directory it is scaffolded into. */
  name: string;
  /** `private-vpc` writes `"containment": "PRIVATE_VPC"` on the runtime. Missing means `contained`. */
  containment?: ContainmentLevel;
  /** Skip installing dependencies (npm install, uv sync). */
  skipInstall?: boolean;
  /** Skip initializing a git repository. */
  skipGit?: boolean;
  /**
   * The effective AWS region the CLI already resolved (--region flag, env,
   * shared config file). The box profile create writes calls Bedrock there.
   */
  region?: string;
};

/** Set of arguments needed to scaffold a managed code-based evaluator. */
export type ManagedEvaluatorScaffoldInput = {
  name: string;
  level: EvaluationLevel;
  description?: string;
  kmsKeyArn?: string;
  tags?: Record<string, string>;
  timeoutSeconds?: number;
};

/** Model providers the scaffolded runtime code can target. */
import { ModelProviderSchema } from "../../projectSchemas/runtime";
export { MODEL_PROVIDERS, ModelProviderSchema } from "../../projectSchemas/runtime";
export type { ModelProvider } from "../../projectSchemas/runtime";

/** Shown when --api-base is combined with a provider other than OpenAICompatible. */
export const API_BASE_OPENAI_COMPATIBLE_ONLY_MESSAGE =
  "an API base URL is only supported with the openai_compatible model provider, which points " +
  "the OpenAI client at that endpoint; open_ai always calls api.openai.com";

/** Shown when the OpenAICompatible provider is chosen without a base URL. */
export const API_BASE_REQUIRED_MESSAGE =
  "--model-provider openai_compatible requires --api-base <url>, the base URL of the " +
  "OpenAI-compatible endpoint to call";

/** Shown when the OpenAICompatible provider is chosen without a model id. */
export const MODEL_ID_REQUIRED_MESSAGE =
  "--model-provider openai_compatible requires --model-id <model>: the model name at your " +
  "endpoint (there is no default)";

/** Shown when LiteLLM is requested for a TypeScript template. */
export const LITELLM_PYTHON_ONLY_MESSAGE =
  "the LiteLLM model provider is only available for Python templates; for TypeScript use " +
  "--model-provider openai_compatible with --api-base <url> and --model-id <model>";

/** Set of arguments needed to scaffold a new Runtime-based agent. */
export const ScaffoldRuntimeInputSchema = z
  .object({
    runtimeName: AgentNameSchema,
    build: BuildTypeSchema,
    language: z.enum(["Python", "TypeScript"]),
    framework: z.enum(["strands", "langchain", "vercelai", "bma", "none"]),
    protocol: ProtocolModeSchema.optional(),
    modelProvider: ModelProviderSchema.optional(),
    modelId: z.string().min(1).optional(),
    apiKey: z.string().min(1).optional(),
    /** Base URL of the OpenAI-compatible endpoint; required with, and only with, OpenAICompatible. */
    apiBase: z.string().url().optional(),
    memory: MemorySchema.optional(),
    /** Runs the agent in Strands Box: set by the box templates only. Not persisted: `runtime.box` names the box release. */
    boxTemplate: z.boolean().optional(),
    runtimeVersion: RuntimeVersionSchema.optional(),
    /** Internal metadata supplied by the selected template; never persisted in agentcore.json. */
    templateProfile: RuntimeTemplateProfileSchema.optional(),
  })
  .superRefine(({ modelProvider, apiKey }, ctx) => {
    // LiteLLM routes to any provider (Bedrock by default), so its key is optional;
    // the other non-Bedrock providers always call their own API and require one.
    const requiresApiKey =
      modelProvider !== undefined && modelProvider !== "Bedrock" && modelProvider !== "LiteLLM";
    const allowsApiKey = requiresApiKey || modelProvider === "LiteLLM";
    if (apiKey !== undefined && !allowsApiKey) {
      ctx.addIssue({
        code: "custom",
        message: "API keys are not compatible with Bedrock model providers",
        path: ["apiKey"],
      });
    }
    if (apiKey === undefined && requiresApiKey) {
      ctx.addIssue({
        code: "custom",
        message: `an API key is required for the ${modelProvider} model provider`,
        path: ["apiKey"],
      });
    }
  })
  .superRefine(({ modelProvider, modelId, apiBase, language }, ctx) => {
    // OpenAICompatible is the OpenAI client pointed at a user-named endpoint,
    // so the base URL is its defining input and the model name cannot be
    // defaulted; every other provider calls its own API and takes no base URL.
    if (modelProvider === "OpenAICompatible") {
      if (apiBase === undefined) {
        ctx.addIssue({ code: "custom", message: API_BASE_REQUIRED_MESSAGE, path: ["apiBase"] });
      }
      if (modelId === undefined) {
        ctx.addIssue({ code: "custom", message: MODEL_ID_REQUIRED_MESSAGE, path: ["modelId"] });
      }
    } else if (apiBase !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: API_BASE_OPENAI_COMPATIBLE_ONLY_MESSAGE,
        path: ["apiBase"],
      });
    }
    // LiteLLM is a Python library; the TypeScript Strands SDK has no
    // equivalent, so the route there is the OpenAI client plus a base URL.
    if (modelProvider === "LiteLLM" && language === "TypeScript") {
      ctx.addIssue({
        code: "custom",
        message: LITELLM_PYTHON_ONLY_MESSAGE,
        path: ["modelProvider"],
      });
    }
  })
  .superRefine(({ build, runtimeVersion }, ctx) => {
    if (build === "CodeZip" && runtimeVersion === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "runtimeVersion is required for CodeZip builds",
        path: ["runtimeVersion"],
      });
    }
    if (isContainerBuild({ build }) && runtimeVersion !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "runtimeVersion is not supported for Container builds",
        path: ["runtimeVersion"],
      });
    }
  });

export type ScaffoldRuntimeInput = z.infer<typeof ScaffoldRuntimeInputSchema>;

/** Set of arguments needed to create a project around a harness. */
export type ScaffoldHarnessInput = z.input<typeof HarnessSpecSchema>;

export type CreateProjectInput = CreateProjectInputBase &
  (
    | {
        /** The resolved template parameters. The handler maps --template to these before calling the manager. */
        scaffoldRuntimeInput: ScaffoldRuntimeInput;
        /** Present when runtime files were translated from a Bedrock Agent version. */
        importBedrockAgent?: ImportBedrockAgentInput;
        scaffoldHarnessInput?: undefined;
      }
    | {
        /** The harness the created project declares (the default create path). */
        scaffoldHarnessInput: ScaffoldHarnessInput;
        /**
         * The harness model's API key, already read from its source. Stored in
         * agentcore/.env.local under a project credential the model names; never
         * written to the spec.
         */
        harnessApiKey?: string;
        scaffoldRuntimeInput?: undefined;
        importBedrockAgent?: undefined;
      }
    | {
        /** The empty template: a project with neither a runtime nor a harness. */
        scaffoldRuntimeInput?: undefined;
        scaffoldHarnessInput?: undefined;
        importBedrockAgent?: undefined;
      }
  );

/**
 * A progress event reported while a long-running project operation runs. The
 * same shape as the generic {@link ProgressEvent} the TUI progress driver
 * consumes: a `step` begins a new unit of work (completing the previous one),
 * an `output` line belongs to the current step, and the final step completes
 * when the generator returns (or fails when it throws).
 */
export type ProjectEvent = ProgressEvent;

/** The destructive deployment discovered after a project has been synthesized. */
export type TeardownConfirmationRequest = {
  projectName: string;
  targetName: string;
  /** Human-readable description of the resources the backend will remove. */
  resourceDescription: string;
  account: string;
  region: string;
};

export type TeardownConfirmationHandler = (
  request: TeardownConfirmationRequest,
) => Promise<boolean>;

export type BuildProjectInput = {
  /** Leaves agentcore/cdk/package.json alone instead of syncing it to the CLI's pins (global config). */
  disableDependencyManagement?: boolean;
};

export type DeployProjectInput = BuildProjectInput & {
  /** Name of the aws-targets.json entry to deploy. */
  target: string;
  /**
   * The effective AWS region the CLI already resolved (--region flag, env,
   * shared config file). Used to synthesize the default target when
   * aws-targets.json does not define one — never to override a defined target.
   */
  region: string;
  /** Requests approval after the backend discovers that this deploy is a teardown. */
  confirmTeardown: TeardownConfirmationHandler;
  /** Whether to enable CloudWatch Transaction Search on deploy (from global config). */
  transactionSearch?: boolean;
  /** Leaves the CDK bootstrap stack alone for accounts bootstrapped outside the CLI. */
  skipBootstrap?: boolean;
  /**
   * Called once, before anything is deployed, with the build mode every runtime
   * and harness deploys with: after Dockerfile auto-detection, read from
   * agentcore.json and each harness.yaml.
   */
  onWorkloadBuilds?: (builds: WorkloadBuilds) => void;
  /**
   * Called once the target resolves, before any check of the project, with the number of
   * targets aws-targets.json holds, counting a default target this deploy creates.
   */
  onTargetResolved?: (target: AwsDeploymentTarget, targetCount: number) => void;
};

/** How a workload's code reaches AgentCore, as @aws/agentcore-cdk records it. */
export type WorkloadBuildMode =
  "CodeZip" | "Container" | "ContainerLocal" | "ContainerUri" | "Managed";
/** A workload's key: `runtime/<name>` or `harness/<name>`, matching @aws/agentcore-cdk. */
export type WorkloadKey = `runtime/${string}` | `harness/${string}`;
/** Build mode of every runtime and harness in a project. */
export type WorkloadBuilds = Record<WorkloadKey, WorkloadBuildMode>;
/** Where a ContainerLocal workload is built from, as agentcore.json or harness.yaml sets it. */
export type LocalWorkloadSource = {
  /** Project-relative build context: buildContextPath, else the workload's directory. */
  context: string;
  /** The Dockerfile, relative to the build context. */
  dockerfile: string;
  /** The bring-your-own execution role, when one is set. */
  executionRoleArn?: string;
};
/** Each ContainerLocal workload's build source, by workload key. */
export type LocalWorkloadSources = Map<WorkloadKey, LocalWorkloadSource>;

export type DeployResult = {
  /**
   * Named outputs the deployment produced, e.g. a runtime ARN or a gateway URL.
   * Each backend maps its own notion of outputs into this shape (CDK reads
   * CloudFormation stack outputs; a terraform backend would read `terraform
   * output`), so no individual key is part of the contract — callers render the
   * map rather than indexing into it.
   */
  outputs: Record<string, string>;
  /**
   * Set when the deploy removed the target's stack instead of updating it,
   * because the project no longer declares anything to deploy. Callers report
   * this differently: "deployed" is the wrong word for what happened.
   */
  tornDown?: boolean;
};

export type ResolveProjectInput = {
  /** A path to search from when locating the project root. */
  filePath: string;
};

export type ResolveTargetInput = {
  /** Name of the aws-targets.json entry to look up. */
  target: string;
};

export type ResolveDeployedResourceInput = {
  target: string;
  resourceType: ProjectInvokableResource;
  name: string;
};

export type ResolveDeployedResourcesInput = {
  target: string;
};

export type ResolvedDeployedResource = {
  resourceType: ProjectInvokableResource;
  name: string;
  id: string;
  target: AwsDeploymentTarget;
  /** Credential provider used to resolve and access this target. */
  credentialProvider: AwsCredentialProvider;
};

export type ResolvedDeployedResources = {
  resources: ResolvedDeployedResource[];
  target: AwsDeploymentTarget;
};

export type ResolveProjectResourcesInput = {
  /** Name of the aws-targets.json entry to report on. */
  target: string;
};

/**
 * Every resource type a project can declare and deploy. Broader than
 * {@link ProjectInvokableResource}: status reports all of them, while invoke only
 * addresses the three that accept a request.
 */
export type DeployableResource =
  | "runtime"
  | "harness"
  | "memory"
  | "knowledge-base"
  | "credential"
  | "evaluator"
  | "online-eval"
  | "gateway"
  | "gateway-target"
  | "policy-engine"
  | "policy"
  | "config-bundle"
  | "payment-manager"
  | "payment-connector"
  | "runtime-endpoint";

/**
 * A declared resource paired with what the target holds for it. `local-only`
 * means the project declares it but the target's stack has not published it,
 * which is how status distinguishes "not deployed yet" from "not declared".
 */
export type ResolvedProjectResource = {
  resourceType: DeployableResource;
  name: string;
  /**
   * Resources this one contains: a gateway's targets, a policy engine's
   * policies, a payment manager's connectors. The spec says who owns what, so
   * the resolver nests them here and no caller pairs them up by name.
   */
  children?: ResolvedProjectResource[];
} & (
  | { deploymentState: "deployed"; arn: string }
  | { deploymentState: "deployed"; id: string }
  | { deploymentState: "local-only" }
);

export type ResolvedProjectResources = {
  resources: ResolvedProjectResource[];
  target: AwsDeploymentTarget;
};

export type Project = {
  name: string;
  /** Absolute path to the project root (the parent of agentcore/). */
  rootPath: string;
  /** The spec of the project (agentcore.json loaded into memory) */
  spec: z.infer<typeof ProjectSpecSchema>;
  /** Present when a v0 project was translated into the current in-memory shape. */
  legacy?: LegacyProjectInfo;
};

/** A line to add to agentcore/.env.local. Secret values travel here, never in the spec. */
export type EnvLocalEntry = {
  key: string;
  /** An omitted value writes an empty placeholder the user fills before deploy. */
  value?: string;
  comment: string;
};

/**
 * Options for {@link ProjectManager.addResource}.
 */
export type AddResourceOptions = {
  /**
   * The effective AWS region the CLI already resolved (--region flag, env,
   * shared config file). Consulted by the China (aws-cn) gate only when the
   * project has no deployment target yet — the region deploy would synthesize
   * the default target from — never to override a defined target.
   */
  region?: string;
};

export type SyncRuntimeBuildsInput = {
  /** dev runs a JavaScript entrypoint and installs Node dependencies itself; deploy needs both. */
  purpose: "dev" | "deploy";
  /** Only these runtimes; every runtime when omitted. */
  runtimeNames?: string[];
};

export type SyncRuntimeBuildsResult = {
  /** The project with its runtimes as now written to agentcore.json. */
  project: Project;
  /** What changed, then any warnings; empty when nothing changed. */
  messages: string[];
  /** Whether agentcore.json was rewritten. */
  written: boolean;
};

/** Discriminated union input for {@link ProjectManager.addResource}. */
export type AddResourceInput =
  | {
      resourceType: "harness";
      resourceConfig: z.input<typeof HarnessSpecSchema>;
      /**
       * The model's API key, already read from its source. Stored in
       * agentcore/.env.local under a project credential the model names
       * (`apiKeyCredentialName`); never written to the spec.
       */
      apiKey?: string;
    }
  | {
      resourceType: "runtime";
      resourceConfig: RuntimeResourceConfig | RuntimeDocsConfig;
    }
  | {
      resourceType: "credential";
      resourceConfig: z.input<typeof CredentialSchema>;
      envEntries?: EnvLocalEntry[];
    }
  | {
      resourceType: "config-bundle";
      resourceConfig: z.input<typeof ConfigBundleSchema>;
    }
  | {
      resourceType: "online-eval";
      resourceConfig: z.input<typeof OnlineEvalConfigSchema>;
    }
  | {
      resourceType: "memory";
      resourceConfig: z.input<typeof MemorySchema>;
    }
  | {
      resourceType: "evaluator";
      resourceConfig: z.input<typeof EvaluatorSchema>;
      scaffold?: undefined;
    }
  | {
      resourceType: "evaluator";
      resourceConfig: { name: string };
      scaffold: ManagedEvaluatorScaffoldInput;
    }
  | {
      resourceType: "gateway";
      resourceConfig: AgentCoreGateway;
    }
  | {
      resourceType: "gateway-target";
      gatewayName: string;
      resourceConfig: AgentCoreGatewayTarget;
    }
  | {
      resourceType: "policy-engine";
      resourceConfig: z.input<typeof PolicyEngineSchema>;
      attachGateways?: { names: string[]; mode: "ENFORCE" | "LOG_ONLY" };
    }
  | {
      resourceType: "policy";
      engineName: string;
      resourceConfig: z.input<typeof PolicySchema>;
    }
  | {
      resourceType: "payment-manager";
      resourceConfig: z.input<typeof PaymentManagerSchema>;
    }
  | {
      resourceType: "payment-connector";
      managerName: string;
      resourceConfig: z.input<typeof PaymentConnectorSchema>;
    }
  | {
      // A runtime endpoint is a named version alias nested under a runtime, keyed
      // by name in the runtime's `endpoints` record; `runtimeName` is the parent.
      resourceType: "runtime-endpoint";
      runtimeName: string;
      resourceConfig: { name: string; version: number; description?: string };
    };

export type ProjectResource = AddResourceInput["resourceType"];

/** Input for {@link ProjectManager.exportHarness}. */
export type ExportHarnessInput = {
  /** Name of the project created when exporting outside an existing project. */
  projectName?: string;
  /** Name of an in-project harness. Mutually exclusive with `prefetched`. */
  harnessName?: string;
  /** A harness spec + system prompt fetched from the service (the `--arn` path). */
  prefetched?: {
    spec: z.output<typeof HarnessSpecSchema>;
    systemPrompt?: string;
    notes?: ExportNote[];
    modelAdditionalParams?: Record<string, unknown>;
    sourceArn?: string;
  };
  /** Name of the runtime agent to generate. */
  targetAgentName: string;
};

/** Result of {@link ProjectManager.exportHarness}. */
export type ExportHarnessResult = {
  harnessName: string;
  agentName: string;
  /** Absolute path of the generated agent directory. */
  agentPath: string;
  /** Absolute path of the EXPORT_NOTES.md file inside it. */
  notesPath: string;
  /** Manual follow-up items also written to EXPORT_NOTES.md. */
  notes: ExportNote[];
};

export type ProjectInvokableResource = Extract<ProjectResource, "harness" | "runtime" | "gateway">;

export const RESOURCE_LABELS: Record<ProjectInvokableResource, string> = {
  runtime: "Runtime",
  harness: "Harness",
  gateway: "Gateway",
};

export type RemoveResourceInput =
  | {
      resourceType:
        | "harness"
        | "runtime"
        | "credential"
        | "config-bundle"
        | "online-eval"
        | "memory"
        | "evaluator"
        | "gateway"
        | "policy-engine"
        | "payment-manager";
      name: string;
    }
  | {
      resourceType: "gateway-target";
      gatewayName: string;
      name: string;
    }
  | {
      resourceType: "policy";
      engineName?: string;
      name: string;
    }
  | {
      resourceType: "payment-connector";
      managerName: string;
      name: string;
    }
  | {
      resourceType: "runtime-endpoint";
      runtimeName: string;
      name: string;
    };

/** Input for {@link ProjectManager.addTargetOverride}. */
export type AddTargetOverrideInput = {
  /** The deployment target name the override applies to. */
  target: string;
  /** What to merge into the target's block, by the rules deploy merges the block into the spec. */
  override: TargetOverride;
};

/** Input for {@link ProjectManager.removeTargetOverride}. */
export type RemoveTargetOverrideInput = {
  target: string;
  /** Only this runtime's override; the whole block of the target when omitted. */
  runtime?: string;
  /** Only this field: of `runtime` when it is set, else the target's project tags. */
  field?: OverridableRuntimeField;
};

/** The outcome of {@link ProjectManager.addTargetOverride} or `removeTargetOverride`. */
export type TargetOverrideResult = {
  project: Project;
  /** The target's block as written; absent once nothing is left of it. */
  override?: TargetOverride;
  /** What the change leaves the user should know, such as a target spec that is now invalid. */
  notices: string[];
};

/** The shared outcome of a spec-level removal. */
export type RemoveResourcesResult = {
  project: Project;
  /** .env.local keys deleted because the removed credential(s) reserved them. */
  removedEnvKeys: string[];
  /**
   * The runtime overrides removed with their runtime, by target. An override of a runtime that is
   * gone stops every deploy of its target, so `remove runtime` and `remove all` take them along.
   */
  removedTargetOverrides: RemovedTargetOverride[];
};

/** A runtime's override in one target's `targetOverrides` block, by name only, never its values. */
export type RemovedTargetOverride = { target: string; runtime: string };

/** A gateway removed together with another resource, as a gateway bound to a removed runtime. */
export type RemovedGateway = { name: string; targetCount: number };

/** The outcome of removing one resource, including its resolved parent. */
export type RemoveResourceResult = RemoveResourcesResult & {
  removedResource: RemoveResourceInput;
  /** Gateways bound to a removed runtime (each Box gateway is), removed with their targets. */
  removedGateways: RemovedGateway[];
  /** What the removal changed that the user should know, such as a gateway that loses its route. */
  notices?: string[];
};

/**
 * The primary interface for interacting with projects
 */
export interface ProjectManager {
  /** Scaffold a new AgentCore project from the given template. */
  create(input: CreateProjectInput): AsyncGenerator<ProjectEvent, Project>;

  /**
   * Compile the project's CDK app and synthesize its CloudFormation templates. `region` is the
   * region build builds for, which the Box gateway's targets and Runtime profiles take; without
   * it, build resolves the region as `--region` does with no flag.
   */
  build(
    project: Project,
    input?: BuildProjectInput & { region?: string },
  ): AsyncGenerator<ProjectEvent, void>;

  /**
   * Re-derives runtime build settings (build, dockerfile, runtimeVersion,
   * entrypoint) from each runtime's code and writes changed fields back to
   * agentcore.json. Throws when a runtime's folder is missing what its build
   * needs. build and deploy run it before synth; dev before starting runtimes.
   */
  syncRuntimeBuilds(
    project: Project,
    input: SyncRuntimeBuildsInput,
  ): Promise<SyncRuntimeBuildsResult>;

  /** Deploy the project to one of its configured AWS targets. */
  deploy(project: Project, input: DeployProjectInput): AsyncGenerator<ProjectEvent, DeployResult>;

  /**
   * The targets aws-targets.json declares, in file order; empty when the file
   * is absent (deploy then synthesizes the default target on demand).
   */
  listTargets(project: Project): Promise<AwsDeploymentTarget[]>;

  /**
   * Look up a target in aws-targets.json without provisioning or requiring it.
   * Returns undefined when the file or the named entry is absent — unlike
   * deploy, which synthesizes the default target on demand.
   */
  resolveTarget(
    project: Project,
    input: ResolveTargetInput,
  ): Promise<AwsDeploymentTarget | undefined>;

  /** Locate an existing AgentCore project. Returns undefined if no project can be found. */
  resolve(input: ResolveProjectInput): Promise<Project | undefined>;

  /** Resolve a logical project resource to its deployed physical ID, target, and credential provider. */
  resolveDeployedResource(
    project: Project,
    input: ResolveDeployedResourceInput,
  ): Promise<ResolvedDeployedResource>;

  /** Resolve every configured Runtime, Harness, and Gateway present in the deployed target stack. */
  resolveDeployedResources(
    project: Project,
    input: ResolveDeployedResourcesInput,
  ): Promise<ResolvedDeployedResources>;

  /**
   * Resolve every resource the project declares, deployed or not, for the named
   * target. Reports rather than throws when nothing is deployed yet.
   */
  resolveProjectResources(
    project: Project,
    input: ResolveProjectResourcesInput,
  ): Promise<ResolvedProjectResources>;

  /** Add a resource to an existing AgentCore project. */
  addResource(
    project: Project,
    input: AddResourceInput,
    options?: AddResourceOptions,
  ): AsyncGenerator<ProjectEvent, Project>;

  /**
   * Remove a resource from an existing AgentCore project. Throws
   * ResourceNotFoundError when nothing with the given name exists.
   */
  removeResource(project: Project, input: RemoveResourceInput): Promise<RemoveResourceResult>;

  /**
   * Empty every resource collection in the project spec, leaving name,
   * version, managedBy, and other non-resource fields intact. Spec-level only:
   * code directories under app/ and aws-targets.json survive, so a following
   * deploy can tear down the target's stack.
   */
  removeAllResources(project: Project): Promise<RemoveResourcesResult>;

  /**
   * Merges an override into `targetOverrides.<target>` of agentcore.json. Refuses an override of
   * a runtime the project lacks, and one that leaves the target's effective spec invalid,
   * writing nothing.
   */
  addTargetOverride(project: Project, input: AddTargetOverrideInput): Promise<TargetOverrideResult>;

  /** Removes a target's block, one runtime's override, or one field, and the parents it empties. */
  removeTargetOverride(
    project: Project,
    input: RemoveTargetOverrideInput,
  ): Promise<TargetOverrideResult>;

  /**
   * Convert a harness into an editable Strands runtime agent: render the agent
   * code under app/<targetAgentName>/, register the runtime in agentcore.json
   * (the source harness entry is kept), and write EXPORT_NOTES.md for anything
   * that could not be mapped mechanically. Without a project, a prefetched
   * service harness is exported into a new project named after that harness.
   */
  exportHarness(
    project: Project | undefined,
    input: ExportHarnessInput,
  ): AsyncGenerator<ProjectEvent, ExportHarnessResult>;
}
