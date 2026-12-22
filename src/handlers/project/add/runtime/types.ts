import z from "zod";
import { containerUriIssues, ProjectRuntimeSchema } from "../../../../projectSchemas/runtime";
import { ScaffoldRuntimeInputSchema } from "../../types";
import { BedrockAgentImportPlanSchema } from "../../../../core/project/bedrockAgentImport";

export const ImportBedrockAgentInputSchema = BedrockAgentImportPlanSchema;
export type ImportBedrockAgentInput = z.infer<typeof ImportBedrockAgentInputSchema>;

const RuntimeInfraConfigSchema = z.object({
  name: ProjectRuntimeSchema.shape.name,
  description: ProjectRuntimeSchema.shape.description,
  executionRoleArn: ProjectRuntimeSchema.shape.executionRoleArn,
  additionalPolicies: ProjectRuntimeSchema.shape.additionalPolicies,
  workloadIdentityTemplateArn: ProjectRuntimeSchema.shape.workloadIdentityTemplateArn,
  envVars: ProjectRuntimeSchema.shape.envVars,
  networkMode: ProjectRuntimeSchema.shape.networkMode,
  platformVersion: ProjectRuntimeSchema.shape.platformVersion,
  cpuConfigurations: ProjectRuntimeSchema.shape.cpuConfigurations,
  networkConfig: ProjectRuntimeSchema.shape.networkConfig,
  authorizerType: ProjectRuntimeSchema.shape.authorizerType,
  authorizerConfiguration: ProjectRuntimeSchema.shape.authorizerConfiguration,
  protocol: ProjectRuntimeSchema.shape.protocol,
  requestHeaderAllowlist: ProjectRuntimeSchema.shape.requestHeaderAllowlist,
  lifecycleConfiguration: ProjectRuntimeSchema.shape.lifecycleConfiguration,
  resourceConfigurations: ProjectRuntimeSchema.shape.resourceConfigurations,
  hooksConfiguration: ProjectRuntimeSchema.shape.hooksConfiguration,
  filesystemConfigurations: ProjectRuntimeSchema.shape.filesystemConfigurations,
  tags: ProjectRuntimeSchema.shape.tags,
  build: ProjectRuntimeSchema.shape.build.optional(),
  containerUri: ProjectRuntimeSchema.shape.containerUri,
  dockerfile: z.string().min(1).optional(),
  buildContextPath: ProjectRuntimeSchema.shape.buildContextPath,
  customDockerBuildArgs: ProjectRuntimeSchema.shape.customDockerBuildArgs,
});

export const RuntimeResourceConfigSchema = RuntimeInfraConfigSchema.extend({
  scaffoldRuntimeInput: ScaffoldRuntimeInputSchema,
  /** Present when runtime files were translated from a Bedrock Agent version. */
  importBedrockAgent: ImportBedrockAgentInputSchema.optional(),
});
export type RuntimeResourceConfig = z.infer<typeof RuntimeResourceConfigSchema>;

/**
 * A runtime added without code: the CLI writes README.md and AGENTS.md for the
 * language and protocol into app/<name>/, and the user (or their coding agent)
 * writes the code. The spec entry starts with default build settings, which
 * dev, build, and deploy update from the code. With containerUri it deploys an
 * existing image instead, and no files are written. A container build without a
 * language gets container docs and no entrypoint: its image decides what runs.
 */
export const RuntimeDocsConfigSchema = RuntimeInfraConfigSchema.extend({
  language: z.enum(["Python", "TypeScript"]).optional(),
}).superRefine((data, ctx) => {
  if (data.containerUri !== undefined) {
    for (const issue of containerUriIssues(data)) ctx.addIssue({ code: "custom", ...issue });
    return;
  }
  const container = data.build === "Container" || data.build === "ContainerLocal";
  if (!container && data.language === undefined) {
    ctx.addIssue({
      code: "custom",
      message: "language is required unless the runtime is a Container or ContainerLocal build",
      path: ["language"],
    });
  }
  if (container && data.dockerfile === undefined) {
    ctx.addIssue({
      code: "custom",
      message: "dockerfile is required for a Container or ContainerLocal build",
      path: ["dockerfile"],
    });
  }
  for (const field of ["dockerfile", "buildContextPath", "customDockerBuildArgs"] as const) {
    if (!container && data[field] !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: `${field} requires build Container or ContainerLocal`,
        path: [field],
      });
    }
  }
});
export type RuntimeDocsConfig = z.infer<typeof RuntimeDocsConfigSchema>;

/** Whether an added runtime only gets docs (as opposed to scaffolded code). */
export function isRuntimeDocsConfig(
  config: RuntimeResourceConfig | RuntimeDocsConfig,
): config is RuntimeDocsConfig {
  return !("scaffoldRuntimeInput" in config);
}
