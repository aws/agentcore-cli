import { TargetOverrideUnknownResourceError, TargetOverrideValidationError } from "../../errors";
import { ProjectSpecSchema, type ProjectSpec } from "../../projectSchemas/project";
import type { EnvVar, NetworkConfig, ProjectRuntime } from "../../projectSchemas/runtime";
import type { Tags } from "../../projectSchemas/tags";
import type { RemovedTargetOverride } from "../../handlers/project/types";
import type {
  RuntimeOverride,
  TargetOverride,
  TargetOverrides,
} from "../../projectSchemas/target-overrides";

/** The spec one target deploys: never carries `targetOverrides`. */
export type EffectiveSpec = Omit<ProjectSpec, "targetOverrides">;

/**
 * The spec `targetName` deploys: agentcore.json with that target's block of `targetOverrides`
 * merged in, re-validated against the whole project schema, and without `targetOverrides`.
 * Mirrors `applyTargetOverrides` of @aws/agentcore-cdk, which synth runs on the same input, and
 * the two share their test fixtures, so a deploy check here judges what synth will build.
 *
 * Merge rules: `networkMode` replaces; `networkConfig` merges field by field, and its arrays
 * replace whole; `envVars` merge by name, keeping base order and appending new names; `tags`
 * merge by key. An empty override value (`{}`, `[]`) changes nothing, and adds no field the base
 * lacks. The input is never mutated.
 */
export function applyTargetOverrides(spec: ProjectSpec, targetName: string): EffectiveSpec {
  const { targetOverrides, ...base } = structuredClone(spec);
  // A target can be named like an Object.prototype member ("toString", "constructor").
  const override = ownValue(targetOverrides, targetName);
  if (override === undefined) return base;

  for (const runtimeName of Object.keys(override.runtimes ?? {})) {
    if (!base.runtimes.some((runtime) => runtime.name === runtimeName)) {
      throw new TargetOverrideUnknownResourceError(
        `Target "${targetName}": targetOverrides.${targetName}.runtimes names the runtime ` +
          `"${runtimeName}", but the project has no runtime of that name. Remove the override ` +
          `with 'agentcore remove target-override --target ${targetName} --runtime ${runtimeName}'.`,
        { meta: { targetName, runtimeName } },
      );
    }
  }
  const merged: EffectiveSpec = {
    ...base,
    ...(!isEmpty(override.tags) && { tags: mergeTags(base.tags, override.tags!) }),
    runtimes: base.runtimes.map((runtime) => {
      const runtimeOverride = ownValue(override.runtimes, runtime.name);
      return runtimeOverride === undefined ? runtime : overrideRuntime(runtime, runtimeOverride);
    }),
  };
  // Validated only: the merge is returned, not the parse output, so the result holds no default
  // the input lacked, as @aws/agentcore-cdk returns it.
  const parsed = ProjectSpecSchema.safeParse(merged);
  if (!parsed.success) {
    const runtimeNames = merged.runtimes.map((runtime) => runtime.name);
    throw new TargetOverrideValidationError(
      `Target "${targetName}": agentcore.json with targetOverrides.${targetName} merged in is ` +
        `invalid. Fix targetOverrides.${targetName} or the base config it overrides:\n` +
        parsed.error.issues
          .map((issue) => `  - ${issuePath(issue.path, runtimeNames)}: ${issue.message}`)
          .join("\n"),
      { cause: parsed.error, meta: { targetName } },
    );
  }
  return merged;
}

/**
 * `runtimes[2].networkConfig` points into the merged spec, which the user never sees; the runtime's
 * name is what they look up in the base config and in the override block. Same as the CDK library.
 */
function issuePath(path: readonly PropertyKey[], runtimeNames: readonly string[]): string {
  const [head, index, ...rest] = path;
  const name = head === "runtimes" && typeof index === "number" ? runtimeNames[index] : undefined;
  const segments = name === undefined ? path : [`runtime "${name}"`, ...rest];
  if (segments.length === 0) return "root";
  return segments
    .map((segment, i) =>
      typeof segment === "number"
        ? `[${segment}]`
        : i === 0
          ? String(segment)
          : `.${String(segment)}`,
    )
    .join("");
}

