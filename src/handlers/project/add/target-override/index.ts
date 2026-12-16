import z from "zod";
import { InputValidationError, TargetOverrideValidationError } from "../../../../errors";
import {
  mergeTargetOverride,
  ownValue,
  targetOverrideOf,
} from "../../../../core/project/targetOverrides";
import { createHandler, flag, ProjectKey } from "../../../../router";
import { formatZodError } from "../../../../router/schema";
import { DeploymentTargetNameSchema } from "../../../../projectSchemas/aws-targets";
import { NetworkModeSchema } from "../../../../projectSchemas/constants";
import {
  TargetOverrideSchema,
  type RuntimeOverride,
  type TargetOverride,
} from "../../../../projectSchemas/target-overrides";
import { parseJsonFlag, parseTags, renderResult, tagsFlag } from "../../../utils";
import { projectReference, type TargetOverrideMutationResult } from "../../output";
import { toEnvironmentVariables } from "../runtime";
import type { Project } from "../../types";
import type { AddProjectResourceConfig } from "../types";
import { environmentVariablesHelp, networkConfigHelp } from "./parameterHelp";

const OVERRIDES = "Overrides:";

export const createAddTargetOverrideHandler = (config: AddProjectResourceConfig) =>
  createHandler({
    name: "target-override",
    description:
      "set values one deployment target uses in place of agentcore.json's (network, environment variables, tags)",
    flags: [
      flag(
        "target",
        "the aws-targets.json target the override applies to",
        DeploymentTargetNameSchema,
      ),
      flag(
        "runtime",
        "the runtime to override; without it, --tags sets the project tags",
        z.string().min(1).optional(),
      ),
      flag(
        "network-mode",
        "network mode for the Runtime environment (PUBLIC or VPC)",
        NetworkModeSchema.optional(),
        { group: OVERRIDES },
      ),
      flag(
        "network-config",
        "VPC network configuration (JSON); fields left out keep agentcore.json's values",
        z.string().optional(),
        { group: OVERRIDES, help: networkConfigHelp },
      ),
      flag(
        "environment-variables",
        "environment variables (JSON object of key/value strings), merged by name",
        z.string().optional(),
        { group: OVERRIDES, help: environmentVariablesHelp },
      ),
      tagsFlag({ group: OVERRIDES }),
    ],
    handle: async (ctx, flags) => {
      const project = ctx.require(ProjectKey);
      const runtimeFlags = (["network-mode", "network-config", "environment-variables"] as const)
        .filter((name) => flags[name] !== undefined)
        .map((name) => `--${name}`);
      if (flags.runtime === undefined && runtimeFlags.length > 0) {
        throw new InputValidationError(
          `${runtimeFlags.join(", ")} ${runtimeFlags.length === 1 ? "needs" : "need"} --runtime`,
        );
      }
      const tags = parseTags(flags.tags);
      if (runtimeFlags.length === 0 && tags === undefined) {
        throw new InputValidationError(
          "nothing to override: pass --tags, or --runtime with --network-mode, --network-config, " +
            "--environment-variables or --tags",
        );
      }
      const environmentVariables = parseJsonFlag<Record<string, string>>(
        "environment-variables",
        flags["environment-variables"],
      );
      const networkConfig = parseJsonFlag<unknown>("network-config", flags["network-config"]);
      // An empty value overrides nothing (deploy ignores it), so reporting it as an override,
      // and writing it, would say something that is not so.
      const empty = (
        [
          ["--network-config", networkConfig],
          ["--environment-variables", environmentVariables],
          ["--tags", tags],
        ] as const
      ).find(
        ([, value]) =>
          value !== null && typeof value === "object" && Object.keys(value).length === 0,
      );
      if (empty) throw new InputValidationError(`${empty[0]} is empty: nothing to override`);
      const runtimeOverride: Record<string, unknown> = {
        ...(flags["network-mode"] !== undefined && { networkMode: flags["network-mode"] }),
        ...(networkConfig !== undefined && { networkConfig }),
        ...(environmentVariables !== undefined && {
          envVars: toEnvironmentVariables(environmentVariables),
        }),
      };
      const patch =
        flags.runtime === undefined
          ? { tags }
          : {
              runtimes: {
                [flags.runtime]: { ...runtimeOverride, ...(tags !== undefined && { tags }) },
              },
            };
      const parsed = TargetOverrideSchema.safeParse(patch);
      if (!parsed.success) {
        throw new InputValidationError(`Invalid override: ${formatZodError(parsed.error)}`, {
          cause: parsed.error,
        });
      }

      const result = await config.projectManager
        .addTargetOverride(project, { target: flags.target, override: parsed.data })
        .catch((error: unknown) => {
          throw withNetworkConfigHint(error, project, flags.target, parsed.data);
        });
      const declared = (await config.projectManager.listTargets(project)).some(
        ({ name }) => name === flags.target,
      );
      const notes = declared
        ? []
        : [
            `Target '${flags.target}' is not in aws-targets.json yet; the override applies once ` +
              "it is.",
          ];
      const fields = Object.keys(
        flags.runtime === undefined
          ? parsed.data
          : (parsed.data.runtimes?.[flags.runtime] as RuntimeOverride),
      );
      renderResult<TargetOverrideMutationResult>(
        ctx,
        {
          operation: "add",
          project: projectReference(result.project),
          targetOverride: {
            target: flags.target,
            ...(flags.runtime !== undefined && { runtime: flags.runtime }),
          },
          override: result.override,
          ...(notes.length > 0 && { notes }),
        },
        () => {
          const what =
            flags.runtime === undefined
              ? "project tags"
              : `${fields.join(", ")} of runtime '${flags.runtime}'`;
          config.io.stderr.write(
            `overrode ${what} for target '${flags.target}' in project '${project.name}'\n`,
          );
          for (const note of notes) config.io.stderr.write(`${note}\n`);
        },
      );
    },
  });

const PUBLIC_WITH_NETWORK_CONFIG = "networkConfig is only allowed when networkMode is VPC";

/**
 * An override cannot unset a field, so a target that switches a runtime to PUBLIC keeps a
 * networkConfig and fails with a message that says what is wrong but not what to do. The fix
 * depends on where that networkConfig comes from, which only this command knows to ask.
 */
function withNetworkConfigHint(
  error: unknown,
  project: Project,
  target: string,
  patch: TargetOverride,
): unknown {
  if (!(error instanceof TargetOverrideValidationError) || !(error.cause instanceof z.ZodError)) {
    return error;
  }
  const hints = error.cause.issues.flatMap((issue) => {
    const [head, index] = issue.path;
    if (issue.message !== PUBLIC_WITH_NETWORK_CONFIG || head !== "runtimes") return [];
    const runtime = typeof index === "number" ? project.spec.runtimes[index]?.name : undefined;
    if (runtime === undefined) return [];
    const merged = mergeTargetOverride(targetOverrideOf(project.spec, target), patch);
    const fromOverride =
      Object.keys(ownValue(merged.runtimes, runtime)?.networkConfig ?? {}).length > 0;
    return [
      fromOverride
        ? `targetOverrides.${target} sets networkConfig for runtime '${runtime}'; remove it first: ` +
          `agentcore remove target-override --target ${target} --runtime ${runtime} --field networkConfig`
        : `An override cannot unset networkConfig. Make runtime '${runtime}' PUBLIC in ` +
          "agentcore.json and set the VPC in the overrides of the targets that use one.",
    ];
  });
  if (hints.length === 0) return error;
  return new TargetOverrideValidationError(`${error.message}\n${hints.join("\n")}`, {
    cause: error.cause,
    meta: error.meta,
  });
}
