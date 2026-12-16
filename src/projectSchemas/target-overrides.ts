import { z } from "zod";
import { DeploymentTargetNameSchema } from "./aws-targets";
import { NetworkModeSchema } from "./constants";
import { AgentNameSchema, EnvVarSchema, NetworkConfigSchema } from "./runtime";
import { TagsSchema } from "./tags";
import { uniqueBy } from "./zod-util";

/**
 * The runtime fields one deployment target can set differently from agentcore.json. Phase 1
 * allows only fields that differ per account and that CloudFormation updates in place; every
 * other key is refused, so an override cannot reach identity, build mode, or secrets. See
 * docs/target-overrides.md before adding one.
 */
export const RuntimeOverrideSchema = z.strictObject({
  networkMode: NetworkModeSchema.optional(),
  // Partial so a target can swap only its subnets or security groups and keep the base vpcId.
  networkConfig: z.strictObject(NetworkConfigSchema.partial().shape).optional(),
  envVars: z
    .array(z.strictObject(EnvVarSchema.shape))
    .superRefine(
      uniqueBy<{ name: string }>(
        ({ name }) => name,
        (name) => `Duplicate environment variable name: ${name}`,
      ),
    )
    .optional(),
  tags: TagsSchema.optional(),
});
export type RuntimeOverride = z.infer<typeof RuntimeOverrideSchema>;

/** The fields one deployment target overrides: project tags, and runtimes by name. */
export const TargetOverrideSchema = z.strictObject({
  tags: TagsSchema.optional(),
  runtimes: z.record(AgentNameSchema, RuntimeOverrideSchema).optional(),
});
export type TargetOverride = z.infer<typeof TargetOverrideSchema>;

/**
 * Overrides keyed by deployment target name. A key need not name a target in aws-targets.json:
 * agentcore.json is valid on its own, and deploy only warns about an override with no target.
 */
export const TargetOverridesSchema = z.record(DeploymentTargetNameSchema, TargetOverrideSchema);
export type TargetOverrides = z.infer<typeof TargetOverridesSchema>;

/** The runtime fields `remove target-override --field` takes, in schema order. */
export const OVERRIDABLE_RUNTIME_FIELDS = [
  "networkMode",
  "networkConfig",
  "envVars",
  "tags",
] as const;
export type OverridableRuntimeField = (typeof OVERRIDABLE_RUNTIME_FIELDS)[number];