/** The runtimes that `targetName` overrides with at least one field, in agentcore.json order. */
export function overriddenRuntimeNames(spec: ProjectSpec, targetName: string): string[] {
  const runtimes = targetOverrideOf(spec, targetName)?.runtimes ?? {};
  return spec.runtimes
    .map((runtime) => runtime.name)
    .filter((name) => overridesSomething(ownValue(runtimes, name)));
}

/** Whether any target's block changes anything. */
export function hasTargetOverrides(spec: Pick<ProjectSpec, "targetOverrides">): boolean {
  return Object.values(spec.targetOverrides ?? {}).some(
    (override) =>
      !isEmpty(override.tags) || Object.values(override.runtimes ?? {}).some(overridesSomething),
  );
}

/** Whether a runtime override changes anything: it has a field with a value that is not empty. */
export function overridesSomething(runtime: RuntimeOverride | undefined): boolean {
  return Object.values(runtime ?? {}).some(
    (value) => typeof value === "string" || !isEmpty(value as object | undefined),
  );
}

/** What deploy knows about the targets when it checks the overrides. */
export type TargetOverrideWarningInput = {
  spec: ProjectSpec;
  /** The target being deployed. */
  targetName: string;
  /** Every target in aws-targets.json, with the default target deploy may just have created. */
  targetNames: readonly string[];
  /** For each target in deployed-state.json, the runtimes its last deploy overrode. */
  deployed: ReadonlyMap<string, readonly string[]>;
  /** The project declares nothing to deploy, so this deploy deletes the target's stack. */
  teardown: boolean;
};

/**
 * The warnings deploy gives about overrides that no longer do what they did. None stops the
 * deploy: an override for a missing target is harmless, and the user may have dropped one on
 * purpose.
 */
export function targetOverrideWarnings(input: TargetOverrideWarningInput): string[] {
  const { spec, targetName, targetNames, deployed, teardown } = input;
  const declared = new Set(targetNames);
  const warnings: string[] = [];
  for (const name of Object.keys(spec.targetOverrides ?? {})) {
    if (declared.has(name)) continue;
    warnings.push(
      deployed.has(name)
        ? `agentcore.json has targetOverrides for target "${name}", which is no longer in ` +
            `aws-targets.json, but its stack is still deployed. The overrides apply to no deploy; ` +
            `remove them with 'agentcore remove target-override --target ${name}'.`
        : `agentcore.json has targetOverrides for target "${name}", which aws-targets.json does ` +
            `not define, so they apply to no deploy. Check the target name.`,
    );
  }
  // Phase 1 compares only whether runtime overrides exist, never their values, which deployed
  // state does not record.
  // A teardown gives the runtimes no configuration at all, so saying they get agentcore.json's is
  // wrong; their overrides went with them.
  const previously = teardown ? [] : (deployed.get(targetName) ?? []);
  if (previously.length > 0 && overriddenRuntimeNames(spec, targetName).length === 0) {
    warnings.push(
      `Target "${targetName}" was last deployed with overrides for ` +
        `${previously.map((name) => `runtime "${name}"`).join(", ")}, and now has none: this ` +
        `deploy gives ${previously.length === 1 ? "it" : "them"} the configuration in ` +
        `agentcore.json.`,
    );
  }
  return warnings;
}

/**
 * `patch` merged into the override block `existing` by the rules `applyTargetOverrides` merges an
 * override into the base with, so adding to an override reads the same as overriding the base.
 */
export function mergeTargetOverride(
  existing: TargetOverride | undefined,
  patch: TargetOverride,
): TargetOverride {
  const runtimes = { ...existing?.runtimes };
  for (const [name, runtimePatch] of Object.entries(patch.runtimes ?? {})) {
    const current = ownValue(runtimes, name) ?? {};
    runtimes[name] = {
      ...current,
      ...(runtimePatch.networkMode !== undefined && { networkMode: runtimePatch.networkMode }),
      ...(runtimePatch.networkConfig !== undefined && {
        networkConfig: { ...current.networkConfig, ...runtimePatch.networkConfig },
      }),
      ...(runtimePatch.envVars !== undefined && {
        envVars: mergeEnvVars(current.envVars, runtimePatch.envVars),
      }),
      ...(runtimePatch.tags !== undefined && { tags: mergeTags(current.tags, runtimePatch.tags) }),
    };
  }
  const tags = patch.tags !== undefined ? mergeTags(existing?.tags, patch.tags) : existing?.tags;
  return {
    ...(tags !== undefined && { tags }),
    ...(Object.keys(runtimes).length > 0 && { runtimes }),
  };
}

/**
 * `overrides` without the runtime overrides `drop` names, and without the objects that leaves
 * empty; undefined when nothing is left. An override of a runtime agentcore.json no longer has
 * stops every deploy of its target, so removing a runtime removes its overrides too.
 */
export function dropRuntimeOverrides(
  overrides: TargetOverrides | undefined,
  drop: (runtimeName: string) => boolean,
): TargetOverrides | undefined {
  if (overrides === undefined) return undefined;
  const kept: TargetOverrides = {};
  for (const [target, block] of Object.entries(overrides)) {
    const runtimes = Object.fromEntries(
      Object.entries(block.runtimes ?? {}).filter(
        ([name, runtime]) => !drop(name) && Object.keys(runtime).length > 0,
      ),
    );
    const next = {
      ...(block.tags !== undefined && { tags: block.tags }),
      ...(Object.keys(runtimes).length > 0 && { runtimes }),
    };
    if (Object.keys(next).length > 0) kept[target] = next;
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** Each runtime override in `overrides` that `drop` names, by target, for a removal to report. */
export function droppedRuntimeOverrides(
  overrides: TargetOverrides | undefined,
  drop: (runtimeName: string) => boolean,
): RemovedTargetOverride[] {
  return Object.entries(overrides ?? {}).flatMap(([target, block]) =>
    Object.keys(block.runtimes ?? {})
      .filter(drop)
      .map((runtime) => ({ target, runtime })),
  );
}

function overrideRuntime(runtime: ProjectRuntime, override: RuntimeOverride): ProjectRuntime {
  return {
    ...runtime,
    ...(override.networkMode !== undefined && { networkMode: override.networkMode }),
    ...(!isEmpty(override.networkConfig) && {
      // Partial until validation: a field the base lacks and the override omits stays absent, and
      // the re-validation then reports it against this target.
      networkConfig: { ...runtime.networkConfig, ...override.networkConfig } as NetworkConfig,
    }),
    ...(!isEmpty(override.envVars) && {
      envVars: mergeEnvVars(runtime.envVars, override.envVars!),
    }),
    ...(!isEmpty(override.tags) && { tags: mergeTags(runtime.tags, override.tags!) }),
  };
}

function isEmpty(value: object | undefined): boolean {
  return value === undefined || Object.keys(value).length === 0;
}

function mergeEnvVars(base: readonly EnvVar[] | undefined, override: readonly EnvVar[]): EnvVar[] {
  const values = new Map(override.map(({ name, value }) => [name, value]));
  const merged = (base ?? []).map(({ name, value }) => ({
    name,
    value: values.get(name) ?? value,
  }));
  const present = new Set(merged.map(({ name }) => name));
  for (const [name, value] of values) {
    if (!present.has(name)) merged.push({ name, value });
  }
  return merged;
}

function mergeTags(base: Tags | undefined, override: Tags): Tags {
  return { ...base, ...override };
}

/** The block of `targetName`, looked up as an own key so "toString" names a target, not a method. */
export function targetOverrideOf(
  spec: Pick<ProjectSpec, "targetOverrides">,
  targetName: string,
): TargetOverride | undefined {
  return ownValue(spec.targetOverrides, targetName);
}

/**
 * `record[key]` when it is an own key. Target and runtime names are user-chosen, and a runtime may
 * well be called `constructor`, which a plain lookup would find on Object.prototype.
 */
export function ownValue<T>(
  record: Readonly<Record<string, T>> | undefined,
  key: string,
): T | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}
